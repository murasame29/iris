CREATE TABLE IF NOT EXISTS iris_audit (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor text NOT NULL,
  operation text NOT NULL,
  repository text NOT NULL DEFAULT '',
  task_id text NOT NULL DEFAULT '',
  run_id text NOT NULL DEFAULT '',
  allowed boolean NOT NULL,
  reason text NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS iris_audit_at ON iris_audit (at);
