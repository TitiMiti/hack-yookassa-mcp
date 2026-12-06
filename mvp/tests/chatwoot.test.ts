import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import Fastify from 'fastify';
import { chatwootConversationStatus, parseChatwootEvent, registerChatwoot, verifyChatwootSignature } from '../src/chatwoot.js';

const secret = 'test-secret-with-at-least-24-characters';
const now = 1796536800000;
function signed(raw: Buffer, time = now) {
  const timestamp = String(Math.floor(time / 1000));
  return {
    'x-chatwoot-timestamp': timestamp,
    'x-chatwoot-delivery': 'a87f2e54-6310-425e-af23-bf962431a470',
    'x-chatwoot-signature': `sha256=${createHmac('sha256', secret).update(timestamp).update('.').update(raw).digest('hex')}`,
  };
}
const scope = { accountId: 7, inboxId: 11 };
const incoming = {
  event: 'message_created', id: 100, account: { id: 7 }, inbox: { id: 11 },
  conversation: { id: 23, inbox_id: 11, status: 'pending' },
  sender: { type: 'contact' }, message_type: 'incoming', content: 'Здравствуйте', private: false,
};

test('native signature covers the exact raw body and timestamp, not JSON reserialization', () => {
  const raw = Buffer.from('{ "event": "ignored", "content": "Привет" }\n');
  const headers = signed(raw);
  assert.equal(verifyChatwootSignature(raw, headers, secret, now), true);
  assert.equal(verifyChatwootSignature(Buffer.from(JSON.stringify(JSON.parse(raw.toString()))), headers, secret, now), false);
  assert.equal(verifyChatwootSignature(raw, { ...headers, 'x-chatwoot-timestamp': String(now / 1000 + 1) }, secret, now), false);
  const bodyOnly = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
  assert.equal(verifyChatwootSignature(raw, { ...headers, 'x-chatwoot-signature': bodyOnly }, secret, now), false);
});

test('signature rejects missing/malformed headers and stale/future requests', () => {
  const raw = Buffer.from('{}');
  for (const header of ['x-chatwoot-timestamp', 'x-chatwoot-signature', 'x-chatwoot-delivery']) {
    const headers: Record<string, unknown> = signed(raw);
    delete headers[header];
    assert.equal(verifyChatwootSignature(raw, headers, secret, now), false);
    headers[header] = ['duplicate', 'header'];
    assert.equal(verifyChatwootSignature(raw, headers, secret, now), false);
  }
  assert.equal(verifyChatwootSignature(raw, signed(raw, now - 301000), secret, now), false);
  assert.equal(verifyChatwootSignature(raw, signed(raw, now + 301000), secret, now), false);
  assert.equal(verifyChatwootSignature(raw, signed(raw, now - 300000), secret, now), true);
  assert.equal(verifyChatwootSignature(raw, { ...signed(raw), 'x-chatwoot-signature': 'sha256=zz' }, secret, now), false);
});

test('message normalization accepts only whitelisted numeric IDs and attachment metadata', () => {
  const result = parseChatwootEvent({ ...incoming, attachments: [{ id: 8, file_type: 'image', data_url: 'https://files.test/a', nested: { token: 'no' } }] }, scope)!;
  assert.equal(result.kind, 'incoming');
  assert.equal(result.conversationId, 23);
  assert.equal(result.messageId, 100);
  assert.deepEqual(result.attachments, [{ id: 8, file_type: 'image', data_url: 'https://files.test/a' }]);
  assert.throws(() => parseChatwootEvent({ ...incoming, account: { id: 9 } }, scope));
  assert.throws(() => parseChatwootEvent({ ...incoming, inbox: { id: 12 } }, scope));
  assert.throws(() => parseChatwootEvent({ ...incoming, conversation: { id: '23', inbox_id: 11 } }, scope));
  assert.throws(() => parseChatwootEvent({ ...incoming, conversation: { id: 23, inbox_id: 12 } }, scope));
  assert.throws(() => parseChatwootEvent({ ...incoming, id: Number.MAX_SAFE_INTEGER + 1 }, scope));
});

test('human and bot senders follow upstream string enums; incoming status never means explicit bot return', () => {
  const outgoing = { ...incoming, message_type: 'outgoing' };
  assert.equal(parseChatwootEvent({ ...outgoing, sender: { type: 'agent_bot' } }, scope), null);
  assert.equal(parseChatwootEvent({ ...outgoing, sender: { type: 'user' } }, scope)?.kind, 'human');
  assert.equal(parseChatwootEvent({ ...outgoing, sender: { type: 'contact' } }, scope), null);
  assert.equal(parseChatwootEvent({ ...incoming, message_type: 0 }, scope), null);
  const status = parseChatwootEvent({ event: 'conversation_status_changed', id: 23, account_id: 7, inbox_id: 11, status: 'open' }, scope);
  assert.equal(status?.kind, 'status');
  assert.equal(status?.status, 'open');
  for (const value of ['open', 'resolved', 'pending', 'snoozed'] as const) assert.equal(chatwootConversationStatus(value), value);
  for (const value of [0, 1, 2, null, {}, 'bot', 'OPEN']) assert.equal(chatwootConversationStatus(value), null);
});

test('webhook parser preserves bytes, enforces signature and payload limit, and stays encapsulated', async () => {
  const keys = ['CHATWOOT_ACCOUNT_ID', 'CHATWOOT_INBOX_ID', 'CHATWOOT_WEBHOOK_SECRET', 'CHATWOOT_BOT_TOKEN', 'CHATWOOT_BASE_URL'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { CHATWOOT_ACCOUNT_ID: '7', CHATWOOT_INBOX_ID: '11', CHATWOOT_WEBHOOK_SECRET: secret,
    CHATWOOT_BOT_TOKEN: 'unit-test-token', CHATWOOT_BASE_URL: 'http://127.0.0.1:3482' });
  const app = Fastify();
  try {
    await registerChatwoot(app);
    app.post('/ordinary-json', async req => ({ rawBuffer: Buffer.isBuffer(req.body), value: req.body }));
    const raw = Buffer.from('{ "event": "unsupported" }\n');
    const headers = { 'content-type': 'application/json', ...signed(raw, Date.now()) };
    const good = await app.inject({ method: 'POST', url: '/hooks/chatwoot', payload: raw, headers });
    assert.equal(good.statusCode, 202);
    const missing = await app.inject({ method: 'POST', url: '/hooks/chatwoot', payload: raw, headers: { 'content-type': 'application/json' } });
    assert.equal(missing.statusCode, 403);
    const changed = await app.inject({ method: 'POST', url: '/hooks/chatwoot', payload: Buffer.from('{"event":"unsupported"}'), headers });
    assert.equal(changed.statusCode, 403);
    const invalid = Buffer.from('{');
    assert.equal((await app.inject({ method: 'POST', url: '/hooks/chatwoot', payload: invalid,
      headers: { 'content-type': 'application/json', ...signed(invalid, Date.now()) } })).statusCode, 400);
    const oversized = Buffer.alloc(256 * 1024 + 1, ' ');
    assert.equal((await app.inject({ method: 'POST', url: '/hooks/chatwoot', payload: oversized,
      headers: { 'content-type': 'application/json', ...signed(oversized, Date.now()) } })).statusCode, 413);
    const ordinary = await app.inject({ method: 'POST', url: '/ordinary-json', payload: { number: 2 } });
    assert.deepEqual(ordinary.json(), { rawBuffer: false, value: { number: 2 } });
  } finally {
    await app.close();
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});