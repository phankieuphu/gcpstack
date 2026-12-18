-- 006_audit: append-only audit records and destructive-action confirmations
CREATE TABLE audit_logs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL REFERENCES organizations (id) ON DELETE RESTRICT,
  -- Actor references are preserved after deactivation: users are disabled, never deleted.
  actor_id         uuid REFERENCES users (id) ON DELETE RESTRICT,
  actor_email      text,
  action           text NOT NULL CHECK (length(action) BETWEEN 1 AND 128),
  resource_ref     text NOT NULL,
  account_id       uuid,
  region           text,
  outcome          text NOT NULL CHECK (outcome IN ('SUCCESS', 'DENIED', 'FAILURE')),
  request_id       text,
  operation_id     uuid,
  ip_address       text,
  user_agent       text,
  details          jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_organization_created_idx ON audit_logs (organization_id, created_at DESC, id DESC);
CREATE INDEX audit_logs_resource_created_idx ON audit_logs (resource_ref, created_at DESC);

-- Append-only enforcement. Updates are never allowed. Deletes/truncates are only allowed for the
-- retention purge, which must explicitly set rc.audit_purge = 'on' in its transaction. Production
-- deployments should additionally REVOKE UPDATE, DELETE, TRUNCATE on audit_logs from the
-- application role (see docs/runbooks/database.md).
CREATE OR REPLACE FUNCTION rc_audit_logs_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'audit_logs is append-only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(current_setting('rc.audit_purge', true), 'off') <> 'on' THEN
    RAISE EXCEPTION 'audit_logs is append-only' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER audit_logs_append_only_row BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION rc_audit_logs_append_only();
CREATE TRIGGER audit_logs_append_only_truncate BEFORE TRUNCATE ON audit_logs
  FOR EACH STATEMENT EXECUTE FUNCTION rc_audit_logs_append_only();

CREATE TABLE confirmations (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL,
  actor_id         uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  account_id       uuid NOT NULL,
  region           text NOT NULL,
  action           text NOT NULL,
  resource_type    text NOT NULL,
  resource_name    text NOT NULL,
  target_hash      text NOT NULL,
  impact           jsonb NOT NULL DEFAULT '[]'::jsonb,
  options          jsonb NOT NULL DEFAULT '{}'::jsonb,
  expires_at       timestamptz NOT NULL,
  consumed_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT confirmations_account_fkey FOREIGN KEY (organization_id, account_id)
    REFERENCES aws_accounts (organization_id, id) ON DELETE CASCADE,
  CONSTRAINT confirmations_expiry_check CHECK (expires_at > created_at),
  CONSTRAINT confirmations_consumed_check CHECK (consumed_at IS NULL OR consumed_at >= created_at)
);
CREATE INDEX confirmations_actor_expires_idx ON confirmations (actor_id, expires_at);
