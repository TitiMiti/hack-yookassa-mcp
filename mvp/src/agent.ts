import { randomUUID, createHash } from 'node:crypto';
import { db, audit } from './db.js';
import { lookupOrder, verifyOrder, resendTickets, resendNeutral } from './gateways.js';
import { agentTurn } from './llm.js';
import { registerSearches, redactHistory, resolveSearch, type CaseContext } from './conversation.js';
import { invitationTurn } from './invitations.js';
export { llmStatus } from './llm.js';

const handoffText = 'Передал ваше обращение сотруднику клуба. Он продолжит в этом чате. История сохранена, повторять ничего не нужно.';
export async function processMessage(caseId: string, text: string, options: { messageId: string; expectedVersion: number }) {
  const row = (await db.query('SELECT context FROM cases WHERE id=$1', [caseId])).rows[0];
  const invitation = invitationTurn((row.context as CaseContext).club_invitation, text);
  if (invitation) {
    const updated = { ...row.context, club_invitation: invitation.invitation };
    await db.query('UPDATE cases SET context=$2 WHERE id=$1', [caseId, updated]);
    if (invitation.handoff) {
      const requestId = randomUUID();
      const saved = await db.query(`INSERT INTO requests(id,case_id,type,status,dedup_key,result)
        VALUES($1,$2,'club_invitation','human_review','club_invitation',$3)
        ON CONFLICT(case_id,dedup_key) DO UPDATE SET result=EXCLUDED.result RETURNING id`,
      [requestId, caseId, { reason: 'presentation_invitation', ...invitation.invitation }]);
      await audit(caseId, 'club_invitation.requested', { request_id: saved.rows[0].id });
      return { reply: invitation.reply, handoff: true, requestId: saved.rows[0].id };
    }
    return { reply: invitation.reply, handoff: false };
  }
  const registered = registerSearches(row.context as CaseContext, text);
  let context = registered.context;
  const saveContext = () => db.query('UPDATE cases SET context=$2 WHERE id=$1', [caseId,context]);
  await saveContext();
  const history = (await db.query('SELECT role,content FROM (SELECT id,role,content,created_at FROM messages WHERE case_id=$1 AND (created_at,id)<=(SELECT created_at,id FROM messages WHERE id=$2) ORDER BY created_at DESC,id DESC LIMIT 8) h ORDER BY created_at,id', [caseId,options.messageId])).rows
    .map(m => ({ role:m.role, content:redactHistory(m.content,context) }));

  async function request(type: string, params: Record<string, unknown>, run: (id:string)=>Promise<any>) {
    const key = createHash('sha256').update(JSON.stringify([options.messageId,type,params])).digest('hex');
    const inserted = await db.query(`INSERT INTO requests(id,case_id,type,status,dedup_key) VALUES($1,$2,$3,'processing',$4)
      ON CONFLICT(case_id,dedup_key) DO NOTHING RETURNING id`, [randomUUID(),caseId,type,key]);
    if (!inserted.rowCount) {
      const old = (await db.query('SELECT id,result FROM requests WHERE case_id=$1 AND dedup_key=$2', [caseId,key])).rows[0];
      return { id:old.id, result:old.result };
    }
    const id = inserted.rows[0].id;
    let result: any;
    try { result = await run(id); }
    catch { result = { status:'human_review', reason:'integration_unavailable' }; }
    await db.query('UPDATE requests SET status=$2,result=$3 WHERE id=$1', [id,result.status,result]);
    await audit(caseId,'request.processed',{ request_id:id,type,status:result.status });
    return { id,result };
  }
  async function handoff(reason: string, summary?: unknown) {
    const r = await request('human_review', { reason }, async () => ({ status:'human_review',reason,...(typeof summary === 'string' ? { summary } : {}) }));
    return { reply:handoffText,handoff:true,requestId:r.id };
  }
  if (registered.exceeded) return handoff('abuse_suspected');
  // Human requests are honoured immediately, even when the model/provider is unavailable.
  if (/^(?:пожалуйста[, ]*)?(?:(?:нужен|позовите|дайте|хочу|можно|подключите|пригласите)\s+)?(?:оператор[а]?|сотрудник[а]?|человек[а]?)(?:\s+пожалуйста)?[.!?]?$/i.test(text.trim())) return handoff('client_request');

  const results: any[] = [];
  for (let turn = 0; turn < 3; turn++) {
    let response;
    try { response = await agentTurn(caseId,{ stage:'orders',searchKnown:Boolean(context.searches?.length),results,previous:context.previous },history); }
    catch {
      await audit(caseId,'llm.unavailable_or_limited');
      return handoff('model_unavailable');
    }
    if (!response.toolCalls.length) {
      const reply = response.message ?? 'Подскажите, пожалуйста, что случилось с билетами?';
      // Internal reference labels can never be presented as a customer's identifiers.
      if (/\[contact_|https?:\/\/|(?:create_request|get_request_result|order_ref)/i.test(reply)) return handoff('invalid_model_reply');
      if (!context.searches?.length && /(?:помогаю|помочь|вопрос|тема).*(?:билет|ЭССЕ)|(?:билет|ЭССЕ).*(?:помочь|тема)/i.test(reply)) context.off_topic_count = (context.off_topic_count ?? 0)+1;
      else context.off_topic_count = 0;
      await saveContext();
      if ((context.off_topic_count ?? 0) >= 3) return handoff('no_progress');
      return { reply,handoff:false };
    }
    for (const call of response.toolCalls) {
      context.previous = [...(context.previous ?? []),call].slice(-8);
      await saveContext();
      const args = call.arguments;
      if (call.name === 'handoff') return handoff(String(args.reason),args.summary);
      if (call.name === 'get_request_result') {
        const owned = (await db.query('SELECT id,type,status FROM requests WHERE id=$1 AND case_id=$2', [args.request_id,caseId])).rows[0];
        if (!owned) return handoff('invalid_request_reference');
        // A public projection prevents the conversation agent from inferring whether an order exists.
        results.push({ request_id:owned.id,type:owned.type,status:'completed',client_template:resendNeutral });
        continue;
      }
      if (call.name !== 'create_request') return handoff('unsupported_tool');
      const params = (args.params ?? {}) as Record<string,unknown>;
      const type = String(args.type);
      if (type === 'human_review') return handoff(String(params.reason ?? 'info_request'),params.summary);
      if (type === 'create_repay_invoice') return handoff('repayment_needs_staff');
      const search = resolveSearch(context,params.query_ref);
      if (!search) return { reply:'Подскажите, пожалуйста, email или телефон, который указывали при покупке, и на какой концерт билеты?',handoff:false };
      if (typeof params.event_hint === 'string') context.event_hint = params.event_hint;
      if (typeof params.event_date === 'string') context.event_date = params.event_date;
      await saveContext();
      if (['email','phone'].includes(search.kind) && !context.event_hint && !context.event_date) return { reply:'На какой концерт вы покупали билеты — подскажите название или дату?',handoff:false };
      const r = await request(type,params,async id => {
        const found = await lookupOrder(caseId,search.hash,context.event_hint,context.event_date);
        if (found.status !== 'found') return { status:found.status === 'ambiguous' ? 'needs_information' : 'human_review',reason:found.status };
        context.last_order_ref = found.order_ref;
        await saveContext();
        const verified = await verifyOrder(caseId,found.order_ref);
        if (!verified.deliverable) return { status:'human_review',reason:verified.reason,facts:verified.facts };
        if (type === 'verify_order') return { status:'completed',facts:verified.facts,reason:'verified_anonymous' };
        const operation = await resendTickets(caseId,found.order_ref,id,options.expectedVersion);
        return { status:['prepared','accepted'].includes(operation.status) ? 'completed' : operation.status === 'paused' ? 'paused' : 'human_review',facts:verified.facts,operation };
      });
      // Same content, mode and public state for found/missing/ambiguous/refunded orders.
      // Staff sees the exact internal outcome, including outbox vs transport acceptance.
      return { reply:resendNeutral,handoff:process.env.ESSE_RESEND_ENABLED !== 'true',requestId:r.id };
    }
  }
  return handoff('no_progress');
}