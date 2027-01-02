-- A follow-up must start from a verified revision of this exact task and source file.
ALTER TABLE iris_runs ADD UNIQUE (id, task_id, base_sha);
ALTER TABLE iris_reviews ADD UNIQUE (run_id, task_id, base_sha, sha);

CREATE TABLE iris_live_inputs (
  run_id text PRIMARY KEY,
  task_id text NOT NULL,
  base_sha text NOT NULL,
  repo_id bigint NOT NULL CHECK (repo_id BETWEEN 1 AND 9007199254740991),
  repo text NOT NULL CHECK (repo ~ '^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$'),
  branch text NOT NULL CHECK (branch <> ''),
  path text NOT NULL CHECK (octet_length(path) BETWEEN 1 AND 240),
  parent_run_id text,
  parent_sha text,
  CHECK ((parent_run_id IS NULL) = (parent_sha IS NULL)),
  CHECK (parent_run_id <> run_id),
  UNIQUE (run_id, task_id, base_sha, repo_id, repo, branch, path),
  FOREIGN KEY (run_id, task_id, base_sha) REFERENCES iris_runs (id, task_id, base_sha),
  FOREIGN KEY (parent_run_id, task_id, base_sha, parent_sha) REFERENCES iris_reviews (run_id, task_id, base_sha, sha),
  FOREIGN KEY (parent_run_id, task_id, base_sha, repo_id, repo, branch, path)
    REFERENCES iris_live_inputs (run_id, task_id, base_sha, repo_id, repo, branch, path)
);
