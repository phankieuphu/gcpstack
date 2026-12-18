DROP TABLE IF EXISTS outbox_events;
DROP TABLE IF EXISTS idempotency_keys;
DROP TABLE IF EXISTS job_steps;
DROP TABLE IF EXISTS provisioning_jobs;
DROP FUNCTION IF EXISTS rc_prevent_active_job_delete();
