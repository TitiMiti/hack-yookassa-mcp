import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rublesToKop, normalizeContact, bookingFacts, safeModelText } from '../src/policy.js';
test('money conversion is exact and rejects invalid values', () => {
  assert.equal(rublesToKop('1500.01'), 150001);
  assert.equal(rublesToKop('0.29'), 29);
  assert.equal(rublesToKop(1500), 150000);
  for (const value of ['1.001', '-5', 'Infinity', '1e3', 'NaN']) assert.throws(() => rublesToKop(value));
});
test('normalization preserves codes and matches contact formats', () => {
  assert.equal(normalizeContact(' TEST@Example.com '), 'test@example.com');
  assert.equal(normalizeContact('8 (900) 123-45-67'), '79001234567');
  assert.equal(normalizeContact('001234'), '001234');
});
test('booking sanitization uses an allowlist, including against nested secrets', () => {
  const result = bookingFacts({ status: 'paid', amount: '1500', token: 'SECRET', code: '123456', email: 'secret@example.com', phone: '+70000000000', admin_note: 'SECRET', payment_id: 'payment', seats: [{ token: 'SECRET' }] }, { title: 'Test jazz', starts_at: 1 });
  const json = JSON.stringify(result);
  for (const secret of ['SECRET', '123456', 'secret@example.com', '+70000000000', 'payment_id']) assert.ok(!json.includes(secret));
  assert.equal(result.amount_kop, 150000);
  assert.equal(result.tickets, 1);
});
test('model history redacts contacts, links and booking codes', () => {
  const text = safeModelText('Номер 123456, a@example.com +7 (900) 123-45-67 https://site.test/token/SECRET');
  for (const secret of ['123456', 'example.com', '900', 'SECRET']) assert.ok(!text.includes(secret));
});