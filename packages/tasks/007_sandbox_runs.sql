-- Verified flowers revisions only. Both the input and final evidence must already be durable.
ALTER TABLE iris_reviews ADD UNIQUE (run_id, sha, ci_run_id, workflow_sha, tests);
CREATE TABLE iris_sandbox_runs (
  run_id text PRIMARY KEY REFERENCES iris_live_inputs (run_id),
  input_sha text NOT NULL CHECK (input_sha ~ '^[a-f0-9]{40}$' AND input_sha <> repeat('0',40)),
  sha text NOT NULL CHECK (sha <> input_sha),
  baseline_uid uuid NOT NULL UNIQUE,
  editor_uid uuid NOT NULL UNIQUE,
  ci_run_id text NOT NULL UNIQUE CHECK (ci_run_id::uuid::text = ci_run_id),
  workflow_sha text NOT NULL,
  tests bigint NOT NULL CHECK (tests IN (2,4)),
  before_passed smallint NOT NULL CHECK (before_passed BETWEEN 0 AND tests),
  CHECK (baseline_uid <> editor_uid AND baseline_uid <> ci_run_id::uuid AND editor_uid <> ci_run_id::uuid),
  FOREIGN KEY (run_id, sha, ci_run_id, workflow_sha, tests)
    REFERENCES iris_reviews (run_id, sha, ci_run_id, workflow_sha, tests)
);
