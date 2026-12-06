import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { resendTickets } from '../src/gateways.js';

type Dependencies = NonNullable<Parameters<typeof resendTickets>[4]>;
type Operation = {
  id: string; caseId: string; requestId: string; kind: string; bookingId: string;
  idempotencyKey: string; status: string; result: Record<string, unknown>; createdAt: number;
};
const now = Date.UTC(2026, 11, 6, 9);
const midnightMsk = Date.UTC(2026, 11, 5, 21);
const bookingId = 'server/booking?x=1#%雪';
const eventId = 'server/event';
const expectedVersion = 7;

// Every external dependency is injected. These values can never identify a live service.
const environment = ['ESSE_RESEND_ENABLED', 'ESSE_API_BASE', 'ESSE_API_TOKEN'] as const;
let previousEnvironment: Array<string | undefined>;
beforeEach(() => {
  previousEnvironment = environment.map(key => process.env[key]);
  process.env.ESSE_RESEND_ENABLED = 'true';
  process.env.ESSE_API_BASE = 'https://resend.invalid/admin';
  process.env.ESSE_API_TOKEN = 'offline-token';
});
afterEach(() => {
  environment.forEach((key, index) => {
    const value = previousEnvironment[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
});

function existing(status: string, key: string, createdAt = now): Operation {
  return { id: `operation-${key}`, caseId: 'earlier-case', requestId: key, kind: 'resend_email', bookingId,
    idempotencyKey: `resend:${key}`, status, result: { status }, createdAt };
}

// The fake models only the SQL boundary: committed rows, staged writes, a unique index
// and FIFO transaction locks by key. Business decisions remain inside resendTickets.
// This exercises interleaving in JavaScript; it does not certify PostgreSQL isolation.
function fakeDatabase(seed: Operation[] = []) {
  const operations = new Map(seed.map(row => [row.id, structuredClone(row)]));
  const audits: unknown[] = [];
  const tails = new Map<string, Promise<void>>();
  const owner = { mode: 'bot', version: expectedVersion };
  let commits = 0;
  let connects = 0;
  let releases = 0;
  let onCommit: ((number: number) => void) | undefined;

  async function lock(key: string) {
    const before = tails.get(key) ?? Promise.resolve();
    let unlock!: () => void;
    const next = new Promise<void>(resolve => { unlock = resolve; });
    tails.set(key, next);
    await before;
    return () => { if (tails.get(key) === next) tails.delete(key); unlock(); };
  }

  const database = {
    async query(): Promise<never> { throw new Error('Unexpected nontransactional database query'); },
    async connect() {
      connects++;
      let active = false;
      const staged = new Map<string, Operation>();
      const stagedAudits: unknown[] = [];
      const unlocks: Array<() => void> = [];
      function rows() { return [...new Map([...operations, ...staged]).values()]; }
      function finish() { active = false; staged.clear(); stagedAudits.length = 0; unlocks.splice(0).forEach(unlock => unlock()); }
      return {
        async query(rawSql: string, values: any[] = []): Promise<{ rows: any[] }> {
          const sql = rawSql.replace(/\s+/g, ' ').trim();
          if (sql === 'BEGIN') { assert.equal(active, false); active = true; return { rows: [] }; }
          assert.ok(active, 'SQL must run in a transaction');
          if (sql === 'ROLLBACK') { finish(); return { rows: [] }; }
          if (sql === 'COMMIT') {
            const keys = new Set<string>();
            for (const row of rows()) {
              assert.ok(!keys.has(row.idempotencyKey), 'Unique idempotency key constraint');
              keys.add(row.idempotencyKey);
            }
            staged.forEach((row, id) => operations.set(id, structuredClone(row)));
            audits.push(...structuredClone(stagedAudits));
            finish();
            onCommit?.(++commits);
            return { rows: [] };
          }
          if (sql.startsWith('SELECT pg_advisory_xact_lock(')) {
            unlocks.push(await lock(String(values[0])));
            return { rows: [] };
          }
          if (sql.startsWith('SELECT status,result FROM operations WHERE idempotency_key=$1')) {
            return { rows: rows().filter(row => row.idempotencyKey === values[0]).map(row => structuredClone(row)) };
          }
          if (sql.startsWith('SELECT count(*)::int AS n FROM operations')) {
            return { rows: [{ n: rows().filter(row => row.bookingId === values[0] && row.kind === 'resend_email'
              && row.createdAt >= midnightMsk && row.status !== 'blocked').length }] };
          }
          if (sql.startsWith('INSERT INTO operations(')) {
            const [id, caseId, requestId, verifiedBookingId, idempotencyKey] = values;
            assert.ok(!rows().some(row => row.id === id || row.idempotencyKey === idempotencyKey), 'Unique operation constraint');
            staged.set(id, { id, caseId, requestId, kind: 'resend_email', bookingId: verifiedBookingId,
              idempotencyKey, status: 'reserved', result: {}, createdAt: now });
            return { rows: [] };
          }
          if (sql.startsWith('SELECT mode,version FROM cases WHERE id=$1 FOR UPDATE')) {
            return { rows: [{ ...owner }] };
          }
          if (sql.startsWith('UPDATE operations SET ')) {
            const row = rows().find(row => row.id === values[0]);
            assert.ok(row, 'Operation must exist before update');
            staged.set(row.id, { ...row, ...(sql.includes("status='blocked'")
              ? { status: 'blocked' } : { status: values[1], result: structuredClone(values[2]) }) });
            return { rows: [] };
          }
          if (sql.startsWith('INSERT INTO audit_log(')) { stagedAudits.push(values); return { rows: [] }; }
          throw new Error(`Unsupported fake SQL: ${sql}`);
        },
        release() { assert.equal(active, false, 'Connection released with an unfinished transaction'); releases++; },
      };
    },
  };
  return {
    database: database as unknown as NonNullable<Dependencies['database']>, operations, owner, audits,
    get connects() { return connects; },
    set onCommit(fn: ((number: number) => void) | undefined) { onCommit = fn; },
    assertReleased() { assert.equal(connects, releases); assert.equal(tails.size, 0); },
  };
}

function harness(options: {
  deliverable?: boolean; reason?: string; seed?: Operation[]; emailStatus?: string;
  httpStatus?: number; transportError?: Error;
} = {}) {
  const fake = fakeDatabase(options.seed);
  const calls = { verify: [] as unknown[][], post: [] as Array<{ url: string; init?: RequestInit }>, read: [] as string[] };
  const dependencies: Dependencies = {
    database: fake.database,
    verify: async (caseId, orderRef) => {
      calls.verify.push([caseId, orderRef]);
      return { status: 'ready', deliverable: options.deliverable ?? true,
        facts: { payment: { status: 'succeeded' }, ticket_state: 'valid' },
        reason: options.reason ?? 'verified', bookingId, eventId };
    },
    transport: async (url, init) => {
      calls.post.push({ url: String(url), init });
      if (options.transportError) throw options.transportError;
      return new Response('PRIVATE_RESPONSE_BODY_' + 'x'.repeat(5000), { status: options.httpStatus ?? 200 });
    },
    read: async path => {
      calls.read.push(path);
      return { bookings: [
        { id: 'foreign-booking', email_status: 'ok_sent', email: 'foreign@example.invalid' },
        { id: bookingId, email_status: options.emailStatus ?? 'demo', email: 'original@example.invalid' },
      ] };
    },
  };
  return { fake, calls, dependencies,
    run: (requestId = 'request-1', caseId = 'case-1', orderRef = 'client-order-ref') =>
      resendTickets(caseId, orderRef, requestId, expectedVersion, dependencies),
  };
}

test('non-deliverable verification never reserves or sends a letter', async () => {
  for (const reason of ['payment_not_succeeded', 'ticket_not_valid', 'shop_unverified']) {
    const h = harness({ deliverable: false, reason });
    const result = await h.run();
    assert.equal(result.status, 'human_review');
    assert.equal(result.reason, reason);
    assert.equal(h.calls.verify.length, 1);
    assert.equal(h.calls.post.length, 0);
    assert.equal(h.calls.read.length, 0);
    assert.equal(h.fake.connects, 0);
  }
});

test('disabled or absent feature flag never reserves or sends', async () => {
  for (const flag of [undefined, 'false', 'TRUE']) {
    if (flag === undefined) delete process.env.ESSE_RESEND_ENABLED;
    else process.env.ESSE_RESEND_ENABLED = flag;
    const h = harness();
    assert.deepEqual(await h.run(), { status: 'human_review', reason: 'resend_disabled' });
    assert.equal(h.calls.post.length, 0);
    assert.equal(h.calls.read.length, 0);
    assert.equal(h.fake.connects, 0);
  }
});

test('three or more daily operations block another letter, including unknown outcomes', async () => {
  for (const count of [3, 4]) {
    const h = harness({ seed: Array.from({ length: count }, (_, i) => existing(i === 0 ? 'unknown' : 'accepted', `earlier-${i}`)) });
    assert.deepEqual(await h.run(), { status: 'human_review', reason: 'resend_limit' });
    assert.equal(h.calls.post.length, 0);
    assert.equal(h.calls.read.length, 0);
    assert.equal(h.fake.operations.size, count);
    h.fake.assertReleased();
  }
});

test('blocked attempts and operations before Moscow midnight do not consume today’s quota', async () => {
  const h = harness({ seed: [existing('blocked', 'blocked-1'), existing('blocked', 'blocked-2'),
    existing('accepted', 'yesterday', midnightMsk - 1)] });
  assert.equal((await h.run()).status, 'prepared');
  assert.equal(h.calls.post.length, 1);
  h.fake.assertReleased();
});

test('existing idempotency records are returned without another POST or status read', async () => {
  for (const status of ['reserved', 'prepared', 'accepted', 'unknown', 'failed']) {
    const record = existing(status, 'request-1');
    record.result = { status, transport_state: 'saved' };
    const h = harness({ seed: [record] });
    assert.deepEqual(await h.run(), record.result);
    assert.equal(h.calls.post.length, 0);
    assert.equal(h.calls.read.length, 0);
    assert.equal(h.fake.operations.size, 1);
    assert.equal(h.fake.audits.length, 0);
    h.fake.assertReleased();
  }
});

test('staff takeover or version change after reservation blocks dispatch', async () => {
  for (const change of [{ mode: 'human', version: expectedVersion }, { mode: 'bot', version: expectedVersion + 1 }]) {
    const h = harness();
    h.fake.onCommit = number => { if (number === 1) Object.assign(h.fake.owner, change); };
    assert.deepEqual(await h.run(), { status: 'paused', reason: 'staff_takeover' });
    assert.equal(h.calls.post.length, 0);
    assert.equal(h.calls.read.length, 0);
    assert.equal([...h.fake.operations.values()][0].status, 'blocked');
    h.fake.assertReleased();
  }
});

test('demo transport prepares a letter without claiming it was sent', async () => {
  const h = harness({ emailStatus: 'demo' });
  const result = await h.run();
  assert.equal(result.status, 'prepared');
  assert.equal(result.transport_state, 'demo');
  assert.equal(h.calls.post.length, 1);
  assert.equal(h.calls.read.length, 1);
  assert.equal([...h.fake.operations.values()][0].status, 'prepared');
  assert.equal(h.fake.audits.length, 1);
  h.fake.assertReleased();
});

test('accepted delivery states are recorded as accepted, never inferred from another booking', async () => {
  for (const emailStatus of ['accepted', 'ok_sent', 'ok_delivered', 'ok_read', 'unrecognized']) {
    const h = harness({ emailStatus });
    const result = await h.run();
    assert.equal(result.status, emailStatus === 'unrecognized' ? 'unknown' : 'accepted');
    assert.equal(result.transport_state, emailStatus);
    assert.equal(h.calls.post.length, 1);
    assert.equal([...h.fake.operations.values()][0].status, result.status);
    h.fake.assertReleased();
  }
});

test('POST destination comes from server verification and its body contains no recipient', async () => {
  const h = harness();
  const userReference = 'attacker@example.invalid?booking=client-controlled';
  await h.run('request-1', 'case-1', userReference);
  assert.deepEqual(h.calls.verify, [['case-1', userReference]]);
  const { url, init } = h.calls.post[0];
  assert.equal(url, `https://resend.invalid/admin/bookings/${encodeURIComponent(bookingId)}/resend`);
  assert.equal(init?.method, 'POST');
  assert.equal(init?.body, '{}');
  assert.deepEqual(JSON.parse(String(init?.body)), {});
  assert.ok(init?.signal instanceof AbortSignal);
  assert.deepEqual(init?.headers, { Authorization: 'Bearer offline-token', 'Content-Type': 'application/json' });
  const request = JSON.stringify(h.calls.post);
  for (const forbidden of [userReference, 'attacker@example.invalid', 'original@example.invalid', 'foreign@example.invalid']) {
    assert.ok(!request.includes(forbidden));
  }
  assert.deepEqual(h.calls.read, [`/events/${encodeURIComponent(eventId)}/bookings`]);
  h.fake.assertReleased();
});

test('HTTP rejection stores a bounded reason and does not expose the response body', async () => {
  const h = harness({ httpStatus: 503 });
  const result = await h.run();
  assert.equal(result.status, 'failed');
  assert.equal(result.reason, 'esse_http_503');
  assert.ok(JSON.stringify(result).length < 200);
  assert.ok(!JSON.stringify([result, [...h.fake.operations.values()], h.fake.audits]).includes('PRIVATE_RESPONSE_BODY'));
  assert.equal(h.calls.post.length, 1);
  assert.equal(h.calls.read.length, 0);
  assert.equal((await h.run()).status, 'failed');
  assert.equal(h.calls.post.length, 1);
  h.fake.assertReleased();
});

test('a timed-out POST is persisted as unknown and the same request is never retried', async () => {
  const h = harness({ transportError: new DOMException('PRIVATE_TIMEOUT_DETAIL', 'TimeoutError') });
  const result = await h.run();
  assert.equal(result.status, 'unknown');
  assert.equal(result.reason, 'resend_result_unknown');
  assert.equal([...h.fake.operations.values()][0].status, 'unknown');
  assert.equal((await h.run()).status, 'unknown');
  assert.equal(h.calls.post.length, 1);
  assert.equal(h.calls.read.length, 0);
  assert.equal(h.fake.operations.size, 1);
  assert.ok(!JSON.stringify([result, h.fake.audits]).includes('PRIVATE_TIMEOUT_DETAIL'));
  h.fake.assertReleased();
});

test('simultaneous duplicate requests reserve one operation and dispatch at most once', async () => {
  const h = harness({ emailStatus: 'accepted' });
  const results = await Promise.all([h.run(), h.run()]);
  assert.equal(h.fake.operations.size, 1);
  assert.equal(h.calls.post.length, 1);
  assert.ok(results.some(result => result.status === 'accepted'));
  assert.ok(results.every(result => ['reserved', 'accepted'].includes(result.status)));
  assert.equal((await h.run()).status, 'accepted');
  assert.equal(h.calls.post.length, 1);
  h.fake.assertReleased();
});

test('two cases competing for the last daily slot dispatch only one letter for that booking', async () => {
  const h = harness({ seed: [existing('prepared', 'earlier-1'), existing('unknown', 'earlier-2')] });
  const results = await Promise.all([h.run('request-a', 'case-a'), h.run('request-b', 'case-b')]);
  assert.equal(results.filter(result => result.status === 'prepared').length, 1);
  assert.equal(results.filter(result => result.reason === 'resend_limit').length, 1);
  assert.equal(h.calls.post.length, 1);
  assert.equal(h.fake.operations.size, 3);
  h.fake.assertReleased();
});