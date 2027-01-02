CREATE TABLE IF NOT EXISTS iris_approvals (
  id text PRIMARY KEY,
  owner_id text NOT NULL,
  task_id text NOT NULL,
  run_id text NOT NULL,
  attempt smallint NOT NULL CHECK (attempt IN (1, 2)),
  repository_id bigint NOT NULL CHECK (repository_id > 0),
  repository text NOT NULL,
  branch text NOT NULL,
  base_sha text NOT NULL CHECK (base_sha ~ '^[0-9a-f]{40}$'),
  head_sha text NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$' AND head_sha <> base_sha),
  ci_run_id bigint NOT NULL CHECK (ci_run_id > 0),
  ci_job_id bigint NOT NULL CHECK (ci_job_id > 0),
  workflow_sha text NOT NULL CHECK (workflow_sha ~ '^[0-9a-f]{40}$'),
  tests integer NOT NULL CHECK (tests > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  revoked_at timestamptz,
  CHECK (consumed_at IS NULL OR revoked_at IS NULL)
);

ALTER TABLE iris_approvals ADD COLUMN IF NOT EXISTS reserved_at timestamptz;
