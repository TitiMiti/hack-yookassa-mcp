import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerSearches,redactHistory,resolveSearch } from '../src/conversation.js';
process.env.SESSION_SECRET = 'offline-test-secret-not-used-on-server';
test('contact references persist across turns and equivalent contacts cannot evade search limits', () => {
  const first = registerSearches({},'Почта Guest@EXAMPLE.com, номер 599944');
  const second = registerSearches(first.context,'guest@example.com');
  assert.equal(second.context.searches?.length,2);
  assert.equal(resolveSearch(second.context,'[contact_1]')?.kind,'email');
  assert.equal(resolveSearch(second.context,'[contact_2]')?.kind,'code');
  assert.equal(resolveSearch(second.context,'[contact_88]'),undefined);
  assert.equal(resolveSearch(second.context,undefined),undefined);
  assert.ok(!JSON.stringify(second.context).includes('example.com'));
});
test('more than three different search identifiers triggers the case boundary', () => {
  const r = registerSearches({},'a@example.com b@example.com c@example.com d@example.com');
  assert.equal(r.exceeded,true);
  assert.equal(r.context.searches?.length,3);
});
test('redacted conversation preserves stable references without contacts, codes, URLs or payment identifiers', () => {
  const text = 'Заказ 599944, guest@example.com, +7 (000) 000-00-01, платёж 12345678-1234-1234-1234-123456789abc https://book.example.test/secret';
  const {context} = registerSearches({},text);
  const redacted = redactHistory(text,context);
  assert.ok(redacted.includes('[contact_1]'));
  for (const secret of ['599944','guest@example.com','000-00','12345678','https://','secret']) assert.ok(!redacted.includes(secret));
  assert.ok(!redacted.includes('undefined'));
});