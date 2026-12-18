/**
 * Sandbox preflight: read-only (and validation-only) checks run before any resource is created.
 * Every check runs and is reported; the mutation gate is unlocked only if all of them pass.
 */
import { API_PREFIX, ApiError, MutationGate, SandboxClient } from './client';
import { runNames, SandboxConfig } from './configuration';
import { AwsInspector } from './inspector';
import { Inventory } from './inventory';
import { provisioningRequestBody } from './workflow-steps';

export type CheckStatus = 'PASSED' | 'FAILED';

export interface PreflightCheck {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface PreflightReport {
  ok: boolean;
  checks: PreflightCheck[];
}

export interface PreflightDeps {
  config: SandboxConfig;
  gate: MutationGate;
  admin: SandboxClient;
  engineer: SandboxClient;
  restricted: SandboxClient;
  inspector: AwsInspector;
}

const ADMIN_PERMISSIONS = ['redshift:provision', 'redshift:delete', 'snapshots:manage', 'snapshots:restore', 's3:delete', 'operations:read', 'audit:read'];
const ENGINEER_PERMISSIONS = ['query:execute', 'data:import', 'data:export', 's3:write'];
const RESTRICTED_FORBIDDEN = ['redshift:provision', 'redshift:delete', 'data:import', 's3:delete', 'snapshots:restore'];

/** Revisions match when both are SHAs and one is a prefix of the other (≥7 characters). */
export function revisionsMatch(expected: string, reported: string): boolean {
  if (!/^[0-9a-f]{7,40}$/.test(expected) || !/^[0-9a-f]{7,40}$/.test(reported)) return false;
  return expected.startsWith(reported) || reported.startsWith(expected);
}

const describeError = (err: unknown) => (err instanceof ApiError ? `${err.status} ${err.code} (request ${err.requestId})` : (err as Error)?.name ?? 'error');

export async function runPreflight(deps: PreflightDeps): Promise<PreflightReport> {
  const { config, admin, engineer, restricted, inspector } = deps;
  deps.gate.lock();
  const checks: PreflightCheck[] = [];
  const check = async (name: string, fn: () => Promise<string>) => {
    try {
      checks.push({ name, status: 'PASSED', detail: await fn() });
    } catch (err) {
      checks.push({ name, status: 'FAILED', detail: err instanceof PreflightFailure ? err.message : describeError(err) });
    }
  };
  const scope = SandboxClient.scope(config.consoleAccountId, config.region);
  const names = runNames(config.runId);

  await check('aws-credentials', async () => {
    const id = await inspector.callerIdentity();
    if (id.account !== config.awsAccountNumber) fail('runner credentials belong to an unapproved AWS account');
    if (!/:assumed-role\//.test(id.arn)) fail('runner credentials are not short-lived assumed-role credentials');
    return 'temporary credentials in the approved account';
  });

  await check('deployment', async () => {
    const res = await admin.get<{ revision: string; awsProviderMode: string; worker: { status: string; mode: string } }>(`${API_PREFIX}/health/ready`);
    const problems: string[] = [];
    if (!revisionsMatch(config.expectedRevision, res.data.revision)) problems.push(`deployed revision ${res.data.revision} is not the candidate ${config.expectedRevision.slice(0, 12)}`);
    if (res.data.awsProviderMode !== config.expectedProviderMode) problems.push(`AWS provider mode is ${res.data.awsProviderMode}, expected ${config.expectedProviderMode}`);
    if (res.data.worker?.status !== 'OK') problems.push(`background worker is ${res.data.worker?.status ?? 'unreported'}`);
    if (problems.length) fail(problems.join('; '));
    return `revision ${res.data.revision.slice(0, 12)}, ${res.data.awsProviderMode} provider, worker ${res.data.worker.mode} OK`;
  });

  await check('identities', async () => {
    const [a, e, r] = await Promise.all([admin.init(), engineer.init(), restricted.init()]);
    if (new Set([a.userId, e.userId, r.userId]).size !== 3) fail('test identities must be three distinct users');
    const perms = (id: typeof a) => new Set([...id.permissions, ...(id.accountPermissions[config.consoleAccountId] ?? [])]);
    const missingAdmin = ADMIN_PERMISSIONS.filter((p) => !perms(a).has(p));
    const missingEngineer = ENGINEER_PERMISSIONS.filter((p) => !perms(e).has(p));
    const excess = RESTRICTED_FORBIDDEN.filter((p) => perms(r).has(p));
    const problems = [
      ...(missingAdmin.length ? [`admin lacks ${missingAdmin.join(', ')}`] : []),
      ...(missingEngineer.length ? [`engineer lacks ${missingEngineer.join(', ')}`] : []),
      ...(excess.length ? [`restricted identity unexpectedly holds ${excess.join(', ')}`] : []),
      // The restricted user must be in scope (read access) so denials exercise permissions, not scope.
      ...(perms(r).has('redshift:read') ? [] : ['restricted identity lacks redshift:read in the sandbox account']),
    ];
    if (problems.length) fail(problems.join('; '));
    return 'three distinct sessions with the expected permissions';
  });

  await check('account-and-region', async () => {
    const res = await admin.get<Array<{ id: string; accountNumber: string; status?: string; regions?: string[] }>>(`${API_PREFIX}/accounts`);
    const account = res.data.find((a) => a.id === config.consoleAccountId);
    if (!account) fail('the sandbox account is not registered in the console');
    if (account.accountNumber !== config.awsAccountNumber) fail('the registered console account maps to a different AWS account');
    if (account.status && account.status !== 'ACTIVE') fail(`the registered account is ${account.status}`);
    if (account.regions && !account.regions.includes(config.region)) fail('the sandbox region is not enabled for the account');
    return 'registered account matches the approved account and region';
  });

  await check('private-network', async () => {
    const res = await admin.post<{ valid: boolean }>(`${scope}/network/validate`, { ...config.network, publiclyAccessible: false });
    if (!res.data.valid) fail('the approved VPC, subnets and security groups did not validate for a private workgroup');
    return 'private networking validated';
  });

  await check('bucket', async () => {
    const res = await engineer.get<Array<{ name: string }>>(`${scope}/s3/buckets`);
    if (!res.data.some((b) => b.name === config.bucket)) fail('the approved bucket is not visible in the account scope');
    return 'approved bucket in scope';
  });

  await check('iam-role', async () => {
    const roleName = config.dataRoleArn.split('/').pop()!;
    await admin.get(`${scope}/iam/roles/${encodeURIComponent(roleName)}`);
    return 'approved data role exists';
  });

  await check('capacity-and-names', async () => {
    const res = await admin.post<{ valid: boolean; errors?: Array<{ field: string; code: string }>; estimatedHourlyCost?: { maxAmount: string } }>(
      `${scope}/provisioning/validate`,
      provisioningRequestBody(config, names),
    );
    if (!res.data.valid) fail(`provisioning validation failed: ${(res.data.errors ?? []).map((e) => `${e.field} ${e.code}`).join(', ')}`);
    // Worst case: maximum capacity for the whole run deadline plus the cleanup reserve.
    const hours = (config.runDeadlineMs + config.cleanupReserveMs) / 3_600_000;
    const worstCase = Number(res.data.estimatedHourlyCost?.maxAmount ?? NaN) * hours;
    if (!Number.isFinite(worstCase)) fail('no cost estimate was returned; cannot verify the spending limit');
    if (worstCase > config.spendingLimitUsd) fail(`worst-case compute cost ${worstCase.toFixed(2)} USD exceeds the approved limit of ${config.spendingLimitUsd} USD`);
    return `capacity ${config.capacity.baseCapacity}-${config.capacity.maxCapacity} RPU, worst case ${worstCase.toFixed(2)} USD within ${config.spendingLimitUsd} USD`;
  });

  await check('run-names-unused', async () => {
    const [wg, ns] = await Promise.all([inspector.workgroup(names.workgroup), inspector.namespace(names.namespace)]);
    if (wg.exists || ns.exists) fail('resources named for this run already exist; refusing to adopt them');
    const objects = await inspector.listObjectKeys(config.bucket, names.objectPrefix);
    if (objects.length) fail('the run object prefix is not empty');
    return 'run-scoped names are unused';
  });

  await check('no-unreconciled-runs', async () => {
    const pending = Inventory.runIds(config.inventoryDir)
      .filter((id) => id !== config.runId)
      .filter((id) => Inventory.open(config.inventoryDir, id).outstanding().length > 0);
    if (pending.length) fail(`${pending.length} earlier run(s) still have outstanding resources; run the orphan reconciliation first`);
    return 'no earlier run has outstanding resources';
  });

  const ok = checks.every((c) => c.status === 'PASSED');
  if (ok) deps.gate.unlock(`preflight ${config.runId}`);
  return { ok, checks };
}

class PreflightFailure extends Error {}
function fail(message: string): never {
  throw new PreflightFailure(message);
}
