import { test } from 'node:test';
import assert from 'node:assert/strict';
import { invitationTurn } from '../src/invitations.js';

test('secret phrase collects contact, city and two guests before handing off', () => {
  const start = invitationTurn(undefined, 'Хочу в клуб!')!;
  assert.equal(start.handoff, false);
  assert.match(start.reply, /email или телефон/);
  const email = invitationTurn(start.invitation, 'Guest@example.test')!;
  assert.equal(email.invitation?.contact?.value, 'guest@example.test');
  assert.match(email.reply, /Москве или Ростове/);
  const city = invitationTurn(email.invitation, 'В Ростове')!;
  assert.match(city.reply, /на одного или на двоих/);
  const guests = invitationTurn(city.invitation, 'На двоих, пожалуйста')!;
  assert.equal(guests.handoff, true);
  assert.deepEqual(guests.invitation, {
    status: 'ready', contact: { kind: 'email', value: 'guest@example.test' }, city: 'Ростов-на-Дону', guests: 2,
  });
  assert.match(guests.reply, /свяжется с вами/);
  assert.ok(guests.reply.includes('https://essedon.ru/'));
  assert.ok(!guests.reply.includes('jazzesse.ru'));
});

test('all details in the trigger message complete the flow immediately', () => {
  const result = invitationTurn(undefined, 'Я хочу в клуб. Москва, один, guest@example.test')!;
  assert.equal(result.handoff, true);
  assert.equal(result.invitation?.guests, 1);
  assert.ok(result.reply.includes('https://jazzesse.ru/#afisha'));
  assert.ok(!result.reply.includes('https://essedon.ru/'));
});

test('phone is normalized and its digits are never treated as number of guests', () => {
  const result = invitationTurn(undefined, 'Хочу в клуб, 8 (999) 222-11-22, Москва')!;
  assert.equal(result.invitation?.contact?.value, '+79992221122');
  assert.equal(result.invitation?.guests, undefined);
  assert.equal(result.handoff, false);
});

test('invalid contacts and excessive party size do not complete an invitation', () => {
  const start = invitationTurn(undefined, 'Хочу в клуб')!;
  const invalid = invitationTurn(start.invitation, 'guest@invalid 123456 4111111111111111')!;
  assert.equal(invalid.invitation?.contact, undefined);
  const result = invitationTurn(undefined, 'Хочу в клуб, Москва, одиннадцать человек, guest@example.test')!;
  assert.equal(result.invitation?.guests, undefined);
  assert.equal(result.handoff, false);
});

test('ordinary ticket questions and quoted trigger do not start an invitation', () => {
  for (const text of ['Не пришли билеты', 'Хочу вернуть билеты', 'Что значит «хочу в клуб»?', 'Хочу в клубнику']) {
    assert.equal(invitationTurn(undefined, text), null);
  }
});

test('cancellation clears partial collection and staff requests bypass the flow', () => {
  const start = invitationTurn(undefined, 'Хочу в клуб')!;
  const cancel = invitationTurn(start.invitation, 'Отмена')!;
  assert.equal(cancel.invitation, undefined);
  assert.equal(cancel.handoff, false);
  assert.equal(invitationTurn(start.invitation, 'Нужен сотрудник'), null);
});

test('ready state can be resumed after a processing interruption', () => {
  const ready = invitationTurn(undefined, 'Хочу в клуб, guest@example.test, Москва, двое')!;
  const retry = invitationTurn(ready.invitation, 'двое')!;
  assert.equal(retry.handoff, true);
  assert.deepEqual(retry.invitation, ready.invitation);
});

test('completed invitation persists one staff request without LLM, booking or payment calls', async () => {
  const { db } = await import('../src/db.js');
  const { processMessage } = await import('../src/agent.js');
  const originalQuery = db.query;
  let context: Record<string, unknown> = {
    unrelated: 'preserved',
    club_invitation: { status: 'collecting', contact: { kind: 'email', value: 'guest@example.test' }, city: 'Москва' },
  };
  const requests = new Map<string, { id: string; result: unknown }>();
  const auditDetails: unknown[] = [];
  db.query = (async (sql: string, values: any[]) => {
    if (sql.startsWith('SELECT context FROM cases')) return { rows: [{ context }] };
    if (sql.startsWith('UPDATE cases SET context')) { context = values[1]; return { rows: [] }; }
    if (sql.startsWith('INSERT INTO requests')) {
      assert.match(sql, /'club_invitation','human_review','club_invitation'/);
      const saved = requests.get(values[1]) ?? { id: values[0], result: values[2] };
      requests.set(values[1], saved);
      return { rows: [{ id: saved.id }] };
    }
    if (sql.startsWith('INSERT INTO audit_log')) { auditDetails.push(values[2]); return { rows: [] }; }
    throw new Error('Unexpected non-invitation query: ' + sql);
  }) as typeof db.query;
  try {
    const options = { messageId: 'message-1', expectedVersion: 0 };
    const first = await processMessage('case-1', 'На двоих', options);
    const retried = await processMessage('case-1', 'На двоих', options);
    assert.equal(first.handoff, true);
    assert.equal(first.requestId, retried.requestId);
    assert.equal(requests.size, 1);
    assert.equal(context.unrelated, 'preserved');
    assert.deepEqual(requests.get('case-1')?.result, {
      reason: 'presentation_invitation', status: 'ready', contact: { kind: 'email', value: 'guest@example.test' }, city: 'Москва', guests: 2,
    });
    assert.ok(!JSON.stringify(auditDetails).includes('guest@example.test'));
    assert.ok(!first.reply.includes('guest@example.test'));
  } finally {
    db.query = originalQuery;
  }
});