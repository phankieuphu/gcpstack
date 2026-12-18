/**
 * Confirmed cleanup of run-owned resources, and orphan reconciliation for interrupted runs.
 *
 * Safety rules:
 *  - Only resources recorded in the run's durable inventory are candidates; nothing is ever
 *    deleted by name prefix alone.
 *  - Ownership is verified independently in AWS (run tag, or the run's namespace for snapshots)
 *    before deletion. Unverifiable ownership is escalated, never deleted.
 *  - Each deletion uses a fresh confirmation for exactly the reviewed target.
 *  - In-flight creations are awaited before a resource is declared absent.
 *  - Absence is verified through independent AWS reads, not only API responses.
 */
import { ApiError, SandboxClient } from './client';
import { runNames } from './configuration';
import { AwsInspector, ResourceObservation } from './inspector';
import { Inventory, ResourceRecord, resourceKey } from './inventory';
import { pollUntil } from './polling';
import { confirm, findOperation, StepContext, submitOnce, TERMINAL_OPERATION, waitForOperation } from './workflow-steps';

export interface CleanupItem {
  resource: string;
  outcome: 'REMOVED' | 'ALREADY_ABSENT' | 'FAILED' | 'ESCALATED';
  detail?: string;
}

export interface CleanupResult {
  status: 'CLEAN' | 'RESIDUAL';
  items: CleanupItem[];
}

export interface CleanupDeps {
  admin: SandboxClient;
  inspector: AwsInspector;
  inventory: Inventory;
  ctx: StepContext;
}

const describe = (err: unknown) => (err instanceof ApiError ? `${err.status} ${err.code} (request ${err.requestId})` : (err as Error)?.message ?? String(err));

export async function cleanupRun(deps: CleanupDeps): Promise<CleanupResult> {
  const { inventory } = deps;
  const items: CleanupItem[] = [];
  const outstanding = inventory.outstanding();

  // S3 objects are removed in one confirmed batch per bucket.
  const byBucket = new Map<string, ResourceRecord[]>();
  for (const r of outstanding.filter((r) => r.kind === 'S3_OBJECT')) byBucket.set(r.bucket!, [...(byBucket.get(r.bucket!) ?? []), r]);
  for (const [bucket, records] of byBucket) items.push(...(await removeObjects(deps, bucket, records)));

  for (const r of outstanding.filter((r) => r.kind !== 'S3_OBJECT')) items.push(await removeResource(deps, r));

  const status = items.every((i) => i.outcome === 'REMOVED' || i.outcome === 'ALREADY_ABSENT') ? 'CLEAN' : 'RESIDUAL';
  return { status, items };
}

async function removeObjects(deps: CleanupDeps, bucket: string, records: ResourceRecord[]): Promise<CleanupItem[]> {
  const { admin, inspector, inventory, ctx } = deps;
  const names = runNames(inventory.runId);
  const items: CleanupItem[] = [];
  const candidates: ResourceRecord[] = [];
  for (const r of records) {
    // Run-owned objects live under the run prefix; console COPY manifests are named by operation id.
    const owned = r.name.startsWith(names.objectPrefix) || (r.operationId !== undefined && r.name === `.redshift-console/manifests/${r.operationId}.manifest`);
    if (!owned) {
      inventory.mark('ESCALATED', r, 'object is outside the run prefix');
      items.push({ resource: resourceKey(r), outcome: 'ESCALATED', detail: 'object is outside the run prefix' });
    } else candidates.push(r);
  }
  const existing = new Set<string>();
  for (const prefix of new Set(candidates.map((r) => r.name.slice(0, r.name.lastIndexOf('/') + 1)))) {
    for (const key of await inspector.listObjectKeys(bucket, prefix)) existing.add(key);
  }
  const present = candidates.filter((r) => existing.has(r.name));
  for (const r of candidates.filter((r) => !existing.has(r.name))) {
    inventory.mark('CLEANED', r, 'absent');
    items.push({ resource: resourceKey(r), outcome: 'ALREADY_ABSENT' });
  }
  for (let i = 0; i < present.length; i += 1000) {
    const batch = present.slice(i, i + 1000);
    const keys = batch.map((r) => r.name);
    try {
      const confirmationId = await confirm(admin, ctx, { action: 'DELETE_S3_OBJECTS', resourceName: bucket, keys });
      await admin.del(`${ctx.scope}/s3/objects`, { bucket, keys, confirmationId });
      const remaining = new Set<string>();
      for (const prefix of new Set(keys.map((k) => k.slice(0, k.lastIndexOf('/') + 1)))) {
        for (const key of await inspector.listObjectKeys(bucket, prefix)) remaining.add(key);
      }
      for (const r of batch) {
        if (remaining.has(r.name)) {
          inventory.mark('CLEANUP_FAILED', r, 'still listed after deletion');
          items.push({ resource: resourceKey(r), outcome: 'FAILED', detail: 'still listed after deletion' });
        } else {
          inventory.mark('CLEANED', r);
          items.push({ resource: resourceKey(r), outcome: 'REMOVED' });
        }
      }
    } catch (err) {
      for (const r of batch) {
        inventory.mark('CLEANUP_FAILED', r, describe(err));
        items.push({ resource: resourceKey(r), outcome: 'FAILED', detail: describe(err) });
      }
    }
  }
  return items;
}

async function observe(inspector: AwsInspector, r: ResourceRecord): Promise<ResourceObservation> {
  if (r.kind === 'WORKGROUP') return inspector.workgroup(r.name);
  if (r.kind === 'NAMESPACE') return inspector.namespace(r.name);
  return inspector.snapshot(r.name);
}

/** Waits for the creating operation (if any) to finish, so absence is not declared too early. */
async function settleCreation(deps: CleanupDeps, r: ResourceRecord): Promise<void> {
  const { admin, ctx } = deps;
  let operationId = r.operationId;
  if (!operationId && (r.kind === 'WORKGROUP' || r.kind === 'NAMESPACE')) {
    const names = runNames(deps.inventory.runId);
    operationId = (await findOperation(admin, ctx, 'PROVISION_REDSHIFT', names.workgroup, '1970-01-01T00:00:00Z').catch(() => undefined))?.id;
  }
  if (!operationId) return;
  const op = await admin.get<{ status: string }>(`${ctx.scope}/operations/${operationId}`).catch(() => undefined);
  if (op && !TERMINAL_OPERATION.has(op.data.status)) await waitForOperation(admin, ctx, operationId, `in-flight creation of ${r.name}`);
}

function ownershipProblem(runId: string, r: ResourceRecord, seen: ResourceObservation): string | undefined {
  const names = runNames(runId);
  const expectedName = { WORKGROUP: names.workgroup, NAMESPACE: names.namespace, SNAPSHOT: names.snapshot, S3_OBJECT: '' }[r.kind];
  if (r.name !== expectedName) return 'name is not derived from the run id';
  if (r.kind === 'SNAPSHOT') return seen.namespaceName === names.namespace ? undefined : 'snapshot does not belong to the run namespace';
  return seen.tags?.[names.tagKey] === runId ? undefined : `missing ${names.tagKey}=${runId} tag`;
}

async function removeResource(deps: CleanupDeps, r: ResourceRecord): Promise<CleanupItem> {
  const { admin, inspector, inventory, ctx } = deps;
  const key = resourceKey(r);
  try {
    await settleCreation(deps, r);
    let seen = await observe(inspector, r);
    if (!seen.exists) {
      inventory.mark('CLEANED', r, 'absent');
      return { resource: key, outcome: 'ALREADY_ABSENT' };
    }
    const problem = ownershipProblem(inventory.runId, r, seen);
    if (problem) {
      inventory.mark('ESCALATED', r, problem);
      return { resource: key, outcome: 'ESCALATED', detail: problem };
    }
    // Resources mid-transition cannot be deleted; wait for a stable state first.
    if (seen.status && /CREATING|MODIFYING|RESTORING/.test(seen.status)) {
      seen = await pollUntil(() => observe(inspector, r), (o) => !o.exists || !/CREATING|MODIFYING|RESTORING/.test(o.status ?? ''), {
        label: `${key} to settle`,
        timeoutMs: ctx.timeouts.resourceMs,
        deadline: ctx.deadline,
        clock: ctx.clock,
        initialDelayMs: ctx.timeouts.pollInitialMs,
        maxDelayMs: ctx.timeouts.pollMaxMs,
      });
    }
    if (seen.exists && seen.status !== 'DELETING') {
      if (r.kind === 'SNAPSHOT') {
        const confirmationId = await confirm(admin, ctx, { action: 'DELETE_SNAPSHOT', resourceName: r.name });
        await admin.del(`${ctx.scope}/snapshots/${r.name}`, undefined, { headers: { 'X-Confirmation-Id': confirmationId }, expect: [204] });
      } else {
        const action = r.kind === 'WORKGROUP' ? 'DELETE_WORKGROUP' : 'DELETE_NAMESPACE';
        // An interrupted earlier cleanup may already have a deletion in flight: wait for it.
        const inFlight = await findOperation(admin, ctx, action, r.name, '1970-01-01T00:00:00Z');
        if (inFlight && !TERMINAL_OPERATION.has(inFlight.status)) await waitForOperation(admin, ctx, inFlight.id, `in-flight ${action} ${r.name}`);
        if (!(await observe(inspector, r)).exists) {
          inventory.mark('CLEANED', r, 'removed by an earlier deletion');
          return { resource: key, outcome: 'REMOVED' };
        }
        const confirmationId = await confirm(admin, ctx, r.kind === 'WORKGROUP' ? { action, resourceType: 'WORKGROUP', resourceName: r.name } : { action, resourceName: r.name });
        const path = r.kind === 'WORKGROUP' ? `${ctx.scope}/workgroups/${r.name}` : `${ctx.scope}/namespaces/${r.name}`;
        const operationId = await submitOnce(admin, ctx, {
          method: 'DELETE',
          path,
          body: undefined,
          headers: { 'X-Confirmation-Id': confirmationId },
          stage: `cleanup:${key}`,
          type: action,
          resourceName: r.name,
          idempotent: false,
        });
        const op = await waitForOperation(admin, ctx, operationId, `${action} ${r.name}`);
        if (op.status !== 'SUCCEEDED') throw new Error(`${action} ended ${op.status}${op.errorCode ? ` (${op.errorCode})` : ''}`);
      }
    }
    await pollUntil(() => observe(inspector, r), (o) => !o.exists, {
      label: `${key} absence`,
      timeoutMs: ctx.timeouts.resourceMs,
      deadline: ctx.deadline,
      clock: ctx.clock,
      initialDelayMs: ctx.timeouts.pollInitialMs,
      maxDelayMs: ctx.timeouts.pollMaxMs,
    });
    inventory.mark('CLEANED', r);
    return { resource: key, outcome: 'REMOVED' };
  } catch (err) {
    inventory.mark('CLEANUP_FAILED', r, describe(err));
    return { resource: key, outcome: 'FAILED', detail: describe(err) };
  }
}

/**
 * Independent orphan check: reconciles every run in the inventory directory that still has
 * outstanding resources (including runs that never recorded RUN_FINISHED).
 */
export async function reconcileOrphans(opts: {
  inventoryDir: string;
  excludeRunIds?: string[];
  depsFor(inventory: Inventory): Omit<CleanupDeps, 'inventory'>;
}): Promise<Array<{ runId: string; result: CleanupResult }>> {
  const out: Array<{ runId: string; result: CleanupResult }> = [];
  for (const runId of Inventory.runIds(opts.inventoryDir)) {
    if (opts.excludeRunIds?.includes(runId)) continue;
    const inventory = Inventory.open(opts.inventoryDir, runId);
    if (inventory.outstanding().length === 0) continue;
    const result = await cleanupRun({ ...opts.depsFor(inventory), inventory });
    if (!inventory.isFinished() && result.status === 'CLEAN') inventory.finished('RECONCILED');
    out.push({ runId, result });
  }
  return out;
}
