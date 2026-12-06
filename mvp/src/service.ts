import { randomUUID } from 'node:crypto';
import { db,audit } from './db.js';
import { processMessage } from './agent.js';

type Sender = (caseId:string,text:string)=>Promise<{externalId:string}|null>;
let sendExternal: Sender | undefined;
let changeExternalMode: ((caseId:string,mode:'human'|'bot')=>Promise<void>) | undefined;
export function setExternalSender(sender: Sender) { sendExternal = sender; }
export function setExternalModeChanger(changer: typeof changeExternalMode) { changeExternalMode = changer; }

/** Both the Website endpoint and the durable Chatwoot worker use the same case lock and version gate. */
export async function processStoredMessage(caseId:string,messageId:string) {
  const c = await db.connect();
  let locked = false;
  try {
    locked = (await c.query('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked',[caseId])).rows[0].locked;
    if (!locked) throw new Error('Case busy');
    const message = (await c.query('SELECT * FROM messages WHERE id=$1 AND case_id=$2',[messageId,caseId])).rows[0];
    const owner = (await c.query('SELECT mode,version,channel FROM cases WHERE id=$1',[caseId])).rows[0];
    if (!message || !owner || message.processed_at) return;
    if (owner.mode === 'human') { await c.query('UPDATE messages SET processed_at=now() WHERE id=$1',[messageId]); return; }
    let result: {reply:string;handoff:boolean;requestId?:string};
    if (Array.isArray(message.attachments) && message.attachments.length) {
      const requestId = randomUUID();
      await c.query("INSERT INTO requests(id,case_id,type,status,result) VALUES($1,$2,'human_review','human_review',$3)",[requestId,caseId,{reason:'attachment_needs_staff'}]);
      result = {reply:'Файл получен. Передал ваше обращение сотруднику клуба, он продолжит в этом чате.',handoff:true,requestId};
    } else result = await processMessage(caseId,message.content,{messageId,expectedVersion:owner.version});
    await c.query('BEGIN');
    const fresh = (await c.query('SELECT mode,version FROM cases WHERE id=$1 FOR UPDATE',[caseId])).rows[0];
    await c.query('UPDATE messages SET processed_at=now() WHERE id=$1',[messageId]);
    if (fresh.mode !== 'bot' || fresh.version !== owner.version) {
      await c.query('COMMIT');
      await audit(caseId,'reply.suppressed_after_takeover');
      return;
    }
    const responseId = randomUUID();
    await c.query(`INSERT INTO messages(id,case_id,role,content,reply_to,delivery_status) VALUES($1,$2,'assistant',$3,$4,$5)
      ON CONFLICT(reply_to) DO NOTHING`,[responseId,caseId,result.reply,messageId,owner.channel === 'chatwoot' ? 'reserved' : 'delivered']);
    // Reserve the response before the external POST. A crash/unknown POST never produces another reply automatically.
    await c.query('COMMIT');
    let delivered = true;
    if (owner.channel === 'chatwoot') {
      try {
        if (!sendExternal) throw new Error('External sender unavailable');
        const external = await sendExternal(caseId,result.reply);
        delivered = Boolean(external);
        await c.query('UPDATE messages SET delivery_status=$2,external_id=$3 WHERE id=$1',[responseId,external ? 'delivered':'suppressed',external?.externalId ?? null]);
      } catch {
        await c.query("UPDATE messages SET delivery_status='unknown' WHERE id=$1",[responseId]);
        await audit(caseId,'reply.delivery_unknown');
        throw Object.assign(new Error('Outgoing delivery unknown'),{code:'CHATWOOT_OUTGOING_UNKNOWN'});
      }
    }
    if (result.handoff && delivered) {
      await c.query("UPDATE cases SET mode='human',version=version+1 WHERE id=$1 AND version=$2",[caseId,owner.version]);
      if (owner.channel === 'chatwoot' && changeExternalMode) {
        try { await changeExternalMode(caseId,'human'); }
        catch { await audit(caseId,'chatwoot.handoff_sync_failed'); }
      }
    }
  } finally {
    await c.query('ROLLBACK');
    if (locked) await c.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[caseId]);
    c.release();
  }
}