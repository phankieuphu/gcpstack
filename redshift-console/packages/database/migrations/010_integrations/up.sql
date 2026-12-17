-- 010_integrations: RDS federated-query integration references (secrets are referenced, never stored)
CREATE TABLE rds_integrations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  account_id        uuid NOT NULL,
  region            text NOT NULL,
  name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 128),
  type              text NOT NULL DEFAULT 'FEDERATED_QUERY' CHECK (type IN ('FEDERATED_QUERY')),
  source_arn        text NOT NULL CHECK (source_arn LIKE 'arn:aws%:rds:%'),
  source_engine     text NOT NULL,
  target_namespace  text NOT NULL,
  workgroup_name    text NOT NULL,
  database_name     text NOT NULL,
  external_schema   text NOT NULL,
  source_database   text NOT NULL,
  secret_arn        text NOT NULL CHECK (secret_arn LIKE 'arn:aws%:secretsmanager:%'),
  iam_role_arn      text NOT NULL,
  status            text NOT NULL DEFAULT 'CREATING' CHECK (status IN ('CREATING', 'AVAILABLE', 'DELETING', 'DELETED', 'FAILED')),
  job_id            uuid REFERENCES provisioning_jobs (id) ON DELETE SET NULL,
  created_by        uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  version           integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rds_integrations_account_fkey FOREIGN KEY (organization_id, account_id)
    REFERENCES aws_accounts (organization_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX rds_integrations_schema_key ON rds_integrations (account_id, region, workgroup_name, database_name, external_schema)
  WHERE status <> 'DELETED';
CREATE INDEX rds_integrations_scope_idx ON rds_integrations (account_id, region, created_at DESC);
CREATE TRIGGER rds_integrations_set_updated_at BEFORE UPDATE ON rds_integrations FOR EACH ROW EXECUTE FUNCTION rc_set_updated_at();
