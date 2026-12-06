import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import staticFiles from '@fastify/static';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { db, migrate, audit } from './db.js';
import { processMessage, llmStatus } from './agent.js';
import { refreshIndex, integrationStatus } from './gateways.js';

for (const key of ['DATABASE_URL', 'SESSION_SECRET', 'ADMIN_TOKEN', 'LLM_API_KEY']) {
  if (!process.env[key] || process.env[key]!.length < 16) throw new Error(`Missing or short ${key}`);
}
const app = Fastify({ logger: { level: 'info', redact: ['req.headers.authorization', 'req.headers.cookie'] }, bodyLimit: 16000, trustProxy: '127.0.0.1' });
await app.register(cookie, { secret: process.env.SESSION_SECRET });
await app.register(rateLimit, { max: 60, timeWindow: '1 minute' });
await app.register(staticFiles, { root: fileURLToPath(new URL('../public/', import.meta.url)) });
app.addHook('onRequest', async (req, reply) => {
  reply.header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'no-referrer')
    .header('Content-Security-Policy', "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    if (req.headers.origin && req.headers.origin !== process.env.APP_BASE_URL) return reply.code(403).send({ error: 'Чужой источник запроса' });
    if (!req.headers['content-type']?.startsWith('application/json')) return reply.code(415).send({ error: 'Ожидается JSON' });
  }
});

function session(req: any): string | null {
  const raw = req.cookies.esse_case;
  const value = raw && req.unsignCookie(raw);
  return value?.valid && z.string().uuid().safeParse(value.value).success ? value.value : null;
}
function isAdmin(req: any): boolean {
  const a = Buffer.from(req.headers.authorization ?? '');
  const b = Buffer.from(`Bearer ${process.env.ADMIN_TOKEN}`);
  return a.length === b.length && timingSafeEqual(a, b);
}
async function adminGuard(req: any, reply: any) {
  if (!isAdmin(req)) return reply.code(401).send({ error: 'Нужен ключ сотрудника' });
}
app.get('/healthz', async () => { await db.query('SELECT 1'); return { status: 'ok', stage: 'foundation', mode: 'test' }; });
app.get('/staff', async (_req, reply) => reply.sendFile('staff.html'));
app.get('/api/session', async (req, reply) => {
  let id = session(req);
  if (!id || !(await db.query('SELECT id FROM cases WHERE id=$1', [id])).rowCount) {
    id = randomUUID();
    await db.query('INSERT INTO cases(id) VALUES($1)', [id]);
    reply.setCookie('esse_case', id, { signed: true, httpOnly: true, secure: process.env.APP_BASE_URL?.startsWith('https:'), sameSite: 'strict', path: '/', maxAge: 86400 * 3 });
  }
  const c = await db.query('SELECT id,mode FROM cases WHERE id=$1', [id]);
  const messages = await db.query('SELECT id,role,content,created_at FROM messages WHERE case_id=$1 ORDER BY created_at,id', [id]);
  return { ...c.rows[0], messages: messages.rows };
});
const incoming = z.object({ text: z.string().trim().min(1).max(2000), client_id: z.string().uuid() }).strict();
app.post('/api/messages', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
  const id = session(req);
  if (!id) return reply.code(401).send({ error: 'Обновите страницу' });
  const parsed = incoming.safeParse(req.body);
  if (!parsed.success) return reply.code(400).send({ error: 'Сообщение: от 1 до 2000 символов, требуется client_id' });
  const { text, client_id } = parsed.data;
  const connection = await db.connect();
  let locked = false;
  try {
    const lock = await connection.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [id]);
    locked = lock.rows[0].locked;
    if (!locked) return reply.code(409).send({ error: 'Дождитесь предыдущего ответа' });
    const c = (await connection.query('SELECT mode,version FROM cases WHERE id=$1', [id])).rows[0];
    if (!c) return reply.code(401).send({ error: 'Обновите страницу' });
    const recent = await connection.query("SELECT count(*)::int AS n FROM messages WHERE case_id=$1 AND role='user' AND created_at>now()-interval '1 minute'", [id]);
    if (recent.rows[0].n >= 10) return reply.code(429).send({ error: 'Не больше 10 сообщений в минуту. Подождите немного.' });
    const inserted = await connection.query("INSERT INTO messages(id,case_id,role,content,client_id) VALUES($1,$2,'user',$3,$4) ON CONFLICT(case_id,client_id) DO NOTHING RETURNING id", [randomUUID(), id, text, client_id]);
    if (!inserted.rowCount) return { accepted: true, duplicate: true };
    await connection.query('UPDATE cases SET updated_at=now() WHERE id=$1', [id]);
    if (c.mode === 'human') return { accepted: true, mode: 'human' };
    const result = await processMessage(id, text);
    // The row lock serializes the final send with staff takeover. A stale response is never inserted.
    await connection.query('BEGIN');
    const fresh = (await connection.query('SELECT mode,version FROM cases WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (fresh.mode !== 'bot' || fresh.version !== c.version) {
      await connection.query('COMMIT');
      await audit(id, 'reply.suppressed_after_takeover');
      return { accepted: true, mode: fresh.mode };
    }
    await connection.query("INSERT INTO messages(id,case_id,role,content) VALUES($1,$2,'assistant',$3)", [randomUUID(), id, result.reply]);
    if (result.handoff) await connection.query("UPDATE cases SET mode='human',version=version+1 WHERE id=$1", [id]);
    await connection.query('COMMIT');
    return { accepted: true, mode: result.handoff ? 'human' : 'bot' };
  } catch {
    await connection.query('ROLLBACK');
    await audit(id, 'message.failed');
    return reply.code(503).send({ error: 'Не удалось обработать сообщение. Обновите переписку; обращение сохранено, если видно в истории.' });
  } finally {
    if (locked) await connection.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [id]);
    connection.release();
  }
});

app.get('/api/staff/overview', { preHandler: adminGuard }, async () => {
  const cases = await db.query(`SELECT c.*, (SELECT content FROM messages WHERE case_id=c.id ORDER BY created_at DESC LIMIT 1) AS last_message,
    (SELECT count(*)::int FROM requests WHERE case_id=c.id) AS requests FROM cases c ORDER BY updated_at DESC LIMIT 100`);
  const usage = await db.query(`SELECT count(*)::int AS calls,coalesce(sum(input_tokens),0)::int AS input_tokens,
    coalesce(sum(output_tokens),0)::int AS output_tokens,coalesce(sum(cost_kop),0)::float AS cost_kop FROM llm_calls`);
  return { cases: cases.rows, usage: usage.rows[0], integrations: { ...integrationStatus, llm: llmStatus }, model: process.env.LLM_MODEL_AGENT1 };
});
app.get('/api/staff/cases/:id', { preHandler: adminGuard }, async (req, reply) => {
  const id = (req.params as any).id;
  if (!z.string().uuid().safeParse(id).success) return reply.code(400).send({ error: 'Некорректный ID' });
  const data: any = {};
  for (const table of ['messages', 'requests', 'audit_log', 'llm_calls']) data[table] = (await db.query(`SELECT * FROM ${table} WHERE case_id=$1 ORDER BY created_at`, [id])).rows;
  return data;
});
app.post('/api/staff/cases/:id/mode', { preHandler: adminGuard }, async (req, reply) => {
  const id = (req.params as any).id;
  const parsed = z.object({ mode: z.enum(['bot', 'human']) }).safeParse(req.body);
  if (!z.string().uuid().safeParse(id).success || !parsed.success) return reply.code(400).send({ error: 'Некорректные данные' });
  await db.query('UPDATE cases SET mode=$2,version=version+1,updated_at=now() WHERE id=$1', [id, parsed.data.mode]);
  await audit(id, 'staff.mode', parsed.data);
  return { ok: true };
});
app.post('/api/staff/cases/:id/reply', { preHandler: adminGuard }, async (req, reply) => {
  const id = (req.params as any).id;
  const parsed = incoming.safeParse(req.body);
  if (!z.string().uuid().safeParse(id).success || !parsed.success) return reply.code(400).send({ error: 'Некорректные данные' });
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const row = await c.query('SELECT mode FROM cases WHERE id=$1 FOR UPDATE', [id]);
    if (row.rows[0]?.mode !== 'human') { await c.query('ROLLBACK'); return reply.code(409).send({ error: 'Сначала заберите диалог' }); }
    await c.query("INSERT INTO messages(id,case_id,role,content,client_id) VALUES($1,$2,'staff',$3,$4) ON CONFLICT(case_id,client_id) DO NOTHING", [randomUUID(), id, parsed.data.text, parsed.data.client_id]);
    await c.query('UPDATE cases SET updated_at=now() WHERE id=$1', [id]);
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
  await audit(id, 'staff.reply');
  return { ok: true };
});
await migrate();
await app.listen({ port: Number(process.env.PORT ?? 3481), host: process.env.HOST ?? '127.0.0.1' });
void refreshIndex();
const timer = setInterval(() => { void refreshIndex(); }, 300000);
async function shutdown() { clearInterval(timer); await app.close(); await db.end(); process.exit(0); }
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);