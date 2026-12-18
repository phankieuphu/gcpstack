# AWS Sandbox Verification & Recovery Runbook

This runbook covers operator investigation, interrupted-run recovery, and orphan-resource escalation for P0-19 live AWS sandbox verification runs.

## Ownership and release gate

| Role | Responsibility |
|---|---|
| **Release owner** | Reviews the protected CI workflow summary, verifies `PASSED` outcomes for both the MVP workflow and the AC-24 extension, confirms zero remaining resources, and attaches the sanitized run reference to the release record. |
| **Sandbox cleanup owner (escalation)** | Owns reconciliation and manual removal whenever automated cleanup fails, credentials expire mid-run, ownership is uncertain, or the scheduled orphan check detects residual resources. |

**Release approval is blocked** if any of the following occur:

- Overall, MVP, AC-24, or cleanup outcome is `FAILED`, `BLOCKED`, or `SKIPPED`.
- Any test-created AWS resource remains in the sandbox after cleanup or orphan reconciliation.
- Unredacted credentials, tokens, signed URLs, raw SQL, or fixture rows appear in logs or artifacts.

## Interpreting CI summary outcomes

| Outcome | Meaning | Required operator action |
|---|---|---|
| `PASSED` | Stage or suite completed and independent verification succeeded. | Confirm cleanup is also `PASSED` with zero remaining resources. |
| `FAILED` | Application behavior, contract validation, security assertion, or cleanup failed. | Follow the **Activity History** and **Audit Logs** deep links in the summary to inspect failing operation steps and request IDs. |
| `BLOCKED` | Preflight safety checks prevented mutation (wrong account/region, stale revision, missing spending/capacity ceilings, or residual resources from a prior run). | Fix the sandbox boundary or resolve residual resources before re-dispatching. |
| `SKIPPED` | Downstream stage did not execute because an earlier stage failed or was blocked, or approved sandbox credentials are not yet configured. | A skipped live verification run cannot satisfy release approval. |

## Investigating via the Console

The protected CI workflow summary includes sanitized deep links that select the authorized sandbox account and region automatically:

1. **Operation inspection (`/activity?accountId=...&region=...&operationId=...`)**
   - Displays the `OperationProgress` step timeline, per-step durations, retry counts, AWS request IDs, and error codes.
   - Use **View audit logs** on the operation card to jump directly to its audit trail (`resourceRef=operation:<id>`).
2. **Audit inspection (`/audit?accountId=...&region=...&from=...&to=...`)**
   - Filter by **Outcome** (`Denied`, `Failure`, `Success`), **Action** (for example `AUTHORIZATION_DENIED`, `WORKGROUP_DELETE_REQUESTED`, `NAMESPACE_DELETE_REQUESTED`), or **Resource reference**.
   - Click any **Operation** ID link in the audit table to open the corresponding operation progress view.

## Recovering an interrupted run

If a protected workflow run is cancelled, times out, or loses temporary CI credentials after provisioning:

1. **Locate the durable sandbox inventory** using the `Inventory reference` and `Test run ID` from the CI summary (or the scheduled orphan-check alert).
2. **Wait for in-flight AWS creations to settle** before declaring resources absent or attempting deletion; check `/activity` for jobs in `RUNNING` or `WAITING_FOR_AWS`.
3. **Verify resource ownership before deleting anything.** Confirm run tags/ownership evidence in the durable inventory and AWS tags. **Never delete resources by name prefix alone**, and **never modify or delete shared sandbox infrastructure** (VPC, subnets, security groups, IAM roles, or the dedicated S3 bucket itself).
4. **Delete run-owned resources in dependency order**, issuing fresh single-use confirmations for each destructive action:
   1. Run-owned S3 objects (uploaded fixture CSV, decoy object, temporary COPY manifests, and UNLOAD export prefix objects).
   2. Run-owned manual Redshift Serverless snapshots.
   3. Run-owned Redshift Serverless workgroup (wait for deletion to complete).
   4. Run-owned Redshift Serverless namespace (wait for deletion to complete).
5. **Confirm independent absence and audit completeness:**
   - Re-run the orphan check or verify via read-only AWS calls that every inventoried resource is absent.
   - Review `/audit` for the run window to confirm expected actors, actions, confirmation issuances, and outcomes.
6. **Escalate** immediately to the **sandbox cleanup owner** if ownership is ambiguous, deletion fails with IAM/AWS errors, or billing limits are approached.
