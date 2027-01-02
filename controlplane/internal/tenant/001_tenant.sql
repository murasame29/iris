CREATE TABLE IF NOT EXISTS iris_tenants (
  id text PRIMARY KEY CHECK (id ~ '^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$'),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS iris_users (
  github_id bigint PRIMARY KEY CHECK (github_id > 0),
  login text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS iris_memberships (
  tenant_id text NOT NULL REFERENCES iris_tenants (id) ON DELETE CASCADE,
  github_id bigint NOT NULL REFERENCES iris_users (github_id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner', 'member')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, github_id)
);

CREATE INDEX IF NOT EXISTS iris_memberships_user ON iris_memberships (github_id);

CREATE TABLE IF NOT EXISTS iris_tenant_repositories (
  tenant_id text NOT NULL REFERENCES iris_tenants (id) ON DELETE CASCADE,
  repository text NOT NULL CHECK (repository = lower(repository) AND repository ~ '^[a-z0-9._-]{1,100}/[a-z0-9._-]{1,100}$'),
  added_by bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, repository)
);

-- 失効の監査。テナントや所属の削除で消えないよう、外部キーを持たない。
CREATE TABLE IF NOT EXISTS iris_audit (
  id bigserial PRIMARY KEY,
  actor bigint NOT NULL,
  action text NOT NULL,
  tenant_id text,
  target text NOT NULL,
  cascaded_from text,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
