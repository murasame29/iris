-- Reference the exact successful Run and Attempt, including the Task's owner.
-- These keys also prevent a recorded approval from being redirected to another revision.
ALTER TABLE iris_tasks ADD UNIQUE (id, owner_id);
ALTER TABLE iris_runs ADD UNIQUE (id, task_id, base_sha, attempt, state);
ALTER TABLE iris_attempts ADD UNIQUE (run_id, attempt, sha, outcome);

CREATE TABLE iris_draft_approvals (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  owner_id text NOT NULL,
  task_id text NOT NULL,
  run_id text NOT NULL,
  attempt smallint NOT NULL CHECK (attempt IN (1, 2)),
  base_sha text NOT NULL CHECK (base_sha <> repeat('0', 40)),
  sha text NOT NULL CHECK (sha <> base_sha AND sha <> repeat('0', 40)),
  success text NOT NULL DEFAULT 'succeeded' CHECK (success = 'succeeded'),
  FOREIGN KEY (task_id, owner_id) REFERENCES iris_tasks (id, owner_id),
  FOREIGN KEY (run_id, task_id, base_sha, attempt, success)
    REFERENCES iris_runs (id, task_id, base_sha, attempt, state),
  FOREIGN KEY (run_id, attempt, sha, success)
    REFERENCES iris_attempts (run_id, attempt, sha, outcome),

  repo_id bigint NOT NULL CHECK (repo_id BETWEEN 1 AND 9007199254740991),
  repo text NOT NULL CHECK (repo ~ '^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$'),
  branch text NOT NULL CHECK (branch <> ''),
  ci_run_id text NOT NULL CHECK (ci_run_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  ci_job_id text NOT NULL CHECK (ci_job_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  workflow_sha text NOT NULL CHECK (workflow_sha ~ '^[a-f0-9]{40}$' AND workflow_sha <> repeat('0', 40)),
  tests bigint NOT NULL CHECK (tests BETWEEN 1 AND 9007199254740991),
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'checking', 'consumed', 'cancelled', 'denied')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
