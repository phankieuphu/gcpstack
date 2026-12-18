DROP FUNCTION IF EXISTS rc_purge_expired_records(interval, interval);
DROP INDEX IF EXISTS audit_logs_created_at_idx;
DROP INDEX IF EXISTS provisioning_jobs_terminal_completed_idx;
DROP INDEX IF EXISTS outbox_events_published_at_idx;
DROP INDEX IF EXISTS confirmations_expires_at_idx;
DROP INDEX IF EXISTS query_history_retention_idx;
DROP INDEX IF EXISTS idempotency_keys_expires_at_idx;
DROP INDEX IF EXISTS sessions_expires_at_idx;
