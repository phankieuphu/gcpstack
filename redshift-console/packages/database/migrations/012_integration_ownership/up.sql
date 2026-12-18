-- 012_integration_ownership: records whether the console verifiably created an integration's
-- external schema. Only owned schemas may be dropped when the integration is deleted. Existing
-- rows default to FALSE because earlier versions used CREATE ... IF NOT EXISTS and cannot prove
-- ownership; deleting them removes only the application record and retains the schema.
ALTER TABLE rds_integrations ADD COLUMN schema_owned boolean NOT NULL DEFAULT false;
ALTER TABLE rds_integrations ADD COLUMN source_endpoint text;
