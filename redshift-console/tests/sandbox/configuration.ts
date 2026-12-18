/**
 * Sandbox configuration (P0-19). Fail-closed: the live suite runs only when every approval and
 * safety control is present and consistent. A missing opt-in yields SKIPPED (never PASSED); an
 * opt-in with missing or inconsistent settings yields BLOCKED and no request is issued.
 *
 * Identities are pre-authenticated console sessions obtained through the normal OIDC login of
 * approved test users (there is deliberately no test-only authentication bypass).
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';

/** Hard ceilings enforced in code regardless of environment settings. */
export const SANDBOX_CEILINGS = {
  baseCapacity: 32,
  maxCapacity: 64,
  usageLimitRpuHours: 24,
  runDeadlineMinutes: 180,
  cleanupReserveMinutes: 60,
} as const;

export interface SandboxConfig {
  runId: string;
  apiBaseUrl: string;
  expectedRevision: string;
  /** Always 'real' when loaded from the environment; offline harness tests construct 'mock'. */
  expectedProviderMode: 'real' | 'mock';
  /** Approved 12-digit AWS account number. */
  awsAccountNumber: string;
  region: string;
  /** Console identifier (UUID) of the registered sandbox AWS account. */
  consoleAccountId: string;
  bucket: string;
  dataRoleArn: string;
  database: string;
  network: { vpcId: string; subnetIds: string[]; securityGroupIds: string[] };
  capacity: { baseCapacity: number; maxCapacity: number; usageLimitRpuHours: number };
  spendingLimitUsd: number;
  runDeadlineMs: number;
  cleanupReserveMs: number;
  cleanupOwner: string;
  inventoryDir: string;
  evidenceDir: string;
  /** rc_session cookie values. `restricted` must be a user without infrastructure permissions. */
  sessions: { admin: string; engineer: string; restricted: string };
  /** Base URL of the console UI used for Activity/Audit links in evidence. */
  consoleUrl?: string;
}

export type ConfigResult =
  | { status: 'READY'; config: SandboxConfig }
  | { status: 'SKIPPED'; reasons: string[] }
  | { status: 'BLOCKED'; reasons: string[] };

const csv = z
  .string()
  .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean));
const int = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

const schema = z
  .object({
    SANDBOX_API_URL: z.string().url(),
    SANDBOX_EXPECTED_REVISION: z.string().regex(/^[0-9a-f]{7,40}$/, 'must be a lowercase git commit SHA'),
    SANDBOX_AWS_ACCOUNT_ID: z.string().regex(/^\d{12}$/, 'must be a 12-digit AWS account number'),
    SANDBOX_REGION: z.string().regex(/^[a-z]{2}(-gov)?-[a-z]+-\d$/, 'must be an AWS region code'),
    SANDBOX_CONSOLE_ACCOUNT_ID: z.string().uuid(),
    SANDBOX_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, 'must be an S3 bucket name'),
    SANDBOX_DATA_ROLE_ARN: z.string().regex(/^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]{1,128}$/, 'must be an IAM role ARN'),
    SANDBOX_DATABASE: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/).default('warehouse'),
    SANDBOX_VPC_ID: z.string().regex(/^vpc-[0-9a-f]{8,17}$/),
    SANDBOX_SUBNET_IDS: csv.pipe(z.array(z.string().regex(/^subnet-[0-9a-f]{8,17}$/)).min(1)),
    SANDBOX_SECURITY_GROUP_IDS: csv.pipe(z.array(z.string().regex(/^sg-[0-9a-f]{8,17}$/)).min(1)),
    SANDBOX_BASE_CAPACITY: int(8, SANDBOX_CEILINGS.baseCapacity).default(8),
    SANDBOX_MAX_CAPACITY: int(8, SANDBOX_CEILINGS.maxCapacity).default(16),
    SANDBOX_USAGE_LIMIT_RPU_HOURS: int(1, SANDBOX_CEILINGS.usageLimitRpuHours).default(4),
    SANDBOX_BUDGET_APPROVED: z.literal('true', { errorMap: () => ({ message: 'an approved AWS budget is required (set to "true" once approved)' }) }),
    SANDBOX_SPENDING_LIMIT_USD: z.coerce.number().positive().max(1000),
    SANDBOX_RUN_DEADLINE_MINUTES: int(10, SANDBOX_CEILINGS.runDeadlineMinutes).default(90),
    SANDBOX_CLEANUP_RESERVE_MINUTES: int(10, SANDBOX_CEILINGS.cleanupReserveMinutes).default(30),
    SANDBOX_CLEANUP_OWNER: z.string().min(2).max(200),
    SANDBOX_INVENTORY_DIR: z.string().min(1),
    SANDBOX_EVIDENCE_DIR: z.string().min(1).default('test-results/sandbox'),
    SANDBOX_ADMIN_SESSION: z.string().min(16),
    SANDBOX_ENGINEER_SESSION: z.string().min(16),
    SANDBOX_RESTRICTED_SESSION: z.string().min(16),
    SANDBOX_RUN_ID: z.string().regex(/^[a-z0-9]{6,12}$/, 'must be 6-12 lowercase letters or digits').optional(),
    SANDBOX_CONSOLE_URL: z.string().url().optional(),
  })
  .superRefine((c, ctx) => {
    const url = new URL(c.SANDBOX_API_URL);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.protocol !== 'https:' && !local) ctx.addIssue({ code: 'custom', path: ['SANDBOX_API_URL'], message: 'must use https' });
    if (c.SANDBOX_DATA_ROLE_ARN.split(':')[4] !== c.SANDBOX_AWS_ACCOUNT_ID) {
      ctx.addIssue({ code: 'custom', path: ['SANDBOX_DATA_ROLE_ARN'], message: 'must belong to the approved account' });
    }
    if (c.SANDBOX_MAX_CAPACITY < c.SANDBOX_BASE_CAPACITY) ctx.addIssue({ code: 'custom', path: ['SANDBOX_MAX_CAPACITY'], message: 'must be at least the base capacity' });
    const sessions = [c.SANDBOX_ADMIN_SESSION, c.SANDBOX_ENGINEER_SESSION, c.SANDBOX_RESTRICTED_SESSION];
    if (new Set(sessions).size !== sessions.length) ctx.addIssue({ code: 'custom', path: ['SANDBOX_RESTRICTED_SESSION'], message: 'each identity needs its own session' });
  });

export const newRunId = () => randomBytes(5).toString('hex');

/**
 * Loads the sandbox configuration. Validation messages name the offending variable only; values
 * (which include session cookies) are never echoed.
 */
export function loadSandboxConfig(env: NodeJS.ProcessEnv = process.env): ConfigResult {
  if (env.SANDBOX_ENABLED !== 'true') return { status: 'SKIPPED', reasons: ['SANDBOX_ENABLED is not "true"; live AWS verification did not run.'] };
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    return { status: 'BLOCKED', reasons: parsed.error.issues.map((i) => `${i.path.join('.') || 'configuration'}: ${i.message}`) };
  }
  const c = parsed.data;
  return {
    status: 'READY',
    config: {
      runId: c.SANDBOX_RUN_ID ?? newRunId(),
      apiBaseUrl: c.SANDBOX_API_URL.replace(/\/$/, ''),
      expectedRevision: c.SANDBOX_EXPECTED_REVISION,
      expectedProviderMode: 'real',
      awsAccountNumber: c.SANDBOX_AWS_ACCOUNT_ID,
      region: c.SANDBOX_REGION,
      consoleAccountId: c.SANDBOX_CONSOLE_ACCOUNT_ID,
      bucket: c.SANDBOX_BUCKET,
      dataRoleArn: c.SANDBOX_DATA_ROLE_ARN,
      database: c.SANDBOX_DATABASE,
      network: { vpcId: c.SANDBOX_VPC_ID, subnetIds: c.SANDBOX_SUBNET_IDS, securityGroupIds: c.SANDBOX_SECURITY_GROUP_IDS },
      capacity: { baseCapacity: c.SANDBOX_BASE_CAPACITY, maxCapacity: c.SANDBOX_MAX_CAPACITY, usageLimitRpuHours: c.SANDBOX_USAGE_LIMIT_RPU_HOURS },
      spendingLimitUsd: c.SANDBOX_SPENDING_LIMIT_USD,
      runDeadlineMs: c.SANDBOX_RUN_DEADLINE_MINUTES * 60_000,
      cleanupReserveMs: c.SANDBOX_CLEANUP_RESERVE_MINUTES * 60_000,
      cleanupOwner: c.SANDBOX_CLEANUP_OWNER,
      inventoryDir: c.SANDBOX_INVENTORY_DIR,
      evidenceDir: c.SANDBOX_EVIDENCE_DIR,
      sessions: { admin: c.SANDBOX_ADMIN_SESSION, engineer: c.SANDBOX_ENGINEER_SESSION, restricted: c.SANDBOX_RESTRICTED_SESSION },
      consoleUrl: c.SANDBOX_CONSOLE_URL?.replace(/\/$/, ''),
    },
  };
}

/** Names of every resource a run may create; all derive from the run id so ownership is checkable. */
export interface RunNames {
  namespace: string;
  workgroup: string;
  snapshot: string;
  schema: string;
  table: string;
  objectPrefix: string;
  fixtureKey: string;
  decoyKey: string;
  exportPrefix: string;
  tagKey: string;
}

export const RUN_TAG_KEY = 'SandboxRun';

export function runNames(runId: string): RunNames {
  if (!/^[a-z0-9]{6,12}$/.test(runId)) throw new Error('invalid run id');
  const objectPrefix = `sandbox-verification/${runId}/`;
  return {
    namespace: `rcsbx-${runId}-ns`,
    workgroup: `rcsbx-${runId}-wg`,
    snapshot: `rcsbx-${runId}-snap`,
    schema: 'public',
    table: `sbx_orders_${runId}`,
    objectPrefix,
    fixtureKey: `${objectPrefix}input/orders.csv`,
    decoyKey: `${objectPrefix}input/orders.csv.decoy`,
    exportPrefix: `${objectPrefix}export/`,
    tagKey: RUN_TAG_KEY,
  };
}

/** Evidence-safe view: masks the account number and omits sessions and network identifiers. */
export function sanitizedScope(config: SandboxConfig) {
  return {
    account: `********${config.awsAccountNumber.slice(-4)}`,
    region: config.region,
    providerMode: config.expectedProviderMode,
    capacity: config.capacity,
    spendingLimitUsd: config.spendingLimitUsd,
    cleanupOwner: config.cleanupOwner,
  };
}
