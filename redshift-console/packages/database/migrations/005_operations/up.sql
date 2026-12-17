-- 005_operations: durable jobs, workflow checkpoints, idempotency records, transactional outbox
CREATE TABLE provisioning_jobs (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id      uuid NOT NULL,
  account_id           uuid NOT NULL,
  region               text NOT NULL,
  actor_id             uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  type                 text NOT NULL CHECK (type IN (
                         'PROVISION_REDSHIFT', 'DELETE_WORKGROUP', 'DELETE_NAMESPACE', 'IMPORT_S3', 'EXPORT_S3',
                         'RESTORE_SNAPSHOT', 'DATABASE_ADMIN', 'CREATE_RDS_INTEGRATION', 'DELETE_RDS_INTEGRATION')),
  status               text NOT NULL DEFAULT 'PENDING' CHECK (status IN (
                         'PENDING', 'VALIDATING', 'RUNNING', 'WAITING_FOR_AWS', 'RETRY_WAIT',
                         'SUCCEEDED', 'FAILED', 'PARTIALLY_FAILED', 'CANCELLED')),
  resource_name        text,
  current_step         text,
  input                jsonb NOT NULL DEFAULT '{}'::jsonb,
  result               jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_code           text,
  error_message        text,
  attempts             integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts         integer NOT NULL DEFAULT 8 CHECK (max_attempts > 0),
  next_attempt_at      timestamptz NOT NULL DEFAULT now(),
  locked_by            text,
  locked_until         timestamptz,
  deadline_at          timestamptz NOT NULL,
  cancel_requested_at  timestamptz,
  version              integer NOT NULL DEFAULT 1 CHECK (version > 0),
  started_at           timestamptz,
  completed_at         timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT provisioning_jobs_account_fkey FOREIGN KEY (organization_id, account_id)
    REFERENCES aws_accounts (organization_id, id) ON DELETE RESTRICT,
  CONSTRAINT provisioning_jobs_terminal_completed_check CHECK (
    (status IN ('SUCCEEDED', 'FAILED', 'PARTIALLY_FAILED', 'CANCELLED')) = (completed_at IS NOT NULL)),
  CONSTRAINT provisioning_jobs_deadline_check CHECK (deadline_at > created_at)
);
CREATE INDEX provisioning_jobs_account_region_created_idx ON provisioning_jobs (account_id, region, created_at DESC, id DESC);
CREATE INDEX provisioning_jobs_active_schedule_idx ON provisioning_jobs (next_attempt_at)
  WHERE status IN ('PENDING', 'VALIDATING', 'RUNNING', 'WAITING_FOR_AWS', 'RETRY_WAIT');

CREATE TABLE job_steps (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id          uuid NOT NULL REFERENCES provisioning_jobs (id) ON DELETE CASCADE,
  step_key        text NOT NULL,
  ordinal         integer NOT NULL CHECK (ordinal >= 0),
  status          text NOT NULL DEFAULT 'PENDING' CHECK (status IN (
                    'PENDING', 'RUNNING', 'WAITING_FOR_AWS', 'RETRY_WAIT', 'SUCCEEDED', 'FAILED', 'SKIPPED', 'CANCELLED')),
  attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  aws_request_id  text,
  output          jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_code      text,
  error_message   text,
  started_at      timestamptz,
  completed_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT job_steps_job_step_key_key UNIQUE (job_id, step_key)
);

-- "Restrict deletion of records referenced by active jobs"
CREATE OR REPLACE FUNCTION rc_prevent_active_job_delete() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('PENDING', 'VALIDATING', 'RUNNING', 'WAITING_FOR_AWS', 'RETRY_WAIT') THEN
    RAISE EXCEPTION 'cannot delete active job %', OLD.id USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN OLD;
END;
$$;
CREATE TRIGGER provisioning_jobs_prevent_active_delete BEFORE DELETE ON provisioning_jobs
  FOR EACH ROW EXECUTE FUNCTION rc_prevent_active_job_delete();

CREATE TABLE idempotency_keys (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope_hash       text NOT NULL,
  key              text NOT NULL CHECK (length(key) BETWEEN 8 AND 255),
  request_hash     text NOT NULL,
  response_ref     text,
  response_status  integer,
  response_body    jsonb,
  expires_at       timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT idempotency_keys_scope_key_key UNIQUE (scope_hash, key)
);

CREATE TABLE outbox_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type    text NOT NULL,
  aggregate_id  uuid NOT NULL,
  payload       jsonb NOT NULL,
  attempts      integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error    text,
  available_at  timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX outbox_events_unpublished_idx ON outbox_events (available_at) WHERE published_at IS NULL;

CREATE TRIGGER provisioning_jobs_set_updated_at BEFORE UPDATE ON provisioning_jobs FOR EACH ROW EXECUTE FUNCTION rc_set_updated_at();
CREATE TRIGGER job_steps_set_updated_at BEFORE UPDATE ON job_steps FOR EACH ROW EXECUTE FUNCTION rc_set_updated_at();
CREATE TRIGGER idempotency_keys_set_updated_at BEFORE UPDATE ON idempotency_keys FOR EACH ROW EXECUTE FUNCTION rc_set_updated_at();
