import { JobRunner } from '@redshift-console/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { provisioningPolicyFrom } from '../../apps/api/src/app.module';
import { Client, createHarness, Harness, provisioningBody } from './harness';

let h: Harness;
let admin: Client;

beforeAll(async () => {
  h = await createHarness();
  admin = await h.login('admin');
});
afterAll(() => h.close());

const key = () => `key-${Math.random().toString(36).slice(2)}-${Date.now()}`;

describe('Redshift inventory', () => {
  it('lists namespaces and workgroups with normalized status, observedAt and contract fields', async () => {
    const { scope } = await h.registerAccount(admin);
    const wg = await admin.get(`${scope}/workgroups?limit=25&sort=name&order=asc`).expect(200);
    expect(wg.body.meta.observedAt).toBeDefined();
    expect(wg.body.data[0]).toMatchObject({ name: 'analytics-workgroup', namespaceName: 'analytics', status: 'AVAILABLE', awsStatus: 'AVAILABLE', baseCapacity: 32, maxCapacity: 128, publiclyAccessible: false });
    const ns = await admin.get(`${scope}/namespaces/analytics`).expect(200);
    expect(ns.body.data).toMatchObject({ name: 'analytics', databaseName: 'warehouse', encryptionMode: 'AWS_MANAGED', tags: { Environment: 'development' } });
    const ep = await admin.get(`${scope}/workgroups/analytics-workgroup/endpoint`).expect(200);
    expect(ep.body.data.jdbcUrl).toMatch(/^jdbc:redshift:\/\/analytics-workgroup\..+:5439\/warehouse$/);
    await admin.get(`${scope}/workgroups/does-not-exist`).expect(404);
    await admin.get(`${scope}/workgroups/Bad_Name`).expect(400);
  });

  it('searches, filters by status/tag, sorts globally and paginates with opaque cursors', async () => {
    const { scope, accountNumber } = await h.registerAccount(admin);
    const ctx = { accountNumber, region: 'us-east-1', roleArn: `arn:aws:iam::${accountNumber}:role/ConsoleRole`, requestId: 't' };
    for (const n of ['zeta', 'alpha', 'mid']) {
      await h.provider.redshift.createNamespace(ctx, { name: `ns-${n}`, databaseName: 'dev', manageAdminPassword: true, iamRoles: [], logExports: [], tags: { team: n === 'mid' ? 'x' : 'y' } });
    }
    const p1 = await admin.get(`${scope}/namespaces?limit=2&sort=name&order=desc`).expect(200);
    expect(p1.body.data.map((n: { name: string }) => n.name)).toEqual(['ns-zeta', 'ns-mid']);
    const p2 = await admin.get(`${scope}/namespaces?limit=2&sort=name&order=desc&cursor=${p1.body.meta.nextCursor}`).expect(200);
    expect(p2.body.data.map((n: { name: string }) => n.name)).toEqual(['ns-alpha', 'analytics']);
    expect(p2.body.meta.nextCursor).toBeUndefined();
    const bad = await admin.get(`${scope}/namespaces?limit=2&search=x&cursor=${p1.body.meta.nextCursor}`).expect(400);
    expect(bad.body.error.code).toBe('CURSOR_INVALID');
    const tagged = await admin.get(`${scope}/namespaces?tagKey=team&tagValue=x`).expect(200);
    expect(tagged.body.data.map((n: { name: string }) => n.name)).toEqual(['ns-mid']);
    const searched = await admin.get(`${scope}/namespaces?search=ALP`).expect(200);
    expect(searched.body.data).toHaveLength(1);
  });

  it('validates workgroup creation (network, capacity policy, cost acknowledgement)', async () => {
    const { scope } = await h.registerAccount(admin);
    const res = await admin
      .post(`${scope}/workgroups`, {
        name: 'new-wg',
        namespaceName: 'analytics',
        baseCapacity: 512,
        subnetIds: ['subnet-0123456789abcdef0', 'subnet-0fedcba98765432a0'],
        securityGroupIds: ['sg-0123456789abcdef0'],
        costAcknowledged: false,
      })
      .expect(422);
    const codes = res.body.error.fieldErrors.map((f: { code: string }) => f.code);
    expect(codes).toEqual(expect.arrayContaining(['CAPACITY_EXCEEDS_POLICY', 'COST_ACKNOWLEDGEMENT_REQUIRED', 'SUBNET_VPC_MISMATCH', 'NAMESPACE_HAS_WORKGROUP']));
    await admin.post(`${scope}/workgroups`, { name: 'x' }).expect(400);
  });

  it('creates a namespace and manages usage limits', async () => {
    const { scope, accountNumber } = await h.registerAccount(admin);
    const ns = await admin.post(`${scope}/namespaces`, { name: 'reporting', databaseName: 'reports', adminUsername: 'report_admin', credentialMode: 'AWS_MANAGED', iamRoleArns: [`arn:aws:iam::${accountNumber}:role/RedshiftDataRole`] }).expect(201);
    expect(ns.body.data).toMatchObject({ name: 'reporting', status: 'MODIFYING' });
    await admin.post(`${scope}/namespaces`, { name: 'reporting', databaseName: 'reports', adminUsername: 'report_admin', credentialMode: 'AWS_MANAGED' }).expect(422);
    const wg = (await admin.get(`${scope}/workgroups/analytics-workgroup`)).body.data;
    const limit = await admin.post(`${scope}/usage-limits`, { resourceArn: wg.workgroupArn, usageType: 'serverless-compute', amount: 200, period: 'monthly', breachAction: 'emit-metric' }).expect(201);
    const listed = await admin.get(`${scope}/usage-limits?workgroupName=analytics-workgroup`).expect(200);
    expect(listed.body.data).toHaveLength(1);
    await admin.patch(`${scope}/usage-limits/${limit.body.data.id}`, { amount: 300 }).expect(200);
    await admin.del(`${scope}/usage-limits/${limit.body.data.id}`).expect(204);
  });

  it('serves a dashboard summary', async () => {
    const { scope } = await h.registerAccount(admin);
    const res = await admin.get(`${scope}/dashboard`).expect(200);
    expect(res.body.data).toMatchObject({ namespaceCount: 1, workgroupCount: 1, totalBaseCapacityRpu: 32, healthStatus: 'HEALTHY' });
  });
});

describe('coordinated provisioning', () => {
  it('validates the wizard configuration without side effects', async () => {
    const { scope, accountNumber } = await h.registerAccount(admin);
    const ok = await admin.post(`${scope}/provisioning/validate`, provisioningBody(accountNumber)).expect(200);
    expect(ok.body.data).toMatchObject({ valid: true, errors: [], estimatedHourlyCost: { minAmount: '12.00', maxAmount: '48.00', currency: 'USD' } });
    const bad = await admin.post(`${scope}/provisioning/validate`, provisioningBody(accountNumber, { network: { ...provisioningBody(accountNumber).network, subnetIds: ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1', 'subnet-0fedcba98765432a0'] } })).expect(200);
    expect(bad.body.data.valid).toBe(false);
  });

  it('requires an Idempotency-Key and rejects invalid configurations with 422 field errors', async () => {
    const { scope, accountNumber } = await h.registerAccount(admin);
    await admin.post(`${scope}/provisioning`, provisioningBody(accountNumber)).expect(400);
    const net = provisioningBody(accountNumber, { network: { ...provisioningBody(accountNumber).network, subnetIds: ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1', 'subnet-0fedcba98765432a0'] } });
    const res = await admin.post(`${scope}/provisioning`, net, { 'Idempotency-Key': key() }).expect(422);
    expect(res.body.error.code).toBe('NETWORK_CONFIGURATION_INVALID');
    expect(res.body.error.fieldErrors).toContainEqual({ field: 'network.subnetIds', code: 'SUBNET_VPC_MISMATCH', message: 'Select subnets belonging to the selected VPC.' });
    const cost = await admin.post(`${scope}/provisioning`, provisioningBody(accountNumber, { costAcknowledged: false }), { 'Idempotency-Key': key() }).expect(422);
    expect(cost.body.error.code).toBe('COST_ACKNOWLEDGEMENT_REQUIRED');
  });

  it('provisions namespace and workgroup end to end, deduplicating retried submissions', async () => {
    const { scope, accountNumber } = await h.registerAccount(admin);
    const k = key();
    const body = provisioningBody(accountNumber);
    const first = await admin.post(`${scope}/provisioning`, body, { 'Idempotency-Key': k }).expect(202);
    expect(first.body.data).toMatchObject({ status: 'PENDING', type: 'PROVISION_REDSHIFT' });
    const replay = await admin.post(`${scope}/provisioning`, body, { 'Idempotency-Key': k }).expect(202);
    expect(replay.body.data.operationId).toBe(first.body.data.operationId);
    expect(replay.headers['idempotent-replayed']).toBe('true');
    const mismatch = await admin.post(`${scope}/provisioning`, { ...body, tags: { Other: 'x' } }, { 'Idempotency-Key': k }).expect(409);
    expect(mismatch.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const dup = await admin.post(`${scope}/provisioning`, body, { 'Idempotency-Key': key() }).expect(409);
    expect(dup.body.error.operationId).toBe(first.body.data.operationId);

    const opId = first.body.data.operationId;
    const result = await h.runJob(opId);
    expect(result.status).toBe('SUCCEEDED');
    const op = await admin.get(`${scope}/operations/${opId}`).expect(200);
    expect(op.body.data.steps.map((s: { name: string; status: string }) => `${s.name}:${s.status}`)).toEqual([
      'VALIDATE_CONFIGURATION:SUCCEEDED',
      'CREATE_NAMESPACE:SUCCEEDED',
      'WAIT_NAMESPACE_AVAILABLE:SUCCEEDED',
      'CREATE_WORKGROUP:SUCCEEDED',
      'WAIT_WORKGROUP_AVAILABLE:SUCCEEDED',
      'APPLY_SETTINGS:SUCCEEDED',
      'VERIFY_CONFIGURATION:SUCCEEDED',
      'PUBLISH_ENDPOINT:SUCCEEDED',
    ]);
    expect(op.body.data.result.endpoint.jdbcUrl).toContain('sales-workgroup');
    expect(op.body.data.completedResources.map((r: { type: string }) => r.type)).toEqual(['NAMESPACE', 'WORKGROUP']);
    const wg = await admin.get(`${scope}/workgroups/sales-workgroup`).expect(200);
    expect(wg.body.data.tags).toMatchObject({ ManagedBy: 'redshift-console', OperationId: opId, Project: 'analytics' });
    const limits = await admin.get(`${scope}/usage-limits?workgroupName=sales-workgroup`).expect(200);
    expect(limits.body.data[0]).toMatchObject({ amount: 100, period: 'monthly' });
    const audit = await h.prisma.auditLog.findMany({ where: { operationId: opId }, orderBy: { createdAt: 'asc' } });
    expect(audit.map((a) => a.action)).toEqual(['PROVISIONING_REQUESTED', 'OPERATION_SUCCEEDED']);
    const refs = await h.prisma.resourceReference.findMany({ where: { createdByJobId: opId } });
    expect(refs.map((r) => r.resourceType).sort()).toEqual(['NAMESPACE', 'WORKGROUP']);
    const outbox = await h.prisma.outboxEvent.findMany({ where: { aggregateId: opId } });
    expect(outbox).toHaveLength(1);
  });

  it('backs off on AWS throttling and resumes from the checkpoint', async () => {
    const { scope, accountNumber } = await h.registerAccount(admin);
    const res = await admin.post(`${scope}/provisioning`, provisioningBody(accountNumber, { workgroup: { name: 'throttled-wg', baseCapacity: 8 }, namespace: { ...provisioningBody(accountNumber).namespace, name: 'throttled' } }), { 'Idempotency-Key': key() }).expect(202);
    const id = res.body.data.operationId;
    h.provider.injectFault('redshift:CreateWorkgroup', 'THROTTLED', 2);
    let outcome = '';
    for (let i = 0; i < 20 && outcome !== 'retry_wait'; i++) outcome = await h.runner.processJob(id, { force: true });
    const waiting = await h.prisma.provisioningJob.findUniqueOrThrow({ where: { id } });
    expect(waiting).toMatchObject({ status: 'RETRY_WAIT', attempts: 1 });
    expect(waiting.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    // Not due yet: a non-forced poll must not run it.
    expect(await h.runner.processJob(id)).toBe('skipped');
    expect((await h.runJob(id)).status).toBe('SUCCEEDED');
    const steps = await h.prisma.jobStep.findMany({ where: { jobId: id } });
    expect(steps.find((s) => s.stepKey === 'CREATE_NAMESPACE')!.attempts).toBe(1); // completed step not repeated
    expect(steps.find((s) => s.stepKey === 'CREATE_WORKGROUP')!.attempts).toBe(3);
  });

  it('reports partial failures, keeps created resources and supports retry with reconciliation', async () => {
    const { scope, accountNumber } = await h.registerAccount(admin);
    const body = provisioningBody(accountNumber, { workgroup: { name: 'partial-wg', baseCapacity: 8 }, namespace: { ...provisioningBody(accountNumber).namespace, name: 'partial' } });
    const res = await admin.post(`${scope}/provisioning`, body, { 'Idempotency-Key': key() }).expect(202);
    const id = res.body.data.operationId;
    h.provider.injectFault('redshift:CreateWorkgroup', 'QUOTA_EXCEEDED', 1, 'Workgroup quota exceeded');
    expect((await h.runJob(id)).status).toBe('PARTIALLY_FAILED');
    const op = (await admin.get(`${scope}/operations/${id}`).expect(200)).body.data;
    expect(op).toMatchObject({ status: 'PARTIALLY_FAILED', errorCode: 'AWS_QUOTA_EXCEEDED', canRetry: true, completedResources: [{ type: 'NAMESPACE', name: 'partial' }] });
    // The namespace created before the failure is preserved (no automatic rollback).
    await admin.get(`${scope}/namespaces/partial`).expect(200);
    const viewer = await h.login('viewer');
    await viewer.post(`${scope}/operations/${id}/retry`).expect(403);
    const retry = await admin.post(`${scope}/operations/${id}/retry`).expect(202);
    expect(retry.body.data.status).toBe('PENDING');
    expect((await h.runJob(id)).status).toBe('SUCCEEDED');
    const steps = await h.prisma.jobStep.findMany({ where: { jobId: id } });
    expect(steps.find((s) => s.stepKey === 'CREATE_NAMESPACE')!.attempts).toBe(1);
    await admin.post(`${scope}/operations/${id}/retry`).expect(409);
  });

  it('fails fast and non-retryably when AWS state invalidates the request after submission', async () => {
    const { scope, accountNumber } = await h.registerAccount(admin);
    const body = provisioningBody(accountNumber, { workgroup: { name: 'race-wg', baseCapacity: 8 }, namespace: { ...provisioningBody(accountNumber).namespace, name: 'race' } });
    const res = await admin.post(`${scope}/provisioning`, body, { 'Idempotency-Key': key() }).expect(202);
    await h.provider.redshift.createNamespace({ accountNumber, region: 'us-east-1', roleArn: `arn:aws:iam::${accountNumber}:role/ConsoleRole`, requestId: 'x' }, { name: 'race', databaseName: 'dev', manageAdminPassword: true, iamRoles: [], logExports: [], tags: {} });
    const result = await h.runJob(res.body.data.operationId);
    expect(result).toMatchObject({ status: 'FAILED', errorCode: 'PROVISIONING_CONFIGURATION_INVALID' });
    const op = (await admin.get(`${scope}/operations/${res.body.data.operationId}`)).body.data;
    expect(op.canRetry).toBe(false);
  });

  it('is safe under duplicate delivery and recovers jobs from crashed workers', async () => {
    const { scope, accountNumber } = await h.registerAccount(admin);
    const res = await admin.post(`${scope}/provisioning`, provisioningBody(accountNumber, { workgroup: { name: 'dup-wg', baseCapacity: 8 }, namespace: { ...provisioningBody(accountNumber).namespace, name: 'dup' } }), { 'Idempotency-Key': key() }).expect(202);
    const id = res.body.data.operationId;
    const other = new JobRunner({ prisma: h.prisma, provider: h.provider, cipher: h.cipher, provisioningPolicy: provisioningPolicyFrom(h.config), workerId: 'other-worker' });
    // Two deliveries of the same message processed concurrently: only one worker holds the lease.
    const outcomes = await Promise.all([h.runner.processJob(id, { force: true }), other.processJob(id, { force: true })]);
    expect(outcomes.filter((o) => o === 'skipped').length).toBeGreaterThanOrEqual(1);
    // Simulate a crash: a worker holds an unexpired lease and disappears.
    await h.prisma.provisioningJob.update({ where: { id }, data: { lockedBy: 'crashed-worker', lockedUntil: new Date(Date.now() + 60_000), status: 'RUNNING', nextAttemptAt: new Date() } });
    expect(await other.processJob(id, { force: true })).toBe('skipped');
    await h.prisma.provisioningJob.update({ where: { id }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    expect(await other.findDueJobs(100)).toContain(id);
    expect((await other.runToCompletion(id)).status).toBe('SUCCEEDED');
    const namespaces = (await h.provider.redshift.listNamespaces({ accountNumber, region: 'us-east-1', roleArn: `arn:aws:iam::${accountNumber}:role/ConsoleRole`, requestId: 'x' })).items.filter((n) => n.name === 'dup');
    expect(namespaces).toHaveLength(1);
  });
});

describe('confirmed resource deletion', () => {
  it('requires a reviewed, user-bound, single-use confirmation and deletes workgroup then namespace', async () => {
    const { scope, id: accountId } = await h.registerAccount(admin);
    const missing = await admin.del(`${scope}/workgroups/analytics-workgroup`).expect(412);
    expect(missing.body.error.code).toBe('CONFIRMATION_REQUIRED');
    // Namespace deletion is blocked while a dependent workgroup exists.
    const blocked = await admin.post(`${scope}/confirmations`, { action: 'DELETE_NAMESPACE', resourceType: 'NAMESPACE', resourceName: 'analytics' }).expect(409);
    expect(blocked.body.error.code).toBe('DEPENDENT_RESOURCES_EXIST');
    await admin.post(`${scope}/confirmations`, { action: 'DELETE_WORKGROUP', resourceName: 'analytics-workgroup', confirmationText: 'analytics' }).expect(400);
    const conf = await admin.post(`${scope}/confirmations`, { action: 'DELETE_WORKGROUP', resourceType: 'WORKGROUP', resourceName: 'analytics-workgroup' }).expect(201);
    expect(conf.body.data.impactSummary[0]).toMatch(/will be deleted/);
    // Another user cannot use it.
    const operator = await h.login('operator');
    const foreign = await operator.del(`${scope}/workgroups/analytics-workgroup`, undefined, { 'X-Confirmation-Id': conf.body.data.confirmationId }).expect(412);
    expect(foreign.body.error.code).toBe('CONFIRMATION_INVALID');
    const del = await admin.del(`${scope}/workgroups/analytics-workgroup`, undefined, { 'X-Confirmation-Id': conf.body.data.confirmationId }).expect(202);
    expect(del.body.data.type).toBe('DELETE_WORKGROUP');
    await admin.del(`${scope}/workgroups/analytics-workgroup`, undefined, { 'X-Confirmation-Id': conf.body.data.confirmationId }).expect(409); // in progress
    expect((await h.runJob(del.body.data.operationId)).status).toBe('SUCCEEDED');
    await admin.get(`${scope}/workgroups/analytics-workgroup`).expect(404);

    const nsConf = await admin.post(`${scope}/confirmations`, { action: 'DELETE_NAMESPACE', resourceName: 'analytics', createFinalSnapshot: true, finalSnapshotName: 'analytics-final' }).expect(201);
    expect(nsConf.body.data.impactSummary.join(' ')).toContain('analytics-final');
    const nsDel = await admin.del(`${scope}/namespaces/analytics?confirmationId=${nsConf.body.data.confirmationId}`).expect(202);
    expect((await h.runJob(nsDel.body.data.operationId)).status).toBe('SUCCEEDED');
    await admin.get(`${scope}/namespaces/analytics`).expect(404);
    const snaps = await admin.get(`${scope}/snapshots?namespaceName=analytics`).expect(200);
    expect(snaps.body.data.map((s: { name: string }) => s.name)).toContain('analytics-final');
    const actions = (await h.prisma.auditLog.findMany({ where: { accountId, action: { in: ['CONFIRMATION_ISSUED', 'WORKGROUP_DELETE_REQUESTED', 'NAMESPACE_DELETE_REQUESTED', 'OPERATION_SUCCEEDED'] } } })).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['CONFIRMATION_ISSUED', 'WORKGROUP_DELETE_REQUESTED', 'NAMESPACE_DELETE_REQUESTED', 'OPERATION_SUCCEEDED']));
  });

  it('rejects stale and expired confirmations', async () => {
    const { scope, accountNumber } = await h.registerAccount(admin);
    const conf = await admin.post(`${scope}/confirmations`, { action: 'DELETE_WORKGROUP', resourceName: 'analytics-workgroup' }).expect(201);
    // The workgroup changes externally after review.
    const ctx = { accountNumber, region: 'us-east-1', roleArn: `arn:aws:iam::${accountNumber}:role/ConsoleRole`, requestId: 'x' };
    await h.provider.redshift.updateWorkgroup(ctx, 'analytics-workgroup', { baseCapacity: 64 });
    h.provider.settle(accountNumber, 'us-east-1');
    const stale = await admin.del(`${scope}/workgroups/analytics-workgroup`, undefined, { 'X-Confirmation-Id': conf.body.data.confirmationId }).expect(412);
    expect(stale.body.error.code).toBe('STALE_CONFIGURATION');
    const conf2 = await admin.post(`${scope}/confirmations`, { action: 'DELETE_WORKGROUP', resourceName: 'analytics-workgroup' }).expect(201);
    await h.prisma.$executeRaw`UPDATE confirmations SET created_at = now() - interval '1 hour', expires_at = now() - interval '1 second' WHERE id = ${conf2.body.data.confirmationId}::uuid`;
    const expired = await admin.del(`${scope}/workgroups/analytics-workgroup`, undefined, { 'X-Confirmation-Id': conf2.body.data.confirmationId }).expect(412);
    expect(expired.body.error.message).toMatch(/expired/);
    const viewer = await h.login('viewer');
    await viewer.post(`${scope}/confirmations`, { action: 'DELETE_WORKGROUP', resourceName: 'analytics-workgroup' }).expect(403);
  });

  it('manages snapshots and restores through a confirmed background operation', async () => {
    const { scope } = await h.registerAccount(admin);
    const snap = await admin.post(`${scope}/snapshots`, { name: 'manual-1', namespaceName: 'analytics', retentionPeriodDays: 7 }).expect(201);
    expect(snap.body.data).toMatchObject({ name: 'manual-1', status: 'CREATING' });
    const rps = await admin.get(`${scope}/recovery-points?namespaceName=analytics`).expect(200);
    expect(rps.body.data).toHaveLength(1);
    await admin.post(`${scope}/restorations`, { sourceType: 'SNAPSHOT', sourceId: 'analytics-initial', targetNamespaceName: 'analytics', workgroupName: 'analytics-workgroup' }).expect(412);
    const conf = await admin.post(`${scope}/confirmations`, { action: 'RESTORE_NAMESPACE', resourceName: 'analytics', sourceType: 'SNAPSHOT', sourceId: 'analytics-initial' }).expect(201);
    await admin.post(`${scope}/restorations`, { sourceType: 'SNAPSHOT', sourceId: 'manual-1', targetNamespaceName: 'analytics', workgroupName: 'analytics-workgroup', confirmationId: conf.body.data.confirmationId }).expect(412);
    const restore = await admin.post(`${scope}/restorations`, { sourceType: 'SNAPSHOT', sourceId: 'analytics-initial', targetNamespaceName: 'analytics', workgroupName: 'analytics-workgroup', confirmationId: conf.body.data.confirmationId }).expect(202);
    expect((await h.runJob(restore.body.data.operationId)).status).toBe('SUCCEEDED');
    const delConf = await admin.post(`${scope}/confirmations`, { action: 'DELETE_SNAPSHOT', resourceName: 'manual-1' }).expect(201);
    await admin.del(`${scope}/snapshots/manual-1`, undefined, { 'X-Confirmation-Id': delConf.body.data.confirmationId }).expect(204);
  });

  it('lists operations with keyset pagination', async () => {
    const { scope, accountNumber } = await h.registerAccount(admin);
    for (const n of ['a1', 'a2', 'a3']) {
      await admin.post(`${scope}/provisioning`, provisioningBody(accountNumber, { workgroup: { name: `wg-${n}`, baseCapacity: 8 }, namespace: { ...provisioningBody(accountNumber).namespace, name: `ns-${n}` } }), { 'Idempotency-Key': key() }).expect(202);
    }
    const p1 = await admin.get(`${scope}/operations?limit=2`).expect(200);
    expect(p1.body.data).toHaveLength(2);
    const p2 = await admin.get(`${scope}/operations?limit=2&cursor=${p1.body.meta.nextCursor}`).expect(200);
    expect(p2.body.data).toHaveLength(1);
    expect(new Set([...p1.body.data, ...p2.body.data].map((o: { id: string }) => o.id)).size).toBe(3);
    await admin.get(`${scope}/operations/00000000-0000-4000-8000-000000000000`).expect(404);
  });
});


describe('inventory bound (INVENTORY_LIMIT)', () => {
  it('flags truncated inventories instead of silently presenting partial results as complete', async () => {
    const small = await createHarness({ INVENTORY_LIMIT: '10' });
    try {
      const a = await small.login('admin');
      const { scope, accountNumber } = await small.registerAccount(a);
      const ctx = { accountNumber, region: 'us-east-1', roleArn: `arn:aws:iam::${accountNumber}:role/ConsoleRole`, requestId: 't' };
      const before = await a.get(`${scope}/namespaces`).expect(200);
      expect(before.body.meta.inventoryTruncated).toBeUndefined();
      for (let i = 0; i < 12; i++) {
        await small.provider.redshift.createNamespace(ctx, { name: `bulk-${String(i).padStart(2, '0')}`, databaseName: 'dev', manageAdminPassword: true, iamRoles: [], logExports: [], tags: {} });
      }
      const list = await a.get(`${scope}/namespaces?limit=100`).expect(200);
      expect(list.body.data).toHaveLength(10);
      expect(list.body.meta.inventoryTruncated).toBe(true);
      const dash = await a.get(`${scope}/dashboard`).expect(200);
      expect(dash.body.data).toMatchObject({ namespaceCount: 10, inventoryTruncated: true });
      expect(dash.body.meta.inventoryTruncated).toBe(true);
      expect(dash.body.data.alerts.map((x: { id: string }) => x.id)).toContain('inventory-truncated');
      expect((await a.get(`${scope}/workgroups`).expect(200)).body.meta.inventoryTruncated).toBeUndefined();
    } finally {
      await small.close();
    }
  });
});
