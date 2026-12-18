# Backend architecture

Modular monolith in a TypeScript npm workspace (the plan proposed pnpm; pnpm is not installed in
this environment and the frontend already uses npm workspaces, so the backend follows suit).

| Package | Responsibility |
|---|---|
| `packages/api-contract` | `openapi.yaml` (authoritative contract), Zod request schemas, error codes, permission catalogue and role mapping, response DTO types |
| `packages/aws-provider` | Provider interfaces (Redshift Serverless, Data API, IAM/STS, S3, EC2, KMS, Secrets Manager, CloudWatch, RDS); `RealAwsProvider` (AWS SDK v3) and deterministic `MockAwsProvider`; error normalization |
| `packages/database` | Reversible SQL migrations (`migrations/NNN_name/{up,down}.sql`), migration runner/CLI, Prisma client schema, drift check |
| `packages/domain` | Business rules (capacity, names, IAM trust, network, KMS), SQL builders (COPY/UNLOAD/GRANT/external schema), operation state machine, durable job runner and handlers, outbox relay, crypto/redaction, cursors, cost math |
| `apps/api` | NestJS HTTP API: auth (OIDC + sessions + CSRF), RBAC/scope guard, controllers for every endpoint in plan §2.4 |
| `apps/worker` | Outbox relay → SQS, SQS consumer, due-job sweep (retries, AWS waits, crash recovery), retention purge |

## Request pipeline

`requestId → security headers → access log → cookie/json parsing → AccessGuard → controller → envelope interceptor / exception filter`

* **AccessGuard** (global): session cookie → principal; CSRF double-submit check on POST/PUT/PATCH/DELETE
  (`X-CSRF-Token` must equal HMAC(session id), also exposed via the `csrf_token` cookie and `/auth/me`);
  per-user rate limit (429 + `Retry-After`); account/region scope resolution; permission checks.
  Denials are written to the audit log.
* **Scope rules**: organization roles (`user_roles`) apply to every account in the organization;
  `account_access` adds a role for one account. Accounts/regions outside the caller's scope are 404.
  Region-scoped AWS calls require the account connection to be validated (`ACTIVE`, else 409).
* Responses are wrapped as `{ data, meta: { requestId, timestamp, nextCursor?, observedAt? } }`; errors as
  `{ error: { code, message, retryable, fieldErrors?, operationId? }, meta }`. Raw AWS exceptions and stack
  traces never reach clients (`AwsProviderError` carries a safe message; ARNs/account numbers are scrubbed).

## Authorization layers

1. Application RBAC (this service) — permissions in `packages/api-contract/src/permissions.ts`, seeded per organization.
2. AWS IAM — every AWS call runs with STS temporary credentials of the account's management role
   (`fromTemporaryCredentials`, auto-refresh, session name `rc-<user>` for CloudTrail attribution).
3. Redshift database grants — users without `query:privileged` always run SQL through the account's
   restricted `queryRoleArn` identity (read-only enforcement is by database grants, not SQL inspection).
   Without a configured query role such users get `403 RESTRICTED_IDENTITY_NOT_CONFIGURED`.

## Durable operations

`POST` endpoints that start long-running work insert the job, its step checkpoints and an outbox event in
one transaction (transactional outbox) and return `202 OperationAccepted`.

```
PENDING → VALIDATING → RUNNING ⇄ WAITING_FOR_AWS / RETRY_WAIT → SUCCEEDED | FAILED | PARTIALLY_FAILED | CANCELLED
```

* Jobs are claimed atomically with a lease (`locked_by`, `locked_until`); duplicate deliveries or concurrent
  workers cannot run the same step. An expired lease (crashed worker) is picked up by the sweep.
* Each step result is checkpointed in `job_steps.output`; steps resume from the last checkpoint.
* Transient AWS errors (throttling, timeouts, 5xx, expired credentials) → `RETRY_WAIT` with exponential
  backoff + jitter until `max_attempts`; AWS waits use bounded polling.
* Uncertain outcomes are reconciled, never blindly retried: created resources are tagged with
  `OperationId` and adopted on re-run; Data API statements record their statement ID before polling
  and use a deterministic `ClientToken`, so a COPY is never submitted twice.
* Failures after resources were created → `PARTIALLY_FAILED` with `completedResources`; nothing is rolled
  back automatically. `POST /operations/{id}/retry` resumes eligible failures from the failed step.
* Handlers: `PROVISION_REDSHIFT`, `DELETE_WORKGROUP`, `DELETE_NAMESPACE`, `IMPORT_S3`, `EXPORT_S3`,
  `RESTORE_SNAPSHOT`, `DATABASE_ADMIN`, `CREATE_RDS_INTEGRATION`, `DELETE_RDS_INTEGRATION`.

Dispatch: production uses SQS (`JOB_QUEUE_URL`, configure a DLQ redrive policy on the queue); local
development runs the same runner inside the API (`WORKER_MODE=embedded`), polling PostgreSQL. The mock
AWS provider keeps state in memory, so mock mode requires the embedded worker.

## Destructive actions

`POST /confirmations` reviews the live AWS resource, returns an impact summary and a single-use,
user-bound confirmation (default TTL 5 min) whose hash covers the actor, account, region, action, typed
resource name and a fingerprint of the reviewed configuration. The destructive call passes it as
`X-Confirmation-Id` (or `?confirmationId=` / `body.confirmationId`). Missing → 412 `CONFIRMATION_REQUIRED`;
mismatched/expired/used → 412 `CONFIRMATION_INVALID`; resource changed since review → 412 `STALE_CONFIGURATION`.
Namespaces with dependent workgroups cannot be confirmed (409 `DEPENDENT_RESOURCES_EXIST`).

## Data protection

* Session tokens are stored as SHA-256 hashes; OIDC state/nonce/PKCE verifier live in an AES-GCM encrypted cookie.
* SQL text (saved queries, query history, export queries in job input) is AES-256-GCM encrypted with the
  record ID as associated data (`ENCRYPTION_KEYS`, rotation supported: first key encrypts, all decrypt).
* Secrets Manager values are never read; database passwords are generated by AWS (managed admin password,
  `GetRandomPassword` for created secrets) and only references (ARNs) are stored.
* Logs and audit details pass through an allowlist-style redactor (passwords, tokens, signatures, SQL,
  presigned fields, access keys).
* Query results are never persisted; CSV downloads stream from the Data API.

## Mock provider

`MockAwsProvider` seeds per account/region: VPC `vpc-0123456789abcdef0` (3 private subnets in 3 AZs + 1 public),
security groups, KMS keys (one disabled), a Secrets Manager secret, RDS PostgreSQL/Aurora MySQL/Oracle
databases, namespace `analytics` / workgroup `analytics-workgroup` (database `warehouse`, table
`public.orders`), IAM roles (`RedshiftDataRole`, `RedshiftReadOnlyRole`, untrusted `LambdaExecutionRole`) and
bucket `rc-mock-<account>-<region>` with `samples/orders.csv` (100 rows). State transitions advance by read
"ticks"; faults can be injected per operation; roles whose name contains `Denied` fail assumption. A small
SQL interpreter backs the Data API for the statements the console generates (COPY, UNLOAD, GRANT, catalog,
simple SELECTs) and fails explicitly on anything else.

## Known limitations / follow-ups

* No HTTP endpoint manages application access (role assignment / `account_access`); the plan's endpoint
  table has none. Bootstrap administrators via `BOOTSTRAP_ADMIN_EMAILS`; other grants are currently data
  operations (see runbook). A follow-up should add an access-management API.
* `POST /rds/connections/test` is a **prerequisite check only** (engine, credentials secret, VPC path,
  security group ingress). It never opens an authenticated database session, so responses carry
  `verification: PREREQUISITES_ONLY` and `authenticationVerified: false`, and never report a successful
  connection. Wrong passwords, expired credentials, routing and TLS failures surface on first use of the
  external schema. An authenticated probe (bounded timeouts, sanitized errors) is a follow-up.
* RDS integrations own their external schema only when the console created it: creation rejects existing
  schemas (pre-check plus `CREATE EXTERNAL SCHEMA` without `IF NOT EXISTS`), and `schema_owned` is set only
  on success. Deletion re-validates the schema against `svv_external_schemas` (source database and
  endpoint) before `DROP SCHEMA`; failed or legacy integrations without proven ownership only have their
  application record removed.
* Single-object imports load through a manifest (`.redshift-console/manifests/<operationId>.manifest` in
  the source bucket, deleted afterwards) so COPY never treats the selected key as a prefix. The console's
  AWS role therefore needs `s3:PutObject`/`s3:DeleteObject` on that manifest prefix.
* Rate limiting is in-process (per API task); use the load balancer/WAF for global limits.
* Real-AWS behaviour is covered by the provider implementation but not exercised by tests here
  (no sandbox account was used); see plan §6.3 for the sandbox verification stage. The AC-24 release-gate
  sequence (provision → SELECT 1 → COPY with row-count check → aggregation → UNLOAD with object
  verification → snapshot restore with data verification → confirmed cleanup → audit check) is automated
  against the mock provider in `tests/integration/workflow.spec.ts`; the same sequence must pass in the
  authorized AWS sandbox before production release.
