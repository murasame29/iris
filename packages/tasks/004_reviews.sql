-- Store only manager-verified, fully passing evidence. The Run and Attempt must
-- both be successful and agree on the same owner, task, base and revision.
CREATE TABLE iris_reviews (
  owner_id text NOT NULL,
  task_id text NOT NULL,
  run_id text PRIMARY KEY,
  attempt smallint NOT NULL CHECK (attempt IN (1, 2)),
  base_sha text NOT NULL CHECK (base_sha <> repeat('0', 40)),
  sha text NOT NULL CHECK (sha <> base_sha AND sha <> repeat('0', 40)),
  success text NOT NULL DEFAULT 'succeeded' CHECK (success = 'succeeded'),
  FOREIGN KEY (task_id, owner_id) REFERENCES iris_tasks (id, owner_id),
  FOREIGN KEY (run_id, task_id, base_sha, attempt, success)
    REFERENCES iris_runs (id, task_id, base_sha, attempt, state),
  FOREIGN KEY (run_id, attempt, sha, success)
    REFERENCES iris_attempts (run_id, attempt, sha, outcome),
  patch text NOT NULL CHECK (octet_length(patch) BETWEEN 1 AND 262144 AND starts_with(patch, 'diff --git ')),
  ci_run_id text NOT NULL CHECK (ci_run_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  ci_job_id text NOT NULL CHECK (ci_job_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  workflow_sha text NOT NULL CHECK (workflow_sha ~ '^[a-f0-9]{40}$' AND workflow_sha <> repeat('0', 40)),
  tests bigint NOT NULL CHECK (tests BETWEEN 1 AND 9007199254740991),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
