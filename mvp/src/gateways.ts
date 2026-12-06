import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createHmac } from 'node:crypto';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { normalizeContact, bookingFacts, rublesToKop } from './policy.js';
import { audit, db } from './db.js';
async function esse(path: string) {
  if (!process.env.ESSE_API_TOKEN) throw new Error('ESSE unavailable');
  const response = await fetch(`${process.env.ESSE_API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${process.env.ESSE_API_TOKEN}` }, signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`ESSE HTTP ${response.status}`);
  return response.json() as Promise<any>;
}
type Indexed = { event: any; bookingId: number | string; keys: string[] };
function searchHash(value: string) {
  return createHmac('sha256', process.env.SESSION_SECRET!).update(normalizeContact(value)).digest('hex');
}
let index: Indexed[] = [];
let indexedAt = 0;
let indexing: Promise<void> | null = null;
export const integrationStatus = { esse: 'not_checked', mcp: 'not_checked', bookings: 0, indexedAt: '' };
export async function refreshIndex() {
  if (indexing) return indexing;
  indexing = (async () => {
    const data = await esse('/events');
    const events = Array.isArray(data) ? data : data.events;
    if (!Array.isArray(events)) throw new Error('Unexpected events schema');
    const next: Indexed[] = [];
    for (let i = 0; i < events.length; i += 4) {
      await Promise.all(events.slice(i, i + 4).map(async (event: any) => {
        const d = await esse(`/events/${encodeURIComponent(event.id)}/bookings`);
        if (!Array.isArray(d.bookings)) throw new Error('Unexpected booking schema');
        next.push(...d.bookings.map((booking: any) => ({
          event: { id: event.id, title: event.title, starts_at: event.starts_at, branch_id: event.branch_id },
          bookingId: booking.id,
          keys: [booking.email, booking.phone, booking.code, booking.payment_id].filter(Boolean).map(v => searchHash(String(v))),
        })));
      }));
    }
    index = next; indexedAt = Date.now();
    Object.assign(integrationStatus, { esse: 'ok', bookings: index.length, indexedAt: new Date().toISOString() });
    await audit(null, 'esse.index_refreshed', { events: events.length, bookings: index.length });
  })().catch(async () => { integrationStatus.esse = 'unavailable'; await audit(null, 'esse.index_failed'); })
    .finally(() => { indexing = null; });
  return indexing;
}
let mcp: Client | null = null;
let connecting: Promise<Client> | null = null;
export async function connectMcp(): Promise<Client> {
  if (mcp) return mcp;
  if (connecting) return connecting;
  connecting = (async () => {
    const client = new Client({ name: 'esse-support', version: '0.1.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(process.env.YOOKASSA_MCP_URL!), {
      requestInit: { headers: { Authorization: `Bearer ${process.env.YOOKASSA_MCP_TOKEN}` } },
    }));
    mcp = client; integrationStatus.mcp = 'ok'; return client;
  })().finally(() => { connecting = null; });
  return connecting;
}
export async function paymentFacts(caseId: string, paymentId: string) {
  const count = await db.query("SELECT count(*)::int AS n FROM audit_log WHERE case_id=$1 AND action='mcp.get_payment'", [caseId]);
  if (count.rows[0].n >= 20) throw new Error('MCP case limit');
  await audit(caseId, 'mcp.get_payment');
  try {
    const client = await connectMcp();
    const result = await client.callTool({ name: 'get_payment', arguments: { id: paymentId } }, undefined, { timeout: 20000 });
    if (result.isError) throw new Error('MCP tool error');
    let data: any = result.structuredContent;
    if (!data) {
      const text = (result.content as any[])?.filter(c => c.type === 'text').map(c => c.text).join('\n');
      data = JSON.parse(text);
    }
    const p = data.payment ?? data;
    if (!p.status || !p.amount) throw new Error('Unexpected payment schema');
    integrationStatus.mcp = 'ok';
    return { status: p.status, amount_kop: rublesToKop(p.amount.value), currency: p.amount.currency, test: typeof p.test === 'boolean' ? p.test : null };
  } catch (e) { integrationStatus.mcp = 'unavailable'; mcp = null; throw e; }
}
export async function findOrder(caseId: string, query: string) {
  if (!indexedAt || Date.now() - indexedAt > 300000) await refreshIndex();
  if (!indexedAt || Date.now() - indexedAt > 600000) throw new Error('Index unavailable');
  const key = searchHash(query);
  const matches = index.filter(b => b.keys.includes(key));
  await audit(caseId, 'esse.search', { matches: matches.length });
  if (!matches.length) return { status: 'needs_information', reason: 'Заказ не найден. Уточните исходный email или номер заказа.' };
  if (matches.length > 1) return { status: 'needs_information', reason: 'Найдено несколько заказов. Уточните шестизначный номер заказа.' };
  const { event, bookingId } = matches[0];
  const fresh = await esse(`/events/${encodeURIComponent(event.id)}/bookings`);
  const b = fresh.bookings.find((v: any) => v.id === bookingId);
  if (!b) return { status: 'human_review', reason: 'Состояние заказа изменилось, требуется сотрудник.' };
  const facts: any = bookingFacts(b, event);
  if (b.payment_id) {
    try { facts.payment = await paymentFacts(caseId, b.payment_id); }
    catch { return { status: 'human_review', facts, reason: 'Заказ прочитан в ESSE, но платёж не подтверждён через ЮKassa. Нужна проверка сотрудника.' }; }
  }
  if (facts.payment && (facts.payment.amount_kop !== facts.amount_kop || facts.payment.currency !== 'RUB')) return { status: 'human_review', facts, reason: 'Сумма или валюта платежа не совпала с заказом.' };
  return { status: 'needs_verification', facts, reason: 'Поиск не подтверждает личность. PDF, защищённые ссылки и смена адреса доступны только после проверки сотрудником. Повторная отправка письма ещё не подключена.' };
}