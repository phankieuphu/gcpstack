# AWS sandbox verification harness (P0-19)

Operator procedures for interrupted runs and escalation are in [the recovery runbook](../runbooks/aws-sandbox-recovery.md). The plan is in [aws-sandbox-plan.md](aws-sandbox-plan.md).

## Modules (`redshift-console/tests/sandbox/`)

| Module | Role |
|---|---|
| `configuration.ts` | Fail-closed `SANDBOX_*` loading. Missing opt-in → `SKIPPED`; incomplete or unsafe settings → `BLOCKED`. Hard ceilings: base ≤ 32 RPU, max ≤ 64 RPU, usage limit ≤ 24 RPU-hours, run ≤ 180 min. |
| `preflight.ts` | Read-only checks: temporary credentials in the approved account, deployed revision/provider/worker (`GET /health/ready`), three distinct identities with expected permissions, account and region, private network, bucket, data role, worst-case cost within `SANDBOX_SPENDING_LIMIT_USD`, unused run names, and no unreconciled earlier runs. Mutations stay locked unless every check passes. |
| `client.ts` | Live HTTP driver: session cookie + CSRF, `X-Request-ID`, stable `Idempotency-Key`s, bounded retries for reads and idempotent mutations only. |
| `inventory.ts` | Durable append-only JSONL per run (`run-<id>.jsonl`, mode 0600) in `SANDBOX_INVENTORY_DIR`. Resources are recorded `INTENDED` before submission. |
| `cleanup.ts` | Ownership-verified, confirmed deletion in dependency order; `reconcileOrphans` for interrupted runs. Unverifiable ownership → `ESCALATED` (never deleted). |
| `evidence.ts` | Sanitized JSON + Markdown evidence, appended to the CI step summary; refuses to write if a sentinel secret is present. |

Commands:

```bash
npm run test:backend                 # harness unit tests (no database, no AWS)
npm run test:backend:integration     # includes tests/sandbox/offline: the full driver over HTTP against the mock provider
npm run test:sandbox                 # live suites; all SKIPPED unless SANDBOX_ENABLED=true
npm run test:sandbox -- tests/sandbox/orphans.spec.ts   # orphan reconciliation only
```

Session secrets are the `rc_session` cookie values of three approved test users, obtained through the normal OIDC login (admin: Administrator; engineer: Data Engineer; restricted: read-only with `redshift:read` but none of the provisioning/import/delete permissions). The deployment must set `APP_REVISION` to the deployed commit SHA. Otherwise the preflight reports `unknown` and blocks the run.

Resolving an `ESCALATED` resource: after a person has reviewed and removed (or explicitly released) it, append a `CLEANED` event with a reason to the run's inventory file. Until then, every later run is blocked by the `no-unreconciled-runs` preflight check.

## Backend support

`GET /api/v1/health/ready` (public, documented in `packages/api-contract/openapi.yaml` as `HealthReady`) now returns:

```json
{ "status": "ready", "revision": "<APP_REVISION or unknown>", "awsProviderMode": "real", "worker": { "mode": "external", "status": "OK", "stallThresholdSeconds": 300 } }
```

`worker.status` is `STALLED` when a due job has stayed unclaimed (or its lease expired) longer than `WORKER_STALL_SECONDS` (default 300). A stalled worker does not fail readiness: the API can still serve requests. The endpoint still returns 503 when the database is unavailable.

## Protected CI

`.github/workflows/redshift-console-aws-sandbox.yml` runs only on manual dispatch from `master`, in the `aws-sandbox` environment (configure required reviewers). It uses a single concurrency group, short-lived OIDC credentials for the read-only inspector role, and uploads sanitized evidence. A scheduled job runs the orphan reconciliation every 6 hours. Pull-request CI (`redshift-console-backend.yml`) stays credential-free: it typechecks the harness and runs the unit and offline suites.
