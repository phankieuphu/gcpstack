-- 011_performance: retention support and additional indexes
CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);
CREATE INDEX idempotency_keys_expires_at_idx ON idempotency_keys (expires_at);
CREATE INDEX query_history_retention_idx ON query_history (retention_expires_at);
CREATE INDEX confirmations_expires_at_idx ON confirmations (expires_at);
CREATE INDEX outbox_events_published_at_idx ON outbox_events (published_at) WHERE published_at IS NOT NULL;
CREATE INDEX provisioning_jobs_terminal_completed_idx ON provisioning_jobs (completed_at)
  WHERE status IN ('SUCCEEDED', 'FAILED', 'PARTIALLY_FAILED', 'CANCELLED');
CREATE INDEX audit_logs_created_at_idx ON audit_logs (created_at);

-- Purges expired operational metadata. Audit logs are purged only when an explicit retention
-- period is supplied (NULL keeps audit records indefinitely).
CREATE OR REPLACE FUNCTION rc_purge_expired_records(
  p_operation_retention interval DEFAULT interval '180 days',
  p_audit_retention interval DEFAULT NULL
) RETURNS TABLE (table_name text, deleted_count bigint)
LANGUAGE plpgsql AS $$
DECLARE
  n bigint;
BEGIN
  DELETE FROM sessions WHERE expires_at < now() OR revoked_at < now() - interval '1 day';
  GET DIAGNOSTICS n = ROW_COUNT; table_name := 'sessions'; deleted_count := n; RETURN NEXT;

  DELETE FROM idempotency_keys WHERE expires_at < now();
  GET DIAGNOSTICS n = ROW_COUNT; table_name := 'idempotency_keys'; deleted_count := n; RETURN NEXT;

  DELETE FROM confirmations WHERE expires_at < now() - interval '1 day';
  GET DIAGNOSTICS n = ROW_COUNT; table_name := 'confirmations'; deleted_count := n; RETURN NEXT;

  DELETE FROM query_history WHERE retention_expires_at < now();
  GET DIAGNOSTICS n = ROW_COUNT; table_name := 'query_history'; deleted_count := n; RETURN NEXT;

  DELETE FROM outbox_events WHERE published_at < now() - interval '7 days';
  GET DIAGNOSTICS n = ROW_COUNT; table_name := 'outbox_events'; deleted_count := n; RETURN NEXT;

  DELETE FROM provisioning_jobs
   WHERE status IN ('SUCCEEDED', 'FAILED', 'PARTIALLY_FAILED', 'CANCELLED')
     AND completed_at < now() - p_operation_retention;
  GET DIAGNOSTICS n = ROW_COUNT; table_name := 'provisioning_jobs'; deleted_count := n; RETURN NEXT;

  IF p_audit_retention IS NOT NULL THEN
    PERFORM set_config('rc.audit_purge', 'on', true);
    DELETE FROM audit_logs WHERE created_at < now() - p_audit_retention;
    GET DIAGNOSTICS n = ROW_COUNT; table_name := 'audit_logs'; deleted_count := n; RETURN NEXT;
    PERFORM set_config('rc.audit_purge', 'off', true);
  END IF;
END;
$$;
