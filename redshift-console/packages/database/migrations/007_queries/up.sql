-- 007_queries: saved queries and query execution history (SQL text is stored encrypted only)
CREATE TABLE saved_queries (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL,
  owner_id         uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  account_id       uuid NOT NULL,
  region           text NOT NULL,
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description      text CHECK (description IS NULL OR length(description) <= 1000),
  workgroup_name   text,
  database_name    text,
  sql_ciphertext   text NOT NULL,
  version          integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT saved_queries_account_fkey FOREIGN KEY (organization_id, account_id)
    REFERENCES aws_accounts (organization_id, id) ON DELETE CASCADE,
  CONSTRAINT saved_queries_owner_name_key UNIQUE (owner_id, account_id, region, name)
);
CREATE INDEX saved_queries_owner_account_region_idx ON saved_queries (owner_id, account_id, region);

CREATE TABLE query_history (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id       uuid NOT NULL,
  owner_id              uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  account_id            uuid NOT NULL,
  region                text NOT NULL,
  workgroup_name        text NOT NULL,
  database_name         text NOT NULL,
  identity_mode         text NOT NULL CHECK (identity_mode IN ('IAM_MANAGEMENT', 'IAM_RESTRICTED', 'SECRETS_MANAGER')),
  statement_id          text,
  status                text NOT NULL CHECK (status IN ('SUBMITTED', 'PICKED', 'STARTED', 'FINISHED', 'FAILED', 'ABORTED')),
  sql_ciphertext        text,
  sql_sha256            text NOT NULL,
  has_result_set        boolean,
  duration_ms           bigint CHECK (duration_ms IS NULL OR duration_ms >= 0),
  row_count             bigint CHECK (row_count IS NULL OR row_count >= 0),
  error_message         text,
  submitted_at          timestamptz NOT NULL DEFAULT now(),
  completed_at          timestamptz,
  retention_expires_at  timestamptz NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT query_history_account_fkey FOREIGN KEY (organization_id, account_id)
    REFERENCES aws_accounts (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX query_history_owner_scope_created_idx ON query_history (owner_id, account_id, region, created_at DESC, id DESC);
CREATE UNIQUE INDEX query_history_statement_id_key ON query_history (statement_id) WHERE statement_id IS NOT NULL;

CREATE TRIGGER saved_queries_set_updated_at BEFORE UPDATE ON saved_queries FOR EACH ROW EXECUTE FUNCTION rc_set_updated_at();
CREATE TRIGGER query_history_set_updated_at BEFORE UPDATE ON query_history FOR EACH ROW EXECUTE FUNCTION rc_set_updated_at();
