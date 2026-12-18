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
| Pagination | `limit` + opaque `cursor`; `meta.nextCursor`. Cursors are bound to the query parameters (reuse with different filters → 400 `CURSOR_INVALID`). AWS inventories are retrieved in full (bounded by `INVENTORY_LIMIT`, default 5,000) before filtering/sorting, so sort order is global. If an inventory exceeds the bound, the response carries `meta.inventoryTruncated: true` (the dashboard also sets `inventoryTruncated` and adds an alert) and the UI shows counts as lower bounds |
| Freshness | AWS-backed reads include `meta.observedAt` |
| Validation | 400 `REQUEST_INVALID` for malformed input (with `fieldErrors`); 422 for business rules (`VALIDATION_FAILED`, `NETWORK_CONFIGURATION_INVALID`, `PROVISIONING_CONFIGURATION_INVALID`, `COST_ACKNOWLEDGEMENT_REQUIRED`, `POLICY_VIOLATION`) |
| AWS failures | 403 `AWS_ACCESS_DENIED`, 404, 409, 422, 502 `AWS_DEPENDENCY_FAILURE`/`AWS_CREDENTIALS_UNAVAILABLE`, 503 `AWS_THROTTLED` (retryable), 504 `AWS_TIMEOUT` |
| Money | Decimal strings with explicit `currency` |
| Large numbers | Integers outside JS safe range and DECIMAL values are strings in query results |

## Frontend client alignment

`packages/api-client` (used by every page of the web app) is aligned with this contract, and
`tests/integration/frontend-client.spec.ts` drives that client over HTTP against the real API, PostgreSQL
and the mock AWS provider. Integration points that are easy to get wrong:

* Destructive calls send the reviewed confirmation in the `X-Confirmation-Id` header. DELETE routes do
  **not** read a request body (`DELETE /s3/objects` is the only DELETE that takes a body).
* Confirmation `resourceName` is the backend's target identity: workgroup/namespace/snapshot name, bucket
  name plus `keys`, `<groupId>/<ruleId>` for `DELETE_SECURITY_GROUP_RULE`, the integration **id** for
  `DELETE_RDS_INTEGRATION`, and the target namespace plus `sourceType`/`sourceId` for `RESTORE_NAMESPACE`.
* Restorations require `workgroupName` and a `RESTORE_NAMESPACE` confirmation.
* `POST /workgroups` requires `costAcknowledged: true`; `PATCH /workgroups/{name}` requires it when capacity
  increases.
* `POST /s3/uploads` returns an S3 **presigned POST**: submit a multipart form with every entry of `fields`
  followed by the file (field name `file`).
* `POST /snapshots` returns the `Snapshot` (201); `POST /database-principals`, `PUT /database-grants`,
  `POST /operations/{id}/retry` and `DELETE /rds/integrations/{id}` return `OperationAccepted` (202).
* `GET /database-principals` requires `namespaceName`.
* Catalog drill-down passes the node path (`database`, `schema`, `table`); metrics take `workgroupName` and
  comma-separated `metrics`, and series ids are `<workgroup>:<metric>`.
* `CreateNamespaceRequest.credentialMode = SECRETS_MANAGER` means "AWS-managed admin secret encrypted with the
  customer KMS key" and requires `kmsKeyId`; importing an existing secret (`namespace.secretArn` in
  provisioning) is rejected (422 `UNSUPPORTED_CREDENTIAL_SOURCE`).
* The OIDC redirect URI should be `/api/v1/auth/callback`; if the IdP returns to `/login` instead, the login
  page forwards `code`/`state` to the API callback with a full-page navigation.
* IAM role `id` path parameter is the role name.
