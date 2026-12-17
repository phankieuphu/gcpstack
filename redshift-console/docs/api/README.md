# API contract notes

The authoritative contract is [`packages/api-contract/openapi.yaml`](../../packages/api-contract/openapi.yaml)
(OpenAPI 3.1). `tests/integration/contract.spec.ts` fails if an implemented route is missing from the spec
(or vice versa) and validates live responses against the documented schemas. Request validation uses the
Zod schemas exported by `@redshift-console/api-contract`, which clients may reuse.

## Conventions

| Topic | Behaviour |
|---|---|
| Base path | `/api/v1`; AWS-scoped routes under `/accounts/{accountId}/regions/{region}` |
| Authentication | `rc_session` HTTP-only cookie (`/auth/login` → IdP → `/auth/callback`) |
| CSRF | `X-CSRF-Token` header on POST/PUT/PATCH/DELETE = `csrf_token` cookie value (also in `/auth/me`) |
| Correlation | `X-Request-ID` accepted (`[A-Za-z0-9._:-]{1,128}`) or generated; echoed in header and `meta.requestId` |
| Idempotency | `Idempotency-Key` (8–255 URL-safe chars). Required for `POST /provisioning`; honoured on `POST /imports`, `POST /exports`. Replay → original status/body + `Idempotent-Replayed: true`; different body → 409 `IDEMPOTENCY_KEY_REUSED`; in flight → 409 `IDEMPOTENCY_REQUEST_IN_PROGRESS` |
| Pagination | `limit` + opaque `cursor`; `meta.nextCursor`. Cursors are bound to the query parameters (reuse with different filters → 400 `CURSOR_INVALID`). AWS inventories are retrieved in full (bounded by `INVENTORY_LIMIT`) before filtering/sorting, so sort order is global |
| Freshness | AWS-backed reads include `meta.observedAt` |
| Validation | 400 `REQUEST_INVALID` for malformed input (with `fieldErrors`); 422 for business rules (`VALIDATION_FAILED`, `NETWORK_CONFIGURATION_INVALID`, `PROVISIONING_CONFIGURATION_INVALID`, `COST_ACKNOWLEDGEMENT_REQUIRED`, `POLICY_VIOLATION`) |
| AWS failures | 403 `AWS_ACCESS_DENIED`, 404, 409, 422, 502 `AWS_DEPENDENCY_FAILURE`/`AWS_CREDENTIALS_UNAVAILABLE`, 503 `AWS_THROTTLED` (retryable), 504 `AWS_TIMEOUT` |
| Money | Decimal strings with explicit `currency` |
| Large numbers | Integers outside JS safe range and DECIMAL values are strings in query results |

## Differences from the frontend's provisional client types

The frontend (`packages/api-client/src/types.ts`) was written in parallel. The backend follows those shapes
where the plan was silent. Notable differences the frontend should adopt:

* `POST /workgroups` requires `costAcknowledged: true` (plan: explicit acknowledgment of billable operations);
  `PATCH /workgroups/{name}` requires it when capacity increases.
* `CreateNamespaceRequest.credentialMode = SECRETS_MANAGER` means "AWS-managed admin secret encrypted with the
  customer KMS key" and requires `kmsKeyId`; importing an existing secret (`namespace.secretArn` in
  provisioning) is rejected (422 `UNSUPPORTED_CREDENTIAL_SOURCE`).
* Destructive calls take the confirmation via `X-Confirmation-Id` header (or `confirmationId` query/body).
  `ConfirmationRequest` additionally supports `keys` (S3 objects), `sourceType`/`sourceId` (restore) and the
  actions `DELETE_SECURITY_GROUP_RULE` and `RESTORE_NAMESPACE`. `ConfirmationToken` includes `action`.
* `QueryStatus` adds `identityMode`; `AwsAccount` adds `regions` and `queryRoleArn`; `OperationStep` adds `attempts`.
* Restorations require `workgroupName` and a `RESTORE_NAMESPACE` confirmation.
* `POST /rds/integrations` returns `OperationAccepted` plus `integrationId`.
* IAM role `id` path parameter is the role name.
