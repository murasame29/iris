-- A pending row survives a crash. Never infer that an unconfirmed write did not happen.
CREATE TABLE iris_publications (
  run_id text PRIMARY KEY REFERENCES iris_reviews (run_id) REFERENCES iris_live_inputs (run_id),
  approval_id text NOT NULL REFERENCES iris_draft_approvals (id) CHECK (approval_id = 'publish-' || run_id),
  head text NOT NULL CHECK (head ~ '^iris/[a-f0-9]{64}$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'denied', 'cancelled', 'branch_exists', 'branch_unknown', 'branch_only', 'draft_unknown', 'created'
  )),
  pull_number bigint CHECK (pull_number BETWEEN 1 AND 9007199254740991),
  reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  CHECK ((status = 'created') = (pull_number IS NOT NULL)),
  CHECK ((status = 'pending') = (finished_at IS NULL))
);
