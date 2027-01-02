-- A new edit is a user request, not evidence that a test failed.
ALTER TABLE iris_attempts DROP CONSTRAINT iris_attempts_outcome_check;
ALTER TABLE iris_attempts ADD CONSTRAINT iris_attempts_outcome_check
  CHECK (outcome IN ('succeeded', 'failed', 'cancelled') OR (outcome = 'proposed' AND attempt = 0));

ALTER TABLE iris_runs DROP CONSTRAINT iris_runs_request;
ALTER TABLE iris_runs ADD CONSTRAINT iris_runs_request CHECK (
  (harness IS NULL AND instruction IS NULL)
  OR (harness IS NOT NULL AND harness IN ('codex-acp', 'kiro-cli', 'kiro-crew', 'ollama')
      AND instruction IS NOT NULL AND octet_length(instruction) BETWEEN 1 AND 8192
      AND instruction ~ '[^[:space:]]')
);
