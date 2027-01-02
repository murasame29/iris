-- Only completed, independently checked revisions have a visible goal in history.
CREATE TABLE iris_review_goals (
  run_id text PRIMARY KEY REFERENCES iris_sandbox_runs (run_id),
  summary text NOT NULL CHECK (octet_length(summary) BETWEEN 1 AND 768),
  criteria text[] NOT NULL CHECK (array_ndims(criteria) = 1 AND cardinality(criteria) BETWEEN 1 AND 5
    AND array_position(criteria, NULL) IS NULL AND octet_length(array_to_string(criteria, '')) <= 3840),
  turns smallint NOT NULL CHECK (turns BETWEEN 3 AND 10),
  checked_translation boolean NOT NULL
);
