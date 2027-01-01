-- Existing Runs remain unassigned. No implicit selection or default instruction.
ALTER TABLE iris_runs
  ADD COLUMN harness text,
  ADD COLUMN instruction text,
  ADD CONSTRAINT iris_runs_request CHECK (
    (harness IS NULL AND instruction IS NULL)
    OR (harness IS NOT NULL AND harness IN ('codex-acp', 'kiro-cli', 'kiro-crew')
        AND instruction IS NOT NULL AND octet_length(instruction) BETWEEN 1 AND 8192
        AND instruction ~ '[^[:space:]]')
  );
