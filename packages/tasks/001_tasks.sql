CREATE TABLE iris_tasks (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  owner_id text NOT NULL CHECK (owner_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE iris_runs (
  id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'),
  task_id text NOT NULL REFERENCES iris_tasks (id),
  base_sha text NOT NULL CHECK (base_sha ~ '^[a-f0-9]{40}$'),
  state text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'running', 'retryable', 'succeeded', 'failed', 'cancelled')),
  attempt smallint CHECK (attempt BETWEEN 0 AND 2),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (state = 'cancelled' OR (state = 'queued') = (attempt IS NULL)),
  CHECK (state <> 'retryable' OR attempt < 2)
);

CREATE INDEX iris_runs_task ON iris_runs (task_id);

CREATE TABLE iris_attempts (
  run_id text NOT NULL REFERENCES iris_runs (id),
  attempt smallint NOT NULL CHECK (attempt BETWEEN 0 AND 2),
  sha text NOT NULL CHECK (sha ~ '^[a-f0-9]{40}$'),
  claimed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  outcome text CHECK (outcome IN ('succeeded', 'failed', 'cancelled')),
  finished_at timestamptz,
  PRIMARY KEY (run_id, attempt),
  UNIQUE (run_id, sha),
  CHECK ((outcome IS NULL) = (finished_at IS NULL))
);

CREATE UNIQUE INDEX iris_attempts_active ON iris_attempts (run_id) WHERE outcome IS NULL;
ALTER TABLE iris_runs ADD FOREIGN KEY (id, attempt) REFERENCES iris_attempts (run_id, attempt);
