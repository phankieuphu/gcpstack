import { describe, expect, it } from 'vitest';
import { loadSandboxConfig, runNames, sanitizedScope, SANDBOX_CEILINGS } from '../configuration';
import { revisionsMatch } from '../preflight';

const valid: Record<string, string> = {
  SANDBOX_ENABLED: 'true',
  SANDBOX_API_URL: 'https://console.sandbox.example.test',
  SANDBOX_EXPECTED_REVISION: '27004f4abcdef0123456789abcdef0123456789a',
  SANDBOX_AWS_ACCOUNT_ID: '210987654321',
  SANDBOX_REGION: 'us-east-1',
  SANDBOX_CONSOLE_ACCOUNT_ID: '0f8fad5b-d9cb-469f-a165-70867728950e',
  SANDBOX_BUCKET: 'rc-sandbox-verification',
  SANDBOX_DATA_ROLE_ARN: 'arn:aws:iam::210987654321:role/SandboxRedshiftData',
  SANDBOX_VPC_ID: 'vpc-0123456789abcdef0',
  SANDBOX_SUBNET_IDS: 'subnet-0123456789abcdef0, subnet-0123456789abcdef1,subnet-0123456789abcdef2',
  SANDBOX_SECURITY_GROUP_IDS: 'sg-0123456789abcdef0',
  SANDBOX_BUDGET_APPROVED: 'true',
  SANDBOX_SPENDING_LIMIT_USD: '50',
  SANDBOX_CLEANUP_OWNER: 'platform-oncall',
  SANDBOX_INVENTORY_DIR: '/var/lib/sandbox-inventory',
  SANDBOX_ADMIN_SESSION: 'admin-session-value-0000000000000',
  SANDBOX_ENGINEER_SESSION: 'engineer-session-value-00000000000',
  SANDBOX_RESTRICTED_SESSION: 'restricted-session-value-000000000',
};

describe('sandbox configuration', () => {
  it('is SKIPPED (never READY) without the explicit opt-in', () => {
    expect(loadSandboxConfig({}).status).toBe('SKIPPED');
    expect(loadSandboxConfig({ ...valid, SANDBOX_ENABLED: '1' }).status).toBe('SKIPPED');
  });

  it('loads a complete configuration with safe defaults', () => {
    const r = loadSandboxConfig(valid);
    expect(r.status).toBe('READY');
    if (r.status !== 'READY') return;
    expect(r.config).toMatchObject({
      expectedProviderMode: 'real',
      network: { subnetIds: ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1', 'subnet-0123456789abcdef2'] },
      capacity: { baseCapacity: 8, maxCapacity: 16, usageLimitRpuHours: 4 },
      runDeadlineMs: 90 * 60_000,
      cleanupReserveMs: 30 * 60_000,
    });
    expect(r.config.runId).toMatch(/^[a-z0-9]{6,12}$/);
  });

  it.each([
    ['SANDBOX_BUDGET_APPROVED', { SANDBOX_BUDGET_APPROVED: 'false' }],
    ['SANDBOX_SPENDING_LIMIT_USD', { SANDBOX_SPENDING_LIMIT_USD: undefined }],
    ['SANDBOX_CLEANUP_OWNER', { SANDBOX_CLEANUP_OWNER: undefined }],
    ['SANDBOX_AWS_ACCOUNT_ID', { SANDBOX_AWS_ACCOUNT_ID: '1234' }],
    ['SANDBOX_DATA_ROLE_ARN', { SANDBOX_DATA_ROLE_ARN: 'arn:aws:iam::111111111111:role/Other' }],
    ['SANDBOX_API_URL', { SANDBOX_API_URL: 'http://console.sandbox.example.test' }],
    ['SANDBOX_BASE_CAPACITY', { SANDBOX_BASE_CAPACITY: String(SANDBOX_CEILINGS.baseCapacity + 8) }],
    ['SANDBOX_MAX_CAPACITY', { SANDBOX_BASE_CAPACITY: '16', SANDBOX_MAX_CAPACITY: '8' }],
    ['SANDBOX_USAGE_LIMIT_RPU_HOURS', { SANDBOX_USAGE_LIMIT_RPU_HOURS: '1000' }],
    ['SANDBOX_RUN_DEADLINE_MINUTES', { SANDBOX_RUN_DEADLINE_MINUTES: '600' }],
    ['SANDBOX_RESTRICTED_SESSION', { SANDBOX_RESTRICTED_SESSION: valid.SANDBOX_ADMIN_SESSION }],
    ['SANDBOX_SUBNET_IDS', { SANDBOX_SUBNET_IDS: '' }],
  ])('is BLOCKED when %s is missing or unsafe', (field, patch) => {
    const env = { ...valid, ...patch } as Record<string, string | undefined>;
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete env[k];
    const r = loadSandboxConfig(env as NodeJS.ProcessEnv);
    expect(r.status).toBe('BLOCKED');
    if (r.status === 'BLOCKED') expect(r.reasons.join('\n')).toContain(field);
  });

  it('never echoes session values in validation messages', () => {
    const r = loadSandboxConfig({ ...valid, SANDBOX_ENGINEER_SESSION: valid.SANDBOX_ADMIN_SESSION, SANDBOX_RESTRICTED_SESSION: 'short' });
    expect(r.status).toBe('BLOCKED');
    if (r.status === 'BLOCKED') expect(r.reasons.join('\n')).not.toMatch(/session-value|short/);
  });

  it('allows plain http only for a local API', () => {
    expect(loadSandboxConfig({ ...valid, SANDBOX_API_URL: 'http://127.0.0.1:3000' }).status).toBe('READY');
  });

  it('derives every resource name from the run id and masks the account in evidence', () => {
    const n = runNames('ab12cd34');
    for (const v of [n.namespace, n.workgroup, n.snapshot, n.table, n.objectPrefix, n.fixtureKey, n.decoyKey, n.exportPrefix]) expect(v).toContain('ab12cd34');
    expect(n.decoyKey.startsWith(n.fixtureKey)).toBe(true);
    expect(() => runNames('../etc')).toThrow();
    const r = loadSandboxConfig(valid);
    if (r.status !== 'READY') throw new Error('expected READY');
    expect(JSON.stringify(sanitizedScope(r.config))).not.toContain('210987654321');
    expect(sanitizedScope(r.config).account).toBe('********4321');
  });

  it('matches deployed revisions by SHA prefix only', () => {
    expect(revisionsMatch('27004f4abcdef', '27004f4')).toBe(true);
    expect(revisionsMatch('27004f4', '27004f4abcdef0')).toBe(true);
    expect(revisionsMatch('27004f4', '27004f5')).toBe(false);
    expect(revisionsMatch('27004f4', 'unknown')).toBe(false);
    expect(revisionsMatch('270', '270')).toBe(false);
  });
});
