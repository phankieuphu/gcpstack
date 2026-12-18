# Database runbook

## Migrations

Versioned, reversible SQL migrations live in `packages/database/migrations/NNN_name/{up,down}.sql` and are
tracked in `schema_migrations` with SHA-256 checksums (editing an applied migration fails the next run).
Runs take a PostgreSQL advisory lock, so concurrent deploy jobs are safe.

```bash
npm run build:backend
DATABASE_URL=... npm run db:status
DATABASE_URL=... npm run db:migrate                 # apply pending
DATABASE_URL=... npm run db:rollback -- --steps 1   # revert newest
DATABASE_URL=... node packages/database/dist/cli.js down --to 008
DATABASE_URL=... npm run db:verify-schema           # Prisma client vs migrated schema
```

Production rollbacks are refused unless `ALLOW_PRODUCTION_ROLLBACK=true`
is set — take a backup first. Use expand-and-contract for breaking changes: add columns/tables (expand),
deploy code that writes both, backfill, then remove old structures in a later release (contract).
Run migrations from a dedicated deployment job (Docker target `migrate`) before rolling out API/worker tasks.

| Migration | Contents |
|---|---|
| 001_identity | organizations, users (unique issuer+subject), memberships, sessions (hashed tokens) |
| 002_authorization | permissions (seeded), roles, role_permissions, user_roles (composite FKs) |
| 003_aws_connections | aws_accounts, account_regions (allowlist), account_access |
| 004_resources | resource_references (observations; AWS stays authoritative) |
| 005_operations | provisioning_jobs (state CHECKs, active-job delete guard, scheduling partial index), job_steps, idempotency_keys, outbox_events |
| 006_audit | audit_logs (append-only triggers), confirmations |
| 007_queries | saved_queries, query_history (encrypted SQL, nonnegative duration/row count) |
| 008_preferences | user_preferences |
| 009_data_transfers | uploads, imports, exports |
| 010_integrations | rds_integrations |
| 011_performance | retention indexes, `rc_purge_expired_records()` |

## Audit log immutability

Triggers reject UPDATE always and DELETE/TRUNCATE unless the transaction sets `rc.audit_purge = on` (only the
retention function does). In production also run the application as a role without those privileges:

```sql
REVOKE UPDATE, DELETE, TRUNCATE ON audit_logs FROM redshift_console_app;
```

## Retention

The worker calls `rc_purge_expired_records(operation_retention, audit_retention)` hourly
(`OPERATION_RETENTION_DAYS`, default 180). It removes expired sessions, idempotency keys, confirmations,
query history past `retention_expires_at` (`QUERY_HISTORY_RETENTION_DAYS`) and published outbox rows, and
completed jobs older than the operation retention. Audit logs are kept unless an explicit audit retention
interval is passed.

## Granting account access (until an access-management API exists)

```sql
INSERT INTO account_access (organization_id, membership_id, account_id, role_id)
SELECT m.organization_id, m.id, :account_id, r.id
  FROM memberships m JOIN users u ON u.id = m.user_id
  JOIN roles r ON r.organization_id = m.organization_id AND r.name = 'Analyst'
 WHERE u.email = :email;
```

Composite foreign keys reject grants that mix organizations.
