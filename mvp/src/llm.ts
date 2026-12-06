import { z } from 'zod';
import { db } from './db.js';
import { boundedHistory, buildAgentPrompt, contactRefs, modelText, type AgentContext, type ChatMessage } from './prompts.js';

export type { AgentContext, ChatMessage } from './prompts.js';
export interface AgentTurnResult {
  message?: string;
  toolCalls: Array<{ name: string; arguments: Record<string, unknown> }>;
}
const reservation = 500;
const maxOutputTokens = 700;
const framingTokens = 2048;
const requestTypes = ['find_order', 'deliver_tickets', 'verify_order', 'create_repay_invoice', 'human_review'] as const;
const reasons = ['client_request', 'no_progress', 'contacts_unavailable', 'contact_change_needs_staff',
  'ambiguous_order', 'paid_but_not_issued', 'refund_needs_staff', 'special_circumstances', 'complaint',
  'info_request', 'abuse_suspected', 'repayment_needs_staff', 'transfer_needs_staff', 'deposit_needs_staff'] as const;
const paramsSchema = z.object({
  query_ref: z.string().regex(/^\[contact_[1-9]\d{0,3}\]$/).optional(),
  event_hint: z.string().min(1).max(200).optional(),
  event_date: z.string().date().optional(),
  reason: z.enum(reasons).optional(), summary: z.string().min(1).max(500).optional(),
}).strict();
const argumentSchemas = {
  create_request: z.object({ type: z.enum(requestTypes), params: paramsSchema }).strict(),
  get_request_result: z.object({ request_id: z.string().regex(/^[\w-]{1,100}$/) }).strict(),
  handoff: z.object({ reason: z.enum(reasons), summary: z.string().min(1).max(500).optional() }).strict(),
};
const usageSchema = z.object({
  prompt_tokens: z.number().int().nonnegative().max(1_000_000),
  completion_tokens: z.number().int().nonnegative().max(1_000_000),
});
const responseSchema = z.object({ choices: z.array(z.object({
  finish_reason: z.enum(['stop', 'tool_calls', 'function_call']),
  message: z.object({
    role: z.literal('assistant').optional(), content: z.string().max(12000).nullable().optional(),
    tool_calls: z.array(z.object({
      type: z.literal('function'), function: z.object({ name: z.string(), arguments: z.string().max(4000) }),
    })).max(4).optional(),
  }),
})).length(1) });

function invalidResponse(): Error { return new Error('LLM invalid response'); }

/** Fail closed with a bounded error; never include provider/user data in thrown messages. */
export function parseAgentResponse(data: unknown, allowedRefs: readonly string[] = []): AgentTurnResult {
  try {
    const message = responseSchema.parse(data).choices[0].message;
    let nativeCalls = message.tool_calls ?? [];
    let content = message.content?.trim();
    // Cloud.ru can expose GigaChat's native marker in content rather than
    // tool_calls. Its stop sequence can also consume the final envelope brace.
    // Decode only this exact wire format; never interpret ordinary prose/code.
    // The entire envelope and all arguments still pass the same strict schemas.
    const marker = '<|function_call|>';
    if (!nativeCalls.length && content?.startsWith(marker)) {
      const raw = content.slice(marker.length).trim();
      let decoded: unknown;
      try { decoded = JSON.parse(raw); }
      catch { decoded = JSON.parse(raw + '}'); }
      const envelope = z.object({ name:z.string(),arguments:z.record(z.unknown()) }).strict().parse(decoded);
      const argumentsText = JSON.stringify(envelope.arguments);
      if (argumentsText.length > 4000) throw invalidResponse();
      nativeCalls = [{type:'function',function:{name:envelope.name,arguments:argumentsText}}];
      content = undefined;
    }
    const toolCalls = nativeCalls.map(call => {
      let name = call.function.name;
      let args: Record<string, unknown>;
      if ((requestTypes as readonly string[]).includes(name)) {
        // Some provider responses flatten a request type into a function name.
        // Normalize only the same five request types, with the same strict params.
        args = { type: name, params: paramsSchema.parse(JSON.parse(call.function.arguments)) };
        name = 'create_request';
      } else {
        if (!Object.hasOwn(argumentSchemas, name)) throw invalidResponse();
        const schema = argumentSchemas[name as keyof typeof argumentSchemas];
        args = schema.parse(JSON.parse(call.function.arguments)) as Record<string, unknown>;
      }
      const params = args.params as Record<string, unknown> | undefined;
      if (params?.query_ref && !allowedRefs.includes(String(params.query_ref))) throw invalidResponse();
      // A model must not smuggle raw identifiers through otherwise legitimate string fields.
      for (const text of [params?.event_hint, params?.summary, args.summary]) {
        if (typeof text === 'string' && modelText(text) !== text) throw invalidResponse();
      }
      return { name, arguments: args };
    });
    if (!content && !toolCalls.length) throw invalidResponse();
    return { ...(content ? { message: modelText(content) } : {}), toolCalls };
  } catch { throw invalidResponse(); }
}

function agentTools(refs: string[]) {
  return [
    { type: 'function', function: { name: 'create_request', description: 'Создать заявку после сбора данных. Операцию и адресата определяет сервер. Контакты только как query_ref из разрешённого списка.', parameters: {
      type: 'object', additionalProperties: false, required: ['type', 'params'], properties: {
        type: { type: 'string', enum: requestTypes },
        params: { type: 'object', additionalProperties: false, properties: {
          ...(refs.length ? { query_ref: { type: 'string', enum: refs } } : {}),
          event_hint: { type: 'string', minLength: 1, maxLength: 200 },
          event_date: { type: 'string', format: 'date' },
          reason: { type: 'string', enum: reasons }, summary: { type: 'string', minLength: 1, maxLength: 500 },
        } },
      },
    } } },
    { type: 'function', function: { name: 'get_request_result', description: 'Получить результат существующей заявки этого дела. Не выдумывай идентификатор.', parameters: {
      type: 'object', additionalProperties: false, required: ['request_id'], properties: { request_id: { type: 'string', pattern: '^[\\w-]{1,100}$' } },
    } } },
    { type: 'function', function: { name: 'handoff', description: 'Передать дело сотруднику. Подтверждение клиенту отправляет сервер, не обещай срок.', parameters: {
      type: 'object', additionalProperties: false, required: ['reason'], properties: {
        reason: { type: 'string', enum: reasons }, summary: { type: 'string', minLength: 1, maxLength: 500 },
      },
    } } },
  ];
}

/** Bound the entire serialized request, including tools, before taking a reservation.
 * One token per UTF-8 byte plus 2048 framing tokens is a conservative input bound;
 * the output allocation is charged at its own rate. Never shorten the latest message.
 */
export function budgetedRequestBody(options: {
  model: string; system: string; history: ChatMessage[]; tools: unknown[];
  inputRate: number; outputRate: number;
}): string {
  const { model, system, tools, inputRate, outputRate } = options;
  if (![inputRate, outputRate].every(n => Number.isFinite(n) && n >= 0)) throw new Error('LLM invalid configuration');
  const history = boundedHistory(options.history);
  for (;;) {
    const body = JSON.stringify({ model, messages: [{ role: 'system', content: system }, ...history], tools,
      temperature: 0, max_tokens: maxOutputTokens });
    const inputTokenBound = Buffer.byteLength(body, 'utf8') + framingTokens;
    if ((inputTokenBound * inputRate + maxOutputTokens * outputRate) / 10000 <= reservation) return body;
    if (history.length <= 1) throw new Error('LLM prompt exceeds reservation');
    history.shift();
  }
}

function isConnectTimeout(error: unknown): boolean {
  return error instanceof TypeError && (error.cause as { code?: unknown } | undefined)?.code === 'UND_ERR_CONNECT_TIMEOUT';
}

interface Queryable { query(text: string, values?: any[]): Promise<{ rows: any[] }> }
interface Database extends Queryable { connect(): Promise<Queryable & { release(): void }> }

/** Injection seam for offline tests. Default instance uses the shared DB and native fetch. */
export function createAgentClient(dependencies: { database?: Database; fetch?: typeof fetch } = {}) {
  const database = dependencies.database ?? db;
  const transport = dependencies.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const status = { state: 'not_checked', httpStatus: 0 };

  async function agentTurn(caseId: string, context: AgentContext, messages?: ChatMessage[]): Promise<AgentTurnResult> {
    // Load and bound local data before reserving; local failures cannot incur a provider charge.
    const history = boundedHistory(messages ?? (await database.query(
      'SELECT role,content FROM (SELECT id,role,content,created_at FROM messages WHERE case_id=$1 ORDER BY created_at DESC,id DESC LIMIT 8) h ORDER BY created_at,id', [caseId])).rows);
    const refs = contactRefs(history, context.previous);
    const system = `${await buildAgentPrompt(context, refs)}

ПРОТОКОЛ ВЫЗОВА ИНСТРУМЕНТОВ
Реальные имена функций: create_request, get_request_result, handoff.
find_order — это значение поля type, а не имя функции; так же остальные типы заявок.
Пример структуры вызова: {"name":"create_request","arguments":{"type":"find_order","params":{"query_ref":"[contact_1]","event_hint":"..."}}}.
Ссылка в примере условная: query_ref можно брать только из списка contact_refs этого дела.
Не вызывай find_order или другие типы заявок как функции. Для заявки вызывай create_request с type и params.`;
    const model = process.env.LLM_MODEL_AGENT1 ?? 'GigaChat/GigaChat-3-Pro';
    const inputRate = Number(process.env.LLM_INPUT_RUB_PER_MILLION ?? 73.03);
    const outputRate = Number(process.env.LLM_OUTPUT_RUB_PER_MILLION ?? 176.39);
    const configuredDayBudget = Number(process.env.LLM_DAY_BUDGET_KOP ?? 30000);
    if (![inputRate, outputRate, configuredDayBudget].every(n => Number.isFinite(n) && n >= 0)) {
      status.state = 'invalid_configuration';
      throw new Error('LLM invalid configuration');
    }
    let body: string;
    try { body = budgetedRequestBody({ model, system, history, tools: agentTools(refs), inputRate, outputRate }); }
    catch (e) { status.state = 'prompt_too_large'; throw e; }
    const connection = await database.connect();
    let callId: string;
    try {
      await connection.query('BEGIN');
      await connection.query('SELECT pg_advisory_xact_lock(735119)');
      const r = await connection.query(`SELECT count(*) FILTER (WHERE case_id=$1)::int AS calls,
        coalesce(sum(cost_kop) FILTER (WHERE case_id=$1),0)::float AS case_cost,
        coalesce(sum(cost_kop) FILTER (WHERE created_at >= date_trunc('day',now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow'),0)::float AS day_cost,
        coalesce(sum(cost_kop),0)::float AS total_cost FROM llm_calls`, [caseId]);
      const b = r.rows[0];
      if (!b || ![b.calls, b.case_cost, b.day_cost, b.total_cost].every(n => Number.isFinite(Number(n)))) throw new Error('LLM budget unavailable');
      if (Number(b.calls) >= 30 || Number(b.case_cost) + reservation > 1500
        || Number(b.day_cost) + reservation > Math.min(configuredDayBudget, 30000)
        || Number(b.total_cost) + reservation > 230000) {
        status.state = 'budget_exhausted';
        throw new Error('Model budget exhausted');
      }
      const inserted = await connection.query("INSERT INTO llm_calls(case_id,model,cost_kop,status) VALUES($1,$2,$3,'reserved') RETURNING id", [caseId, model, reservation]);
      callId = inserted.rows[0].id;
      await connection.query('COMMIT');
    } catch (e) { await connection.query('ROLLBACK'); throw e; }
    finally { connection.release(); }

    status.httpStatus = 0;
    status.state = 'pending';
    try {
      const request: RequestInit = {
        method: 'POST', headers: { Authorization: `Bearer ${process.env.LLM_API_KEY}`, 'Content-Type': 'application/json' },
        body,
        signal: AbortSignal.timeout(45000),
      };
      let response!: Response;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          response = await transport(`${process.env.LLM_API_BASE?.replace(/\/$/, '')}/chat/completions`, request);
          break;
        } catch (e) {
          // Only this native fetch cause proves that no connection was established.
          // Every other transport failure may have happened after the POST was sent.
          if (!isConnectTimeout(e)) throw e;
          if (attempt === 1) {
            status.state = 'connection_failed';
            await database.query("UPDATE llm_calls SET status='connection_failed',cost_kop=0 WHERE id=$1 AND status='reserved'", [callId]);
            throw new Error('LLM connection failed');
          }
          if (request.signal?.aborted) throw e;
        }
      }
      status.httpStatus = response.status;
      if (!response.ok) {
        status.state = response.status === 402 ? 'billing_blocked' : 'unavailable';
        // These explicit provider rejections are known not to have run inference.
        if ([400, 401, 402, 403, 404, 429].includes(response.status)) {
          await database.query("UPDATE llm_calls SET status='rejected',cost_kop=0 WHERE id=$1", [callId]);
        }
        throw new Error(`LLM HTTP ${response.status}`);
      }
      let data: unknown;
      try { data = await response.json(); } catch { status.state = 'invalid_response'; throw invalidResponse(); }
      const usage = usageSchema.safeParse((data as any)?.usage);
      if (!usage.success) { status.state = 'invalid_response'; throw invalidResponse(); }
      const cost = (usage.data.prompt_tokens * inputRate + usage.data.completion_tokens * outputRate) / 10000;
      // Account for billed usage even if the answer or tool arguments are invalid.
      await database.query("UPDATE llm_calls SET input_tokens=$2,output_tokens=$3,cost_kop=$4,status='completed' WHERE id=$1", [callId, usage.data.prompt_tokens, usage.data.completion_tokens, cost]);
      let result: AgentTurnResult;
      try { result = parseAgentResponse(data, refs); }
      catch {
        status.state = 'invalid_response';
        await database.query("UPDATE llm_calls SET status='invalid_response' WHERE id=$1", [callId]);
        throw invalidResponse();
      }
      status.state = 'ok';
      return result;
    } catch (e) {
      if (status.state === 'pending') status.state = 'unavailable';
      // Timeouts, transport errors and missing usage retain the crash-safe reservation.
      await database.query("UPDATE llm_calls SET status='failed_reserved' WHERE id=$1 AND status='reserved'", [callId]);
      throw e;
    }
  }
  return { agentTurn, llmStatus: status };
}

const client = createAgentClient();
export const llmStatus = client.llmStatus;
export const agentTurn = client.agentTurn;