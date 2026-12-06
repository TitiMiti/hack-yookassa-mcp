import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { randomUUID } from 'node:crypto';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { bookingFacts, rublesToKop } from './policy.js';
import { searchHash } from './conversation.js';
import { audit, db } from './db.js';
async function esse(path: string) {
  if (!process.env.ESSE_API_TOKEN) throw new Error('ESSE unavailable');
  const response = await fetch(`${process.env.ESSE_API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${process.env.ESSE_API_TOKEN}` }, signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`ESSE HTTP ${response.status}`);
  return response.json() as Promise<any>;
}
let indexing: Promise<void> | null = null;
export const integrationStatus = { esse: 'not_checked', mcp: 'not_checked', bookings: 0, indexedAt: '' };
export async function refreshIndex() {
  if (indexing) return indexing;
  indexing = (async () => {
    const data = await esse('/events');
    const events = Array.isArray(data) ? data : data.events;
    if (!Array.isArray(events)) throw new Error('Unexpected events schema');
    const next: { event: any; bookingId: string; keys: string[] }[] = [];
    for (let i = 0; i < events.length; i += 4) {
      await Promise.all(events.slice(i, i + 4).map(async (event: any) => {
        const d = await esse(`/events/${encodeURIComponent(event.id)}/bookings`);
        if (!Array.isArray(d.bookings)) throw new Error('Unexpected booking schema');
        next.push(...d.bookings.map((booking: any) => ({
          event: { id: event.id, title: event.title, starts_at: event.starts_at, branch_id: event.branch_id },
          bookingId: String(booking.id),
          keys: [booking.email, booking.phone, booking.code, booking.payment_id].filter(Boolean).map(v => searchHash(String(v))),
        })));
      }));
    }
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock(735120)');
      for (const entry of next) await c.query(`INSERT INTO booking_index(booking_id,event_id,event,search_keys) VALUES($1,$2,$3,$4)
        ON CONFLICT(booking_id) DO UPDATE SET event_id=$2,event=$3,search_keys=$4,updated_at=now()`, [entry.bookingId,String(entry.event.id),entry.event,entry.keys]);
      await c.query('DELETE FROM booking_index WHERE NOT(booking_id = ANY($1::text[]))', [next.map(e => e.bookingId)]);
      await c.query('COMMIT');
    } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    Object.assign(integrationStatus, { esse: 'ok', bookings: next.length, indexedAt: new Date().toISOString() });
    await audit(null, 'esse.index_refreshed', { events: events.length, bookings: next.length });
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
    return { status: p.status, amount_kop: rublesToKop(p.amount.value), currency: p.amount.currency, shop_id: p.recipient?.account_id == null ? null : String(p.recipient.account_id), test: typeof p.test === 'boolean' ? p.test : null };
  } catch (e) { integrationStatus.mcp = 'unavailable'; mcp = null; throw e; }
}
export async function lookupOrder(caseId: string, key: string, eventHint?: string, eventDate?: string) {
  const freshness = await db.query('SELECT max(updated_at) AS at FROM booking_index');
  if (!freshness.rows[0].at || Date.now() - new Date(freshness.rows[0].at).getTime() > 300000) await refreshIndex();
  const updated = (await db.query('SELECT max(updated_at) AS at FROM booking_index')).rows[0].at;
  if (!updated || Date.now() - new Date(updated).getTime() > 600000) throw new Error('Booking index unavailable');
  const rows = await db.query('SELECT booking_id,event FROM booking_index WHERE search_keys @> ARRAY[$1]::text[] AND updated_at>now()-interval \'10 minutes\'', [key]);
  let matches = rows.rows;
  if (eventHint) {
    const words = eventHint.toLocaleLowerCase('ru').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(w => w.length > 2 && !['концерт','концерта','билеты','декабря','декабрь'].includes(w));
    if (words.length) matches = matches.filter(b => words.some(w => String(b.event.title).toLocaleLowerCase('ru').includes(w)));
  }
  if (eventDate) matches = matches.filter(b => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(new Date(b.event.starts_at)) === eventDate);
  await audit(caseId, 'esse.search', { matches: matches.length });
  if (!matches.length) return { status: 'not_found' as const };
  if (matches.length > 1) return { status: 'ambiguous' as const };
  const { event, booking_id: bookingId } = matches[0];
  const saved = await db.query(`INSERT INTO case_orders(case_id,order_ref,booking_id,event_id) VALUES($1,$2,$3,$4)
    ON CONFLICT(case_id,booking_id) DO UPDATE SET checked_at=now() RETURNING order_ref`, [caseId, randomUUID(), bookingId, String(event.id)]);
  return { status: 'found' as const, order_ref: saved.rows[0].order_ref as string };
}
export async function verifyOrder(caseId: string, orderRef: string) {
  const row = (await db.query('SELECT o.*,i.event FROM case_orders o JOIN booking_index i USING(booking_id) WHERE o.case_id=$1 AND o.order_ref=$2', [caseId, orderRef])).rows[0];
  if (!row) throw new Error('Order outside case');
  const event = row.event;
  const fresh = await esse(`/events/${encodeURIComponent(event.id)}/bookings`);
  const b = fresh.bookings.find((v: any) => String(v.id) === row.booking_id);
  if (!b) return { status: 'human_review', reason: 'booking_changed', deliverable: false };
  const facts: any = bookingFacts(b, event);
  if (b.payment_id) {
    try { facts.payment = await paymentFacts(caseId, b.payment_id); }
    catch { return { status: 'human_review', facts, reason: 'payment_unverified', deliverable: false }; }
  }
  const consistent = facts.payment?.amount_kop === facts.amount_kop && facts.payment?.currency === 'RUB';
  const trustedShop = Boolean(process.env.YOOKASSA_SHOP_ID) && facts.payment?.shop_id === process.env.YOOKASSA_SHOP_ID;
  const ticketValid = b.status === 'paid' && Array.isArray(b.seats) && b.seats.length > 0 && b.refund?.status !== 'pending' && !(Number(b.refund?.amount_kop) > 0);
  const deliverable = consistent && trustedShop && facts.payment?.status === 'succeeded' && ticketValid;
  Object.assign(facts, { ticket_state: ticketValid ? 'valid' : 'not_deliverable' });
  await db.query('UPDATE case_orders SET facts=$3,checked_at=now() WHERE case_id=$1 AND order_ref=$2', [caseId,orderRef,facts]);
  const reason = !trustedShop ? 'shop_unverified' : !consistent ? 'payment_mismatch' : !ticketValid ? 'ticket_not_valid' : facts.payment?.status !== 'succeeded' ? 'payment_not_succeeded' : 'verified';
  await audit(caseId, 'order.verified', { order_ref: orderRef, deliverable, reason });
  return { status: deliverable ? 'ready' : 'human_review', deliverable, facts, reason, bookingId: row.booking_id, eventId: row.event_id };
}

export const resendNeutral = process.env.ESSE_RESEND_ENABLED === 'true'
  ? 'Если с указанными данными есть оплаченный заказ с действующими билетами, повторное письмо на почту покупки подготовлено. Проверьте также папки «Спам» и «Промоакции». Если письма нет, напишите здесь — подключим сотрудника.'
  : 'Сохранил запрос для проверки сотрудником. Повторно отправить билеты можно только на почту, указанную при покупке. Если письма нет, проверьте папки «Спам» и «Промоакции» и напишите здесь — продолжим разбираться.';

export async function resendTickets(caseId: string, orderRef: string, requestId: string, expectedVersion: number,
  dependencies: { verify?:typeof verifyOrder; transport?:typeof fetch; read?:typeof esse; database?:typeof db } = {}) {
  const verified = await (dependencies.verify ?? verifyOrder)(caseId, orderRef);
  if (!verified.deliverable) return { status: 'human_review', reason: verified.reason, facts: verified.facts };
  if (process.env.ESSE_RESEND_ENABLED !== 'true') return { status: 'human_review', reason: 'resend_disabled' };
  const c = await (dependencies.database ?? db).connect();
  const operationId = randomUUID();
  const idempotencyKey = `resend:${requestId}`;
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['resend:'+verified.bookingId]);
    const existing = (await c.query('SELECT status,result FROM operations WHERE idempotency_key=$1', [idempotencyKey])).rows[0];
    if (existing) { await c.query('COMMIT'); return { status: existing.status, ...existing.result }; }
    const count = await c.query(`SELECT count(*)::int AS n FROM operations WHERE booking_id=$1 AND kind='resend_email'
      AND created_at >= date_trunc('day',now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow' AND status!='blocked'`, [verified.bookingId]);
    if (count.rows[0].n >= 3) { await c.query('COMMIT'); return { status: 'human_review', reason: 'resend_limit' }; }
    await c.query("INSERT INTO operations(id,case_id,request_id,kind,booking_id,idempotency_key,status) VALUES($1,$2,$3,'resend_email',$4,$5,'reserved')", [operationId,caseId,requestId,verified.bookingId,idempotencyKey]);
    await c.query('COMMIT'); // The reservation survives a process crash; unknown POSTs are never retried blindly.
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['resend:'+verified.bookingId]);
    const owner = (await c.query('SELECT mode,version FROM cases WHERE id=$1 FOR UPDATE', [caseId])).rows[0];
    if (owner?.mode !== 'bot' || owner.version !== expectedVersion) {
      await c.query("UPDATE operations SET status='blocked',updated_at=now() WHERE id=$1", [operationId]);
      await c.query('COMMIT'); return { status: 'paused', reason: 'staff_takeover' };
    }
    let result: any;
    try {
      const response = await (dependencies.transport ?? fetch)(`${process.env.ESSE_API_BASE}/bookings/${encodeURIComponent(verified.bookingId)}/resend`, {
        method: 'POST', headers: { Authorization: `Bearer ${process.env.ESSE_API_TOKEN}`, 'Content-Type':'application/json' },
        body: '{}', signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) result = { status: 'failed', reason: `esse_http_${response.status}` };
      else {
        const fresh = await (dependencies.read ?? esse)(`/events/${encodeURIComponent(verified.eventId)}/bookings`);
        const b = fresh.bookings.find((v:any) => String(v.id) === verified.bookingId);
        const state = String(b?.email_status ?? 'unknown');
        result = { status: state === 'demo' ? 'prepared' : ['accepted','ok_sent','ok_delivered','ok_read'].includes(state) ? 'accepted' : 'unknown', transport_state: state };
      }
    } catch { result = { status: 'unknown', reason: 'resend_result_unknown' }; }
    await c.query('UPDATE operations SET status=$2,result=$3,updated_at=now() WHERE id=$1', [operationId,result.status,result]);
    await c.query('INSERT INTO audit_log(case_id,action,detail) VALUES($1,\'esse.resend\',$2)', [caseId,{ operation_id:operationId,...result }]);
    await c.query('COMMIT');
    return { ...result, operation_id:operationId };
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}