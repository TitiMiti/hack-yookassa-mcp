export function rublesToKop(value: string | number): number {
  const s = String(value);
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error('Invalid money');
  const [whole, fraction = ''] = s.split('.');
  const result = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  if (!Number.isSafeInteger(result)) throw new Error('Invalid money');
  return result;
}
export function normalizeContact(value: string): string {
  const s = value.trim().toLowerCase();
  if (s.includes('@')) return s;
  if (/^[+\d\s()\-]+$/.test(s) && s.replace(/\D/g, '').length >= 10) return s.replace(/\D/g, '').replace(/^8(?=\d{10}$)/, '7');
  return s;
}
// Select fields explicitly: booking code, token, contacts, notes and URLs never enter LLM facts.
export function bookingFacts(b: Record<string, any>, event: Record<string, any>) {
  return {
    status: String(b.status), event: String(event.title), starts_at: event.starts_at,
    branch: event.branch_id, amount_kop: rublesToKop(b.amount ?? 0),
    tickets: Array.isArray(b.seats) ? b.seats.length : 0, has_payment: Boolean(b.payment_id),
  };
}
export function safeModelText(text: string): string {
  return text.replace(/https?:\/\/\S+/gi, '[ссылка скрыта]')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]')
    .replace(/\+?\d[\d ()-]{8,}\d/g, '[номер]')
    .replace(/\b\d{6}\b/g, '[код]');
}