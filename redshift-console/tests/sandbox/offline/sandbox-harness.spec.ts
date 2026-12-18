/**
 * Offline verification of the AWS sandbox harness (P0-19): the live driver runs over real HTTP
 * against the API with the mock provider and the embedded worker. Covers the full workflow,
 * fail-closed preflight (no mutations), throttling, duplicate delivery, expired sessions,
 * interrupted runners, unverifiable ownership and evidence redaction.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpResponse, idempotencyKey, Transport, fetchTransport } from '../client';
import { cleanupRun, reconcileOrphans } from '../cleanup';
import { runNames } from '../configuration';
import { writeEvidence } from '../evidence';
import { Inventory } from '../inventory';
import { realClock } from '../polling';
import { runPreflight } from '../preflight';
import { runWarehouseWorkflow, stepContext } from '../workflow';
import { provisioningRequestBody, submitOnce } from '../workflow-steps';
import { createOfflineEnv, OFFLINE_TIMEOUTS, OfflineEnv } from './offline-env';

let env: OfflineEnv;

beforeAll(async () => {
  env = await createOfflineEnv();
}, 60_000);
afterAll(() => env?.close());

const ctxFor = (config: ReturnType<OfflineEnv['config']>, budgetMs = 60_000) => stepContext(config, realClock, budgetMs, 'test', OFFLINE_TIMEOUTS);

describe('sandbox workflow (offline, mock provider over HTTP)', { timeout: 120_000 }, () => {
  it('passes preflight, MVP, AC-24 extension, cleanup and audit with verified absence', async () => {
    const config = env.config();
    const clients = env.clients(config);
    const inspector = env.inspector();
    const result = await runWarehouseWorkflow({ config, ...clients, inspector, timeouts: OFFLINE_TIMEOUTS });

    expect(result.preflight.checks.filter((c) => c.status !== 'PASSED')).toEqual([]);
    const notPassed = result.report.stages.filter((s) => s.outcome !== 'PASSED').map((s) => `${s.name}: ${s.outcome} ${s.detail}`);
    expect(notPassed).toEqual([]);
    expect(result.mvp.map((s) => s.name)).toEqual([
      'provision namespace and workgroup',
      'execute SELECT 1',
      'security: query results are isolated per user',
      'upload fixture and decoy CSV',
      'import exactly the selected CSV with COPY',
      'verify aggregate values',
    ]);
    expect(result.extension).toHaveLength(4);
    expect(result.security.length).toBeGreaterThanOrEqual(5);
    expect(result.cleanup?.status).toBe('CLEAN');
    expect(result.report.verdict).toBe('PASSED');
    expect(result.mvp[0].operationIds).toHaveLength(1);

    // Independent absence checks and a complete inventory.
    const names = runNames(config.runId);
    expect((await inspector.workgroup(names.workgroup)).exists).toBe(false);
    expect((await inspector.namespace(names.namespace)).exists).toBe(false);
    expect((await inspector.snapshot(names.snapshot)).exists).toBe(false);
    expect(await inspector.listObjectKeys(config.bucket, names.objectPrefix)).toEqual([]);
    const inventory = Inventory.open(config.inventoryDir, config.runId);
    expect(inventory.outstanding()).toEqual([]);
    expect(inventory.isFinished()).toBe(true);
    const kinds = new Set(inventory.resources().map((r) => r.kind));
    expect([...kinds].sort()).toEqual(['NAMESPACE', 'S3_OBJECT', 'SNAPSHOT', 'WORKGROUP']);

    // The decoy was uploaded but never loaded (count 100 already asserted); it was cleaned up.
    expect(inventory.resources().find((r) => r.name === names.decoyKey)?.state).toBe('CLEANED');

    // Evidence is written, sanitized and free of session values; app logs never carry them either.
    const files = writeEvidence(config.evidenceDir, result.report, Object.values(config.sessions));
    const evidence = readFileSync(files.json, 'utf8') + readFileSync(files.markdown, 'utf8') + readFileSync(inventory.file, 'utf8');
    for (const s of Object.values(config.sessions)) expect(evidence).not.toContain(s);
    expect(evidence).not.toMatch(/X-Amz-Signature=(?!\[REDACTED\])/);
    expect(evidence).not.toContain('SELECT COUNT');
    expect(readFileSync(files.markdown, 'utf8')).toContain('✅ PASSED');
    for (const s of Object.values(config.sessions)) expect(env.logs.join('\n')).not.toContain(s);
  });
});

describe('fail-closed preflight', { timeout: 120_000 }, () => {
  const expectNoMutations = async (overrides: Parameters<OfflineEnv['config']>[0], failedCheck: string) => {
    const config = env.config(overrides);
    const clients = env.clients(config);
    const before = await env.prisma.provisioningJob.count();
    const result = await runWarehouseWorkflow({ config, ...clients, inspector: env.inspector(), timeouts: OFFLINE_TIMEOUTS });
    expect(result.preflight.ok).toBe(false);
    expect(result.preflight.checks.find((c) => c.name === failedCheck)?.status).toBe('FAILED');
    expect(result.report.verdict).toBe('BLOCKED');
    expect(result.report.stages).toEqual([]);
    expect(clients.gate.unlocked).toBe(false);
    const mutations = clients.log.filter((e) => e.method !== 'GET' && !/\/(network|provisioning)\/validate$/.test(e.path));
    expect(mutations).toEqual([]);
    expect(await env.prisma.provisioningJob.count()).toBe(before);
    expect(Inventory.runIds(config.inventoryDir)).not.toContain(config.runId);
    return result;
  };

  it('blocks a wrong AWS account', async () => {
    await expectNoMutations({ awsAccountNumber: '999999999999' }, 'aws-credentials');
  });

  it('blocks a stale deployed revision', async () => {
    await expectNoMutations({ expectedRevision: '0123456789abcdef0123456789abcdef01234567' }, 'deployment');
  });

  it('blocks a mock provider when the real provider is required', async () => {
    await expectNoMutations({ expectedProviderMode: 'real' }, 'deployment');
  });

  it('blocks an expired or revoked session', async () => {
    const result = await expectNoMutations({ sessions: { ...env.sessions, engineer: 'expired-session-value-0000000000' } }, 'identities');
    expect(result.preflight.checks.find((c) => c.name === 'identities')?.detail).toMatch(/401/);
  });

  it('blocks identities with the wrong permissions', async () => {
    await expectNoMutations({ sessions: { ...env.sessions, restricted: env.sessions.engineer } }, 'identities');
  });

  it('blocks a spending limit below the worst-case cost', async () => {
    await expectNoMutations({ spendingLimitUsd: 0.01 }, 'capacity-and-names');
  });

  it('blocks an unapproved bucket', async () => {
    await expectNoMutations({ bucket: 'not-the-approved-bucket' }, 'bucket');
  });

  it('blocks while an earlier run still has outstanding resources', async () => {
    const leftover = env.config();
    Inventory.open(leftover.inventoryDir, leftover.runId).mark('OBSERVED', { kind: 'WORKGROUP', name: runNames(leftover.runId).workgroup });
    await expectNoMutations({}, 'no-unreconciled-runs');
    // Reconciliation finds it absent in AWS and closes it, unblocking later runs.
    const config = env.config();
    const clients = env.clients(config);
    await clients.admin.init();
    clients.gate.unlock('reconcile');
    const results = await reconcileOrphans({ inventoryDir: config.inventoryDir, depsFor: () => ({ admin: clients.admin, inspector: env.inspector(), ctx: ctxFor(config) }) });
    expect(results.find((r) => r.runId === leftover.runId)?.result.status).toBe('CLEAN');
  });

  it('blocks when the deployment reports a stalled background worker', async () => {
    // The endpoint's stall detection is covered in tests/integration/health.spec.ts; here the
    // preflight must refuse a STALLED report.
    const config = env.config();
    const base = fetchTransport();
    const transport: Transport = async (req) => {
      const res = await base(req);
      if (!req.url.endsWith('/health/ready')) return res;
      const body = JSON.parse(res.text);
      body.data.worker.status = 'STALLED';
      return { ...res, text: JSON.stringify(body) };
    };
    const clients = env.clients(config, { transport });
    const report = await runPreflight({ config, ...clients, inspector: env.inspector() });
    expect(report.checks.find((c) => c.name === 'deployment')).toMatchObject({ status: 'FAILED', detail: expect.stringMatching(/worker is STALLED/) });
    expect(clients.gate.unlocked).toBe(false);
  });
});

describe('failure recovery', { timeout: 120_000 }, () => {
  it('retries throttled reads with backoff', async () => {
    const config = env.config();
    let throttled = 0;
    const base = fetchTransport();
    const transport: Transport = async (req) => {
      if (req.method === 'GET' && req.url.endsWith('/health/ready') && throttled < 2) {
        throttled++;
        return { status: 429, headers: { 'retry-after': '0' }, text: JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'slow down', retryable: true } }) };
      }
      return base(req);
    };
    const clients = env.clients(config, { transport });
    const report = await runPreflight({ config, ...clients, inspector: env.inspector() });
    expect(throttled).toBe(2);
    expect(report.checks.find((c) => c.name === 'deployment')?.status).toBe('PASSED');
  });

  it('reconciles a duplicate delivery without creating a second operation', async () => {
    const config = env.config();
    const names = runNames(config.runId);
    let dropped = false;
    const base = fetchTransport();
    // The first provisioning POST reaches the server, but its response is lost.
    const transport: Transport = async (req): Promise<HttpResponse> => {
      const res = await base(req);
      if (!dropped && req.method === 'POST' && req.url.endsWith('/provisioning')) {
        dropped = true;
        throw new TypeError('socket hang up');
      }
      return res;
    };
    const clients = env.clients(config, { transport });
    const report = await runPreflight({ config, ...clients, inspector: env.inspector() });
    expect(report.ok).toBe(true);
    const ctx = ctxFor(config);
    const operationId = await submitOnce(clients.admin, ctx, { path: `${ctx.scope}/provisioning`, body: provisioningRequestBody(config, names), stage: 'provision', type: 'PROVISION_REDSHIFT', resourceName: names.workgroup, idempotent: true });
    expect(dropped).toBe(true);
    const jobs = await env.prisma.provisioningJob.findMany({ where: { accountId: config.consoleAccountId, resourceName: names.workgroup } });
    expect(jobs.map((j) => j.id)).toEqual([operationId]);
    expect(idempotencyKey(config.runId, 'provision')).toBe(idempotencyKey(config.runId, 'provision'));

    // Clean up through the normal path.
    const inventory = Inventory.open(config.inventoryDir, config.runId);
    inventory.mark('OBSERVED', { kind: 'NAMESPACE', name: names.namespace, operationId });
    inventory.mark('OBSERVED', { kind: 'WORKGROUP', name: names.workgroup, operationId });
    const cleanup = await cleanupRun({ admin: clients.admin, inspector: env.inspector(), inventory, ctx });
    expect(cleanup.status).toBe('CLEAN');
  });

  it('recovers an interrupted runner through the independent orphan reconciliation', async () => {
    const config = env.config();
    const names = runNames(config.runId);
    const first = env.clients(config);
    const interrupted = await runWarehouseWorkflow({ config, ...first, inspector: env.inspector(), timeouts: OFFLINE_TIMEOUTS, security: false, interruptAfter: 'provision-submitted' });
    expect(interrupted.preflight.ok).toBe(true);
    expect(interrupted.cleanup).toBeUndefined();
    expect(first.gate.unlocked).toBe(false);
    expect(interrupted.inventory!.isFinished()).toBe(false);
    expect(interrupted.inventory!.outstanding().map((r) => r.kind).sort()).toEqual(['NAMESPACE', 'WORKGROUP']);

    // A new "process" with only the durable inventory: waits for the in-flight creation, then removes it.
    const recovery = env.clients(config);
    await recovery.admin.init();
    recovery.gate.unlock('orphan reconciliation');
    const results = await reconcileOrphans({ inventoryDir: config.inventoryDir, depsFor: () => ({ admin: recovery.admin, inspector: env.inspector(), ctx: ctxFor(config) }) });
    const mine = results.find((r) => r.runId === config.runId)!;
    expect(mine.result.status).toBe('CLEAN');
    expect(mine.result.items.map((i) => i.outcome)).toEqual(['REMOVED', 'REMOVED']);
    expect((await env.inspector().workgroup(names.workgroup)).exists).toBe(false);
    expect((await env.inspector().namespace(names.namespace)).exists).toBe(false);
    const reopened = Inventory.open(config.inventoryDir, config.runId);
    expect(reopened.outstanding()).toEqual([]);
    expect(reopened.isFinished()).toBe(true);
  });

  it('escalates instead of deleting resources whose ownership cannot be verified', async () => {
    const config = env.config();
    const clients = env.clients(config);
    await clients.admin.init();
    clients.gate.unlock('cleanup');
    const inventory = Inventory.open(config.inventoryDir, config.runId);
    // A pre-existing shared workgroup and an object outside the run prefix were (wrongly) recorded.
    inventory.mark('OBSERVED', { kind: 'WORKGROUP', name: 'analytics-workgroup' });
    inventory.mark('OBSERVED', { kind: 'S3_OBJECT', bucket: config.bucket, name: 'samples/orders.csv' });
    const result = await cleanupRun({ admin: clients.admin, inspector: env.inspector(), inventory, ctx: ctxFor(config) });
    expect(result.status).toBe('RESIDUAL');
    expect(result.items.map((i) => i.outcome)).toEqual(['ESCALATED', 'ESCALATED']);
    expect((await env.inspector().workgroup('analytics-workgroup')).exists).toBe(true);
    expect(await env.inspector().listObjectKeys(config.bucket, 'samples/orders.csv')).toContain('samples/orders.csv');
    expect(inventory.outstanding().map((r) => r.state)).toEqual(['ESCALATED', 'ESCALATED']);
    // Escalated resources keep later runs blocked until a person resolves them.
    const blocked = await runPreflight({ config: env.config(), ...env.clients(env.config()), inspector: env.inspector() });
    expect(blocked.checks.find((c) => c.name === 'no-unreconciled-runs')?.status).toBe('FAILED');
    // Resolve for the remaining tests (the operator would do this after review).
    inventory.mark('CLEANED', { kind: 'WORKGROUP', name: 'analytics-workgroup' }, 'shared resource; not run-owned');
    inventory.mark('CLEANED', { kind: 'S3_OBJECT', bucket: config.bucket, name: 'samples/orders.csv' }, 'shared resource; not run-owned');
  });
});
