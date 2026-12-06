import pg from 'pg';
export const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
export async function migrate() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS cases (
      id uuid PRIMARY KEY, mode text NOT NULL DEFAULT 'bot', version integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS messages (
      id uuid PRIMARY KEY, case_id uuid NOT NULL REFERENCES cases(id), role text NOT NULL,
      content text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), client_id uuid,
      UNIQUE(case_id, client_id)
    );
    CREATE TABLE IF NOT EXISTS requests (
      id uuid PRIMARY KEY, case_id uuid NOT NULL REFERENCES cases(id), type text NOT NULL,
      status text NOT NULL, result jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id bigserial PRIMARY KEY, case_id uuid REFERENCES cases(id), action text NOT NULL,
      detail jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS llm_calls (
      id bigserial PRIMARY KEY, case_id uuid REFERENCES cases(id), model text NOT NULL,
      input_tokens integer NOT NULL DEFAULT 0, output_tokens integer NOT NULL DEFAULT 0,
      cost_kop numeric NOT NULL DEFAULT 0, status text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS config_versions (
      id bigserial PRIMARY KEY, value jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
    );
    INSERT INTO config_versions(value) SELECT '{"stage":0,"mode":"test","max_calls_per_case":30,"max_cost_per_case_kop":1500,"day_budget_kop":30000}'::jsonb
      WHERE NOT EXISTS (SELECT 1 FROM config_versions);
    CREATE INDEX IF NOT EXISTS messages_case ON messages(case_id, created_at);
    CREATE INDEX IF NOT EXISTS llm_day ON llm_calls(created_at);
    ALTER TABLE cases ADD COLUMN IF NOT EXISTS context jsonb NOT NULL DEFAULT '{}';
    ALTER TABLE requests ADD COLUMN IF NOT EXISTS dedup_key text;
    CREATE UNIQUE INDEX IF NOT EXISTS requests_dedup ON requests(case_id,dedup_key);
    CREATE TABLE IF NOT EXISTS booking_index (
      booking_id text PRIMARY KEY, event_id text NOT NULL, event jsonb NOT NULL,
      search_keys text[] NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS booking_search_keys ON booking_index USING gin(search_keys);
    CREATE TABLE IF NOT EXISTS case_orders (
      case_id uuid NOT NULL REFERENCES cases(id), order_ref uuid NOT NULL UNIQUE,
      booking_id text NOT NULL, event_id text NOT NULL, facts jsonb NOT NULL DEFAULT '{}',
      checked_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(case_id,booking_id)
    );
    CREATE TABLE IF NOT EXISTS operations (
      id uuid PRIMARY KEY, case_id uuid NOT NULL REFERENCES cases(id), request_id uuid REFERENCES requests(id),
      kind text NOT NULL, booking_id text NOT NULL, idempotency_key text NOT NULL UNIQUE,
      status text NOT NULL, result jsonb NOT NULL DEFAULT '{}',
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS operations_booking ON operations(booking_id,kind,created_at);
    INSERT INTO config_versions(value) SELECT '{"stage":1,"resend_limit_per_booking_day":3,"max_search_contacts_per_case":3,"identity_email_otp":false}'::jsonb
      WHERE NOT EXISTS (SELECT 1 FROM config_versions WHERE value->>'stage'='1');
    ALTER TABLE cases ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'website';
    ALTER TABLE cases ADD COLUMN IF NOT EXISTS external_conversation_id bigint;
    ALTER TABLE cases ADD COLUMN IF NOT EXISTS external_account_id bigint;
    ALTER TABLE cases ADD COLUMN IF NOT EXISTS external_inbox_id bigint;
    CREATE UNIQUE INDEX IF NOT EXISTS cases_chatwoot_conversation ON cases(external_account_id,external_conversation_id);
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS external_id text;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachments jsonb NOT NULL DEFAULT '[]';
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS processed_at timestamptz;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS reply_to uuid REFERENCES messages(id);
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS delivery_status text NOT NULL DEFAULT 'delivered';
    CREATE UNIQUE INDEX IF NOT EXISTS messages_external_id ON messages(external_id);
    CREATE UNIQUE INDEX IF NOT EXISTS messages_reply_to ON messages(reply_to);
    CREATE TABLE IF NOT EXISTS webhook_jobs (
      id uuid PRIMARY KEY,delivery_id text NOT NULL UNIQUE,payload jsonb NOT NULL,
      status text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0,
      available_at timestamptz NOT NULL DEFAULT now(),last_error text,
      created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now()
    );
  `);
}
export async function audit(caseId: string | null, action: string, detail: object = {}) {
  await db.query('INSERT INTO audit_log(case_id,action,detail) VALUES($1,$2,$3)', [caseId, action, detail]);
}