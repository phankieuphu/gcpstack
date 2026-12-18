# P0-19 · Verify the warehouse workflow in an AWS sandbox

## Decision and scope

PR #3 merged into master at a2317bf. Use ai/next-feature. The remaining documented P0 security and integration gap is live verification. Start with the MVP path through confirmed cleanup, then exercise export and snapshot restoration in the same harness for AC-24. Report the two results separately. This takes priority over the P1 RDS login probe. RDS remains explicitly prerequisites-only.

The release owner needs evidence tied to a candidate commit that authorized users can complete the workflow, denied requests have no side effects, and nothing billable created by the run remains. Planning creates no AWS resources.

## Delivery order

1. **Platform and security** define a protected, manually dispatched workflow for trusted revisions. Require an approved sandbox account, region, private network, dedicated bucket, roles, capacity ceiling, budget, deadline and cleanup owner. Use short-lived CI federation and approved test identities through normal console authentication. Verify the effective target account and region, deployed revision, real provider, healthy worker and permitted resource boundaries before writing. Abort on missing or mismatched settings. Keep pull-request jobs credential-free.
2. **Backend and QA** extract the deterministic fixture and assertions from `tests/integration/workflow.spec.ts`. Keep its fast mock harness. Add a live HTTP driver in `tests/sandbox/` with scoped sessions, CSRF, request IDs and stable idempotency keys per mutation. Replace mock login, direct job execution and provider inspection with normal API calls, deployed queue workers and independent read-only AWS checks. Poll with bounded backoff and deadlines. Reconcile uncertain submissions by operation or query ID before retrying. Never blindly repeat COPY or restore.
3. **Database** use isolated sandbox PostgreSQL with existing migrations and existing operation, query, audit and idempotency records. No schema change proposed. Record intended names before submission and append observed IDs to a durable, restricted run inventory outside the runner. Preserve audit history. Exclude tokens, signed URLs, SQL text, result rows and secret values from evidence.
4. **Frontend and operator experience** keep the console unchanged. Use the protected workflow summary to show revision, run ID, sanitized scope, stage durations, outcomes, operation references and outstanding cleanup. Link to Activity and Audit for investigation. Distinguish skipped, blocked, failed and passed. Add a recovery runbook with escalation owner and instructions for interrupted runs. Keep existing Playwright coverage separate.
5. **Shared contract** use `packages/api-contract/openapi.yaml` and validate live responses against it. Exercise scoped provisioning, operations, queries/results, uploads/completion, imports, exports, object listing, snapshots, restorations, confirmations, deletion and audit. Follow each route's documented status and confirmation location. Poll accepted jobs to terminal status and verify resource readiness independently. Fail on schema drift with a sanitized request ID. No new public endpoint or test authentication bypass. Any required compatibility fix ships with contract and client regression tests.

## Verification and acceptance

| Stage | Required evidence |
|---|---|
| Offline CI | Existing mock workflow stays green. Simulate wrong account, missing approval settings, stale revision, duplicate delivery, throttling, expired session, interrupted runner and failed cleanup. Prove preflight failures issue no mutations. |
| Security | Deny unauthorized provisioning, another user's results, disallowed scope, IAM query with secretArn and stale or reused confirmation. Assert documented errors and unchanged resources. Separately verify an intentional sandbox IAM denial with a restricted role. Scan logs and artifacts for sentinel secrets. |
| MVP | Create uniquely named private resources, verify effective settings, execute SELECT 1, upload 100 fixture rows and a similarly named decoy. COPY only the selected file. Assert count 100 and exact sum 7575.00, and verify temporary manifest removal. Run cleanup even if later stages fail. |
| AC-24 extension | UNLOAD to a unique prefix. Read the manifest and validate all referenced parts against the fixture independent of order, filenames and part count. Wait for snapshot readiness, remove the fixture table only in the verified disposable namespace, prove absence, perform confirmed restore and compare restored rows and totals. |
| Cleanup and audit | Obtain fresh confirmations for reviewed targets. Remove run-owned objects including decoy and any residual manifest, snapshot, workgroup then namespace. Verify absence through independent reads and reconcile audit events to actors, actions, outcomes and run resources. Preserve shared infrastructure. |

## Failure handling and release decision

- Bound cost with a single concurrent run per sandbox, approved capacity and runtime limits, and an independent scheduled orphan check. Reserve cleanup time outside the test deadline.
- Run cleanup in a finalizer on success or failure. After cancellation or credential expiry, the orphan check reconciles durable inventory against AWS ownership and scope. Recheck in-flight creations before declaring absence. Never delete by name prefix alone. Escalate uncertain ownership or residual resources to the cleanup owner and block release.
- Prove recovery by interrupting a sandbox run after provisioning and verifying cleanup. Keep the original test result and cleanup result separately visible. A timeout, skipped live run or incomplete evidence cannot pass.
- Release requires a clean live run of both paths on the candidate revision, negative security checks, verified cleanup, audit evidence and review of sanitized results. Attach the protected run reference to the release record. Until approved access and spending limits exist, deliver the offline harness and report live verification as pending.
