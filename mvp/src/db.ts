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
  `);
}
export async function audit(caseId: string | null, action: string, detail: object = {}) {
  await db.query('INSERT INTO audit_log(case_id,action,detail) VALUES($1,$2,$3)', [caseId, action, detail]);
}