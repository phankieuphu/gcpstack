-- 004_resources: AWS resource references and observation metadata (AWS remains authoritative)
CREATE TABLE resource_references (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id    uuid NOT NULL,
  account_id         uuid NOT NULL,
  region             text NOT NULL,
  resource_type      text NOT NULL CHECK (resource_type IN (
                       'NAMESPACE', 'WORKGROUP', 'USAGE_LIMIT', 'SNAPSHOT', 'S3_BUCKET', 'S3_OBJECT',
                       'IAM_ROLE', 'IAM_POLICY', 'VPC', 'SUBNET', 'SECURITY_GROUP', 'SECRET',
                       'KMS_KEY', 'RDS_DATABASE')),
  resource_name      text NOT NULL,
  arn                text NOT NULL,
  aws_status         text,
  attributes         jsonb NOT NULL DEFAULT '{}'::jsonb,
  managed            boolean NOT NULL DEFAULT false,
  created_by_job_id  uuid,
  observed_at        timestamptz NOT NULL DEFAULT now(),
  deleted_at         timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT resource_references_account_fkey FOREIGN KEY (organization_id, account_id)
    REFERENCES aws_accounts (organization_id, id) ON DELETE CASCADE,
  CONSTRAINT resource_references_identity_key UNIQUE (account_id, region, resource_type, arn)
);

CREATE TRIGGER resource_references_set_updated_at BEFORE UPDATE ON resource_references FOR EACH ROW EXECUTE FUNCTION rc_set_updated_at();
