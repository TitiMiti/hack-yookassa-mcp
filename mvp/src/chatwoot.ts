import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { PoolClient } from 'pg';
import { db } from './db.js';

/** Apply in db.ts AFTER creating cases/messages; this module never runs migrations.
 * webhook_jobs.payload contains ONLY normalized IDs, never the webhook body.
 * processing.available_at is a lease deadline. Expired leases FAIL, not retry:
 * a process may have died after sending a reply. Inspect failed jobs manually.
 * The handler receives an ALREADY STORED message and must not insert it again,
 * must respect case mode/version, and must not pass attachments to the LLM.
 * Keep outgoing and ambiguous-send failures out of any automatic retry loop.
 */
export const CHATWOOT_SCHEMA_SQL = `
ALTER TABLE cases ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'website';
ALTER TABLE cases ADD COLUMN IF NOT EXISTS external_conversation_id bigint;
ALTER TABLE cases ADD COLUMN IF NOT EXISTS external_account_id bigint;
ALTER TABLE cases ADD COLUMN IF NOT EXISTS external_inbox_id bigint;
CREATE UNIQUE INDEX IF NOT EXISTS cases_chatwoot_conversation
  ON cases(external_account_id,external_conversation_id);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS external_id text;
CREATE UNIQUE INDEX IF NOT EXISTS messages_external_id ON messages(external_id);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachments jsonb NOT NULL DEFAULT '[]';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS processed_at timestamptz;
CREATE TABLE IF NOT EXISTS webhook_jobs (
  id uuid PRIMARY KEY, delivery_id text NOT NULL UNIQUE,
  payload jsonb NOT NULL, status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0, available_at timestamptz NOT NULL DEFAULT now(),
  last_error text
);
CREATE INDEX IF NOT EXISTS webhook_jobs_ready ON webhook_jobs(status,available_at);
`;

type Json = Record<string, unknown>;
type Scope = { accountId: number; inboxId: number };
type Mode = 'bot' | 'human';
type ConversationStatus = 'open' | 'resolved' | 'pending' | 'snoozed';
export type ChatwootEvent = Scope & {
  conversationId: number; status: ConversationStatus | null;
  kind: 'incoming' | 'human' | 'status'; messageId?: number;
  text: string; attachments: Json[];
};
const MAX_PAYLOAD = 256 * 1024;
const MAX_ATTEMPTS = 5;
const object = (v: unknown): Json => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Json : {};
const numericId = (v: unknown): number | null => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
const string = (v: unknown): string => typeof v === 'string' ? v : '';

function config() {
  const accountId = numericId(Number(process.env.CHATWOOT_ACCOUNT_ID));
  const inboxId = numericId(Number(process.env.CHATWOOT_INBOX_ID));
  const secret = process.env.CHATWOOT_WEBHOOK_SECRET;
  const token = process.env.CHATWOOT_BOT_TOKEN;
  if (!accountId || !inboxId || !secret || secret.length < 24 || !token) throw new Error('Chatwoot configuration missing');
  const base = new URL(process.env.CHATWOOT_BASE_URL ?? '');
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || base.pathname !== '/') {
    throw new Error('CHATWOOT_BASE_URL must be an HTTP(S) origin');
  }
  return { accountId, inboxId, secret, token, base: base.origin };
}

/** v4.20.3 lib/webhooks/trigger.rb: sha256=HMAC(secret, "timestamp.rawBody").
 * The 300 second tolerance is our receiver policy; upstream signs Unix seconds
 * afresh on retries. Delivery is NOT included in upstream's signed bytes.
 */
export function verifyChatwootSignature(raw: Buffer, headers: Record<string, unknown>, secret: string, now = Date.now()): boolean {
  const timestamp = headers['x-chatwoot-timestamp'];
  const signature = headers['x-chatwoot-signature'];
  const delivery = headers['x-chatwoot-delivery'];
  if (typeof timestamp !== 'string' || !/^\d{10,11}$/.test(timestamp)
    || Math.abs(now / 1000 - Number(timestamp)) > 300
    || typeof signature !== 'string' || !/^sha256=[0-9a-f]{64}$/.test(signature)
    || typeof delivery !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(delivery)) return false;
  const digest = createHmac('sha256', secret).update(timestamp).update('.').update(raw).digest();
  return timingSafeEqual(digest, Buffer.from(signature.slice(7), 'hex'));
}

export function chatwootConversationStatus(value: unknown): ConversationStatus | null {
  return value === 'open' || value === 'pending' || value === 'resolved' || value === 'snoozed' ? value : null;
}

/** Source: Message#webhook_data, User#webhook_data, AgentBot#webhook_data.
 * Message enums are strings in webhooks (numeric enums belong to push events).
 * Reject inconsistent duplicated IDs as well as payloads outside the whitelist.
 */
export function parseChatwootEvent(payload: unknown, scope: Scope): ChatwootEvent | null {
  const p = object(payload);
  const messageEvent = p.event === 'message_created';
  const statusEvent = ['conversation_status_changed', 'conversation_opened', 'conversation_resolved', 'conversation_updated'].includes(string(p.event));
  if (!messageEvent && !statusEvent) return null;
  const conversation = messageEvent ? object(p.conversation) : p;
  const accountId = numericId(object(p.account).id ?? p.account_id ?? object(conversation.account).id ?? conversation.account_id);
  const inboxId = numericId(object(p.inbox).id ?? p.inbox_id ?? conversation.inbox_id);
  const conversationId = numericId(conversation.id);
  if (accountId !== scope.accountId || inboxId !== scope.inboxId || !conversationId) throw new Error('Chatwoot scope mismatch');
  for (const id of [p.account_id, conversation.account_id, object(conversation.account).id]) {
    if (id !== undefined && id !== accountId) throw new Error('Chatwoot account mismatch');
  }
  for (const id of [p.inbox_id, conversation.inbox_id]) {
    if (id !== undefined && id !== inboxId) throw new Error('Chatwoot inbox mismatch');
  }
  const status = chatwootConversationStatus(conversation.status);
  if (statusEvent) return { accountId, inboxId, conversationId, status, kind: 'status', text: '', attachments: [] };
  if (p.private === true && p.message_type === 'incoming') return null;
  const kind = p.message_type === 'incoming' ? 'incoming'
    : p.message_type === 'outgoing' && object(p.sender).type === 'user' ? 'human' : null;
  if (!kind) return null; // Includes agent_bot outgoing and activity events.
  const messageId = numericId(p.id);
  if (!messageId) throw new Error('Invalid Chatwoot message ID');
  const attachments = (Array.isArray(p.attachments) ? p.attachments : []).slice(0, 64).map(value => {
    const a = object(value);
    const metadata: Json = {};
    for (const key of ['id', 'file_type', 'file_size', 'data_url', 'thumb_url', 'width', 'height', 'extension']) {
      if (typeof a[key] === 'number' || typeof a[key] === 'string') metadata[key] = typeof a[key] === 'string' ? (a[key] as string).slice(0, 4096) : a[key];
    }
    return metadata;
  });
  return { accountId, inboxId, conversationId, status, kind, messageId, text: string(p.content).slice(0, 150000), attachments };
}

export async function registerChatwoot(app: FastifyInstance): Promise<void> {
  const settings = config();
  // Fastify encapsulation keeps raw Buffer parsing local to this webhook.
  await app.register(async webhook => {
    webhook.removeContentTypeParser('application/json');
    webhook.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: MAX_PAYLOAD }, (_req, body, done) => done(null, body));
    webhook.post('/hooks/chatwoot', { bodyLimit: MAX_PAYLOAD, config: { rateLimit: false } }, async (req, reply) => {
      if (!Buffer.isBuffer(req.body) || !verifyChatwootSignature(req.body, req.headers, settings.secret)) {
        return reply.code(403).send({ error: 'Invalid webhook signature' });
      }
      let payload: unknown;
      try { payload = JSON.parse(req.body.toString('utf8')); }
      catch { return reply.code(400).send({ error: 'Invalid JSON' }); }
      let event: ChatwootEvent | null;
      try { event = parseChatwootEvent(payload, settings); }
      catch { return reply.code(403).send({ error: 'Webhook outside configured scope' }); }
      if (!event) return reply.code(202).send({ accepted: true });
      const delivery = req.headers['x-chatwoot-delivery'] as string;
      const connection = await db.connect();
      try {
        await connection.query('BEGIN');
        // Persist a receipt even for status/human events; delivery retries have no side effects.
        const jobId = randomUUID();
        const receipt = await connection.query(`INSERT INTO webhook_jobs(id,delivery_id,payload,status)
          VALUES($1,$2,'{}','done') ON CONFLICT(delivery_id) DO NOTHING RETURNING id`, [jobId, delivery]);
        if (!receipt.rowCount) {
          await connection.query('COMMIT');
          return reply.code(202).send({ accepted: true, duplicate: true });
        }
        const initialMode: Mode = event.kind === 'human' || event.status !== 'pending' ? 'human' : 'bot';
        const row = await connection.query(`INSERT INTO cases(id,channel,external_account_id,external_inbox_id,external_conversation_id,mode)
          VALUES($1,'chatwoot',$2,$3,$4,$5)
          ON CONFLICT(external_account_id,external_conversation_id) DO UPDATE SET updated_at=now()
          RETURNING id,mode,external_inbox_id`, [randomUUID(), event.accountId, event.inboxId, event.conversationId, initialMode]);
        const c = row.rows[0];
        if (Number(c.external_inbox_id) !== settings.inboxId) throw new Error('Stored Chatwoot inbox mismatch');
        let inserted = false;
        let localMessageId: string | undefined;
        if (event.kind !== 'status') {
          localMessageId = randomUUID();
          const message = await connection.query(`INSERT INTO messages(id,case_id,role,content,external_id,attachments)
            VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(external_id) DO NOTHING RETURNING id`,
          [localMessageId, c.id, event.kind === 'incoming' ? 'user' : 'staff', event.text,
            `cw:${event.accountId}:${event.messageId}`, JSON.stringify(event.attachments)]);
          inserted = Boolean(message.rowCount);
        }
        if ((event.kind === 'human' && inserted)
          || (event.kind === 'status' && event.status !== null && event.status !== 'pending')
          || (event.kind === 'incoming' && inserted && event.status !== 'pending')) {
          await connection.query("UPDATE cases SET mode='human',version=version+1,updated_at=now() WHERE id=$1", [c.id]);
          c.mode = 'human';
        }
        if (event.kind === 'incoming' && inserted && c.mode === 'bot') {
          await connection.query("UPDATE webhook_jobs SET status='pending',payload=$2 WHERE id=$1", [jobId, JSON.stringify({ caseId: c.id, messageId: localMessageId })]);
        }
        await connection.query('COMMIT');
        return reply.code(202).send({ accepted: true });
      } catch (error) {
        await connection.query('ROLLBACK');
        req.log.error({ err: error }, 'Chatwoot intake failed');
        // v4.20.3 retries AgentBot only on 429/500, NOT 503.
        return reply.code(500).send({ error: 'Webhook storage unavailable' });
      } finally { connection.release(); }
    });
  });
}

export class ChatwootOutgoingUnknownError extends Error {
  readonly code = 'CHATWOOT_OUTGOING_UNKNOWN';
  constructor() { super('Chatwoot outgoing result unknown; manual reconciliation required'); }
}

/** Start after migrate(). One callback at a time; stop prevents further claims.
 * Claiming locks the case row and excludes another processing job for that case.
 * The callback owns the case advisory lock; taking it here on a different DB
 * connection would prevent the callback from running. The parent must let the
 * in-flight callback finish before db.end().
 */
export function startChatwootWorker(handler: (caseId: string, messageId: string) => Promise<void>): () => void {
  let stopped = false;
  let busy = false;
  async function tick() {
    if (stopped || busy) return;
    busy = true;
    let connection: PoolClient | undefined;
    let claimed = false;
    let completed = false;
    let job: { id: string; attempts: number; payload: { caseId: string; messageId: string } } | undefined;
    try {
      connection = await db.connect();
      await connection.query(`UPDATE webhook_jobs SET status='failed',last_error='processing_interrupted_manual_review'
        WHERE status='processing' AND available_at<now()`);
      await connection.query('BEGIN');
      const next = await connection.query(`SELECT j.id,j.attempts,j.payload FROM webhook_jobs j
        JOIN cases c ON c.id=(j.payload->>'caseId')::uuid
        WHERE j.status='pending' AND j.available_at<=now() AND j.attempts<$1
          AND NOT EXISTS (SELECT 1 FROM webhook_jobs running WHERE running.status='processing'
            AND running.payload->>'caseId'=j.payload->>'caseId')
        ORDER BY j.available_at,j.id FOR UPDATE OF j,c SKIP LOCKED LIMIT 1`, [MAX_ATTEMPTS]);
      job = next.rows[0];
      if (!job) { await connection.query('COMMIT'); return; }
      await connection.query(`UPDATE webhook_jobs SET status='processing',attempts=attempts+1,
        available_at=now()+interval '15 minutes' WHERE id=$1`, [job.id]);
      await connection.query('COMMIT');
      claimed = true;
      const stored = await connection.query(`SELECT m.processed_at,c.mode FROM messages m JOIN cases c ON c.id=m.case_id
        WHERE m.id=$1 AND c.id=$2`, [job.payload.messageId, job.payload.caseId]);
      if (!stored.rowCount) throw new Error('Stored message missing');
      if (!stored.rows[0].processed_at && stored.rows[0].mode === 'bot') {
        await handler(job.payload.caseId, job.payload.messageId);
      }
      completed = true;
      await connection.query('BEGIN');
      await connection.query('UPDATE messages SET processed_at=coalesce(processed_at,now()) WHERE id=$1', [job.payload.messageId]);
      await connection.query("UPDATE webhook_jobs SET status='done',last_error=NULL WHERE id=$1 AND status='processing'", [job.id]);
      await connection.query('COMMIT');
    } catch (error) {
      if (connection) {
        await connection.query('ROLLBACK').catch(() => undefined);
        if (job && claimed) {
          const unknown = error instanceof ChatwootOutgoingUnknownError || object(error).code === 'CHATWOOT_OUTGOING_UNKNOWN';
          const terminal = unknown || completed || job.attempts + 1 >= MAX_ATTEMPTS;
          await connection.query(`UPDATE webhook_jobs SET status=$2,last_error=$3,
            available_at=now()+($4::int * interval '1 second') WHERE id=$1 AND status='processing'`,
          [job.id, terminal ? 'failed' : 'pending', unknown ? 'outgoing_unknown_manual_review'
            : completed ? 'completion_unknown_manual_review' : 'handler_failed', Math.min(300, 2 ** (job.attempts + 1))]).catch(() => undefined);
        }
      }
      console.error('Chatwoot worker failed', error instanceof ChatwootOutgoingUnknownError ? 'outgoing_unknown' : 'processing_error');
    } finally {
      connection?.release();
      busy = false;
    }
  }
  const timer = setInterval(() => { void tick(); }, 1000);
  timer.unref();
  void tick();
  return () => { stopped = true; clearInterval(timer); };
}

async function chatwootApi(path: string, method = 'GET', body?: object): Promise<unknown> {
  const settings = config();
  const response = await fetch(`${settings.base}/api/v1/accounts/${settings.accountId}${path}`, {
    method, redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { 'api-access-token': settings.token, 'Content-Type': 'application/json', Accept: 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw new Error(`Chatwoot HTTP ${response.status}`);
  return response.json();
}

function assertConversation(c: Json) {
  const scope = config();
  if (c.channel !== 'chatwoot' || Number(c.external_account_id) !== scope.accountId || Number(c.external_inbox_id) !== scope.inboxId
    || !numericId(Number(c.external_conversation_id))) throw new Error('Stored conversation outside configured scope');
}

/** Call once per generated reply. On unknown POST outcome persist/propagate
 * ChatwootOutgoingUnknownError; retrying could send the same message twice.
 * Fresh remote pending + locked local bot/version gate is the final send guard.
 * Mount chatwoot-agent-guard.rb to make the remote pending precondition atomic
 * with message creation; upstream's separate GET and POST alone permit a race.
 */
export async function sendChatwootReply(caseId: string, text: string): Promise<{ externalId: string } | null> {
  if (!text.trim() || text.length > 150000) throw new Error('Invalid Chatwoot reply length');
  const connection = await db.connect();
  try {
    await connection.query('BEGIN');
    const c = (await connection.query('SELECT * FROM cases WHERE id=$1 FOR UPDATE', [caseId])).rows[0];
    if (!c || c.channel !== 'chatwoot' || c.mode !== 'bot') { await connection.query('COMMIT'); return null; }
    assertConversation(c);
    const conversation = object(await chatwootApi(`/conversations/${c.external_conversation_id}`));
    if (Number(conversation.id) !== Number(c.external_conversation_id) || Number(conversation.inbox_id) !== Number(c.external_inbox_id)) {
      throw new Error('Chatwoot conversation mismatch');
    }
    if (chatwootConversationStatus(conversation.status) !== 'pending') {
      await connection.query("UPDATE cases SET mode='human',version=version+1,updated_at=now() WHERE id=$1", [caseId]);
      await connection.query('COMMIT');
      return null;
    }
    try {
      const result = object(await chatwootApi(`/conversations/${c.external_conversation_id}/messages`, 'POST', {
        content: text, message_type: 'outgoing', private: false, content_type: 'text',
      }));
      const id = numericId(result.id);
      if (!id) throw new ChatwootOutgoingUnknownError();
      // Protect against retries after a confirmed POST followed by local failure.
      await connection.query('COMMIT');
      return { externalId: `cw:${c.external_account_id}:${id}` };
    } catch { throw new ChatwootOutgoingUnknownError(); }
  } catch (error) { await connection.query('ROLLBACK').catch(() => undefined); throw error; }
  finally { connection.release(); }
}

/** Explicit staff return is the only local human -> bot transition.
 * Website cases also work, with no external API request.
 */
export async function updateChatwootMode(caseId: string, mode: Mode): Promise<void> {
  if (mode !== 'bot' && mode !== 'human') throw new Error('Invalid case mode');
  const connection = await db.connect();
  try {
    await connection.query('BEGIN');
    const c = (await connection.query('SELECT * FROM cases WHERE id=$1 FOR UPDATE', [caseId])).rows[0];
    if (!c) throw new Error('Case not found');
    if (c.channel === 'chatwoot') {
      assertConversation(c);
      if (mode === 'human') {
        // Commit takeover BEFORE network access so an API outage cannot enable the bot.
        await connection.query("UPDATE cases SET mode='human',version=version+1,updated_at=now() WHERE id=$1", [caseId]);
        await connection.query('COMMIT');
        await chatwootApi(`/conversations/${c.external_conversation_id}/toggle_status`, 'POST', { status: 'open' });
        return;
      }
      await chatwootApi(`/conversations/${c.external_conversation_id}/toggle_status`, 'POST', { status: 'pending' });
    }
    await connection.query('UPDATE cases SET mode=$2,version=version+1,updated_at=now() WHERE id=$1', [caseId, mode]);
    await connection.query('COMMIT');
  } catch (error) { await connection.query('ROLLBACK'); throw error; }
  finally { connection.release(); }
}