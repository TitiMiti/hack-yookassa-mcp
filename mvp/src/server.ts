import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import staticFiles from '@fastify/static';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { db, migrate, audit } from './db.js';
import { llmStatus } from './llm.js';
import { processStoredMessage, setExternalSender, setExternalModeChanger } from './service.js';
import { registerChatwoot,startChatwootWorker,sendChatwootReply,updateChatwootMode } from './chatwoot.js';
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
    .header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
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
app.get('/healthz', async () => { await db.query('SELECT 1'); return { status: 'ok', stage: 'orders', capabilities:{email_resend_enabled:process.env.ESSE_RESEND_ENABLED === 'true'} }; });
app.get('/staff', async (_req, reply) => reply.sendFile('staff.html'));
app.get('/api/widget-config',async () => ({ enabled:Boolean(process.env.CHATWOOT_WEBSITE_TOKEN),websiteToken:process.env.CHATWOOT_WEBSITE_TOKEN,baseUrl:process.env.APP_BASE_URL }));
app.get('/api/session', async (req, reply) => {
  let id = session(req);
  if (!id || !(await db.query('SELECT id FROM cases WHERE id=$1', [id])).rowCount) {
    id = randomUUID();
    await db.query('INSERT INTO cases(id) VALUES($1)', [id]);
    reply.setCookie('esse_case', id, { signed: true, httpOnly: true, secure: process.env.APP_BASE_URL?.startsWith('https:'), sameSite: 'strict', path: '/', maxAge: 86400 * 3 });
  }
  const c = await db.query('SELECT id,mode FROM cases WHERE id=$1', [id]);
  const messages = await db.query("SELECT id,role,content,created_at FROM messages WHERE case_id=$1 AND delivery_status='delivered' ORDER BY created_at,id", [id]);
  return { ...c.rows[0], messages: messages.rows };
});
const incoming = z.object({ text: z.string().trim().min(1).max(2000), client_id: z.string().uuid() }).strict();
app.post('/api/messages', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
  const id = session(req);
  if (!id) return reply.code(401).send({ error: 'Обновите страницу' });
  const parsed = incoming.safeParse(req.body);
  if (!parsed.success) return reply.code(400).send({ error: 'Сообщение: от 1 до 2000 символов, требуется client_id' });
  const { text, client_id } = parsed.data;
  try {
    const c = (await db.query('SELECT mode,version FROM cases WHERE id=$1', [id])).rows[0];
    if (!c) return reply.code(401).send({ error: 'Обновите страницу' });
    const recent = await db.query("SELECT count(*)::int AS n FROM messages WHERE case_id=$1 AND role='user' AND created_at>now()-interval '1 minute'", [id]);
    if (recent.rows[0].n >= 10) return reply.code(429).send({ error: 'Не больше 10 сообщений в минуту. Подождите немного.' });
    const inserted = await db.query(`WITH stored AS (
      INSERT INTO messages(id,case_id,role,content,client_id) VALUES($1,$2::uuid,'user',$3,$4)
      ON CONFLICT(case_id,client_id) DO NOTHING RETURNING id
    ), queued AS (
      INSERT INTO webhook_jobs(id,delivery_id,payload)
      SELECT $5,$6,jsonb_build_object('caseId',$2::uuid::text,'messageId',stored.id::text) FROM stored
      ON CONFLICT(delivery_id) DO NOTHING
    ) SELECT id FROM stored`, [randomUUID(),id,text,client_id,randomUUID(),`website:${id}:${client_id}`]);
    if (!inserted.rowCount) return { accepted: true, duplicate: true };
    await db.query('UPDATE cases SET updated_at=now() WHERE id=$1', [id]);
    if (c.mode === 'human') return { accepted: true, mode: 'human' };
    try { await processStoredMessage(id,inserted.rows[0].id); }
    catch (error) {
      if (error instanceof Error && error.message === 'Case busy') return {accepted:true,pending:true,mode:'bot'};
      throw error;
    }
    const fresh = (await db.query('SELECT mode FROM cases WHERE id=$1',[id])).rows[0];
    return { accepted:true,mode:fresh.mode };
  } catch {
    await audit(id, 'message.failed');
    return reply.code(503).send({ error: 'Не удалось обработать сообщение. Обновите переписку; обращение сохранено, если видно в истории.' });
  }
});

app.get('/api/staff/overview', { preHandler: adminGuard }, async () => {
  const cases = await db.query(`SELECT c.*, (SELECT content FROM messages WHERE case_id=c.id ORDER BY created_at DESC LIMIT 1) AS last_message,
    (SELECT count(*)::int FROM requests WHERE case_id=c.id) AS requests FROM cases c ORDER BY updated_at DESC LIMIT 100`);
  const usage = await db.query(`SELECT count(*)::int AS calls,coalesce(sum(input_tokens),0)::int AS input_tokens,
    coalesce(sum(output_tokens),0)::int AS output_tokens,coalesce(sum(cost_kop),0)::float AS cost_kop FROM llm_calls`);
  const queue = await db.query('SELECT status,count(*)::int AS n FROM webhook_jobs GROUP BY status');
  return { cases: cases.rows, usage: usage.rows[0],queue:queue.rows, integrations: { ...integrationStatus, llm: llmStatus,chatwoot:Boolean(process.env.CHATWOOT_BOT_TOKEN) }, model: process.env.LLM_MODEL_AGENT1 };
});
app.get('/api/staff/cases/:id', { preHandler: adminGuard }, async (req, reply) => {
  const id = (req.params as any).id;
  if (!z.string().uuid().safeParse(id).success) return reply.code(400).send({ error: 'Некорректный ID' });
  const data: any = {};
  data.case = (await db.query('SELECT id,mode,channel,external_account_id,external_conversation_id FROM cases WHERE id=$1',[id])).rows[0];
  if (data.case?.channel === 'chatwoot') data.case.chat_url = `${process.env.APP_BASE_URL}/app/accounts/${data.case.external_account_id}/conversations/${data.case.external_conversation_id}`;
  for (const table of ['messages', 'requests', 'operations', 'audit_log', 'llm_calls']) data[table] = (await db.query(`SELECT * FROM ${table} WHERE case_id=$1 ORDER BY created_at`, [id])).rows;
  return data;
});
app.post('/api/staff/cases/:id/mode', { preHandler: adminGuard }, async (req, reply) => {
  const id = (req.params as any).id;
  const parsed = z.object({ mode: z.enum(['bot', 'human']) }).safeParse(req.body);
  if (!z.string().uuid().safeParse(id).success || !parsed.success) return reply.code(400).send({ error: 'Некорректные данные' });
  await updateChatwootMode(id,parsed.data.mode);
  await audit(id, 'staff.mode', parsed.data);
  return { ok: true };
});
app.post('/api/staff/cases/:id/reply', { preHandler: adminGuard }, async (req, reply) => {
  const id = (req.params as any).id;
  const parsed = incoming.safeParse(req.body);
  if (!z.string().uuid().safeParse(id).success || !parsed.success) return reply.code(400).send({ error: 'Некорректные данные' });
  const channel = (await db.query('SELECT channel FROM cases WHERE id=$1',[id])).rows[0]?.channel;
  if (channel === 'chatwoot') return reply.code(409).send({error:'Откройте диалог в Chatwoot, чтобы ответить клиенту.'});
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
if (process.env.CHATWOOT_BOT_TOKEN) {
  await registerChatwoot(app);
  setExternalSender(sendChatwootReply);
  setExternalModeChanger(updateChatwootMode);
}
const stopWorker = startChatwootWorker(processStoredMessage);
await app.listen({ port: Number(process.env.PORT ?? 3481), host: process.env.HOST ?? '127.0.0.1' });
void refreshIndex();
const timer = setInterval(() => { void refreshIndex(); }, 300000);
async function shutdown() { clearInterval(timer); stopWorker(); await app.close(); await db.end(); process.exit(0); }
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);