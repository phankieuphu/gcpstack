-- 009_data_transfers: upload, import (COPY) and export (UNLOAD) metadata
CREATE TABLE data_transfers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL,
  account_id       uuid NOT NULL,
  region           text NOT NULL,
  actor_id         uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  job_id           uuid REFERENCES provisioning_jobs (id) ON DELETE SET NULL,
  direction        text NOT NULL CHECK (direction IN ('UPLOAD', 'IMPORT', 'EXPORT')),
  format           text CHECK (format IS NULL OR format IN ('CSV', 'JSON', 'PARQUET')),
  source_ref       text NOT NULL,
  target_ref       text NOT NULL,
  status           text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'FAILED', 'EXPIRED')),
  size_bytes       bigint CHECK (size_bytes IS NULL OR size_bytes >= 0),
  row_count        bigint CHECK (row_count IS NULL OR row_count >= 0),
  statement_id     text,
  details          jsonb NOT NULL DEFAULT '{}'::jsonb,
  expires_at       timestamptz,
  completed_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT data_transfers_account_fkey FOREIGN KEY (organization_id, account_id)
    REFERENCES aws_accounts (organization_id, id) ON DELETE CASCADE
);
CREATE INDEX data_transfers_job_id_idx ON data_transfers (job_id);
CREATE INDEX data_transfers_actor_scope_idx ON data_transfers (actor_id, account_id, region, created_at DESC);
CREATE TRIGGER data_transfers_set_updated_at BEFORE UPDATE ON data_transfers FOR EACH ROW EXECUTE FUNCTION rc_set_updated_at();
