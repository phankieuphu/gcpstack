/**
 * Frontend ↔ backend integration: drives the real browser API client
 * (`packages/api-client`, used by every page of the web app) over HTTP against the real NestJS API,
 * PostgreSQL and the deterministic mock AWS provider. Each call mirrors how a page uses the client,
 * so request shapes, headers (CSRF, idempotency, confirmations) and response shapes are verified
 * end to end rather than against hand-written fixtures.
 */
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiClientError, RedshiftConsoleApiClient } from '../../packages/api-client/src';
import type { AwsScope, QueryStatus } from '../../packages/api-client/src';
import { createHarness, Harness, provisioningBody } from './harness';

let h: Harness;
let baseUrl: string;

/** Minimal browser emulation: a cookie jar plus the csrf_token cookie exposed to the client. */
async function browserSession(persona: string): Promise<{ client: RedshiftConsoleApiClient; jar: Map<string, string> }> {
  const jar = new Map<string, string>();
  const store = (res: Response) => {
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const i = pair.indexOf('=');
      jar.set(pair.slice(0, i), pair.slice(i + 1));
    }
  };
  const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const fetchImpl: typeof fetch = async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (jar.size) headers.set('Cookie', cookieHeader());
    const res = await fetch(input, { ...init, headers, redirect: 'manual' });
    store(res);
    return res;
  };
  const client = new RedshiftConsoleApiClient({
    baseUrl: `${baseUrl}/api/v1`,
    fetchImpl,
    getCsrfToken: () => (jar.has('csrf_token') ? decodeURIComponent(jar.get('csrf_token')!) : undefined),
  });
  // The login page navigates to auth.getLoginUrl(); mock mode signs the persona in and redirects.
  const login = await fetchImpl(`${client.auth.getLoginUrl('/dashboard')}&persona=${persona}`);
  expect(login.status).toBe(302);
  expect(login.headers.get('location')).toMatch(/\/dashboard$/);
  return { client, jar };
}

async function rejected(p: Promise<unknown>): Promise<ApiClientError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ApiClientError);
    return err as ApiClientError;
  }
  throw new Error('expected the request to be rejected');
}

beforeAll(async () => {
  h = await createHarness();
  await new Promise<void>((resolve) => h.app.getHttpServer().listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(h.app.getHttpServer().address() as AddressInfo).port}`;
});
afterAll(() => h.close());

describe('frontend API client against the live backend', () => {
  let admin: RedshiftConsoleApiClient;
  let scope: AwsScope;
  let accountNumber: string;

  beforeAll(async () => {
    ({ client: admin } = await browserSession('admin'));
    accountNumber = '210987654321';
    // Settings page: register and validate the AWS role connection.
    const account = await admin.accounts.register({
      accountNumber,
      alias: 'frontend-it',
      roleArn: `arn:aws:iam::${accountNumber}:role/ConsoleRole`,
      queryRoleArn: `arn:aws:iam::${accountNumber}:role/ConsoleQueryRole`,
      regions: ['us-east-1'],
      defaultRegion: 'us-east-1',
    });
    expect(account.data).toMatchObject({ accountNumber, status: expect.any(String), regions: ['us-east-1'] });
    const validated = await admin.accounts.validate(account.data.id);
    expect(validated.data).toMatchObject({ valid: true, accountId: account.data.id });
    scope = { accountId: account.data.id, region: 'us-east-1' };
  });

  it('AC-01: session, permissions, accounts, regions and preferences', async () => {
    const me = await admin.auth.me();
    expect(me.data.roles).toContain('Administrator');
    expect(me.data.csrfToken).toBeTruthy();
    expect(me.data.accountPermissions[scope.accountId]).toEqual(expect.arrayContaining(['redshift:read']));
    expect((await admin.accounts.list()).data.map((a) => a.id)).toContain(scope.accountId);
    const regions = await admin.accounts.listRegions(scope.accountId);
    expect(regions.data[0]).toMatchObject({ code: 'us-east-1', enabled: true, serverlessSupported: true });
    const prefs = await admin.preferences.update({ defaultAccountId: scope.accountId, defaultRegion: 'us-east-1', pageSize: 25 });
    expect(prefs.data).toMatchObject({ defaultAccountId: scope.accountId, pageSize: 25 });
    // Mutations without the CSRF header are refused.
    const noCsrf = new RedshiftConsoleApiClient({ baseUrl: `${baseUrl}/api/v1`, getCsrfToken: () => undefined });
    expect((await rejected(noCsrf.preferences.update({ pageSize: 10 }))).status).toBeGreaterThanOrEqual(401);
  });

  it('AC-02–04/21: inventory listing, dashboard, workgroup details and billable capacity changes', async () => {
    const dash = await admin.redshift.getDashboard(scope);
    expect(dash.data).toMatchObject({ namespaceCount: expect.any(Number), workgroupCount: expect.any(Number), healthStatus: expect.any(String) });
    const page = await admin.redshift.listWorkgroups(scope, { limit: 25, sort: 'name', order: 'asc' });
    expect(page.meta.observedAt).toBeDefined();
    expect(page.data[0]).toMatchObject({ name: 'analytics-workgroup', status: 'AVAILABLE', awsStatus: 'AVAILABLE' });
    const endpoint = await admin.redshift.getWorkgroupEndpoint(scope, 'analytics-workgroup');
    expect(endpoint.data.jdbcUrl).toMatch(/^jdbc:redshift:\/\//);
    const wg = (await admin.redshift.getWorkgroup(scope, 'analytics-workgroup')).data;
    // WorkgroupDetailPage: increasing capacity requires the cost acknowledgement checkbox.
    const unacknowledged = await rejected(admin.redshift.updateWorkgroup(scope, wg.name, { baseCapacity: wg.baseCapacity * 2, maxCapacity: (wg.maxCapacity ?? wg.baseCapacity) * 2 }));
    expect(unacknowledged.status).toBe(422);
    const updated = await admin.redshift.updateWorkgroup(scope, wg.name, { baseCapacity: wg.baseCapacity * 2, maxCapacity: (wg.maxCapacity ?? wg.baseCapacity) * 2, costAcknowledged: true });
    expect(updated.data.baseCapacity).toBe(wg.baseCapacity * 2);
    h.provider.settle(accountNumber, 'us-east-1');
  });

  it('AC-02/09/10: provisioning wizard validation and asynchronous submission', async () => {
    const body = provisioningBody(accountNumber, { namespace: { ...provisioningBody(accountNumber).namespace, name: 'fe-sales' }, workgroup: { name: 'fe-sales-wg', baseCapacity: 32, maxCapacity: 128 } });
    const bad = await admin.redshift.validateProvisioning(scope, { ...body, network: { ...body.network, subnetIds: ['subnet-0fedcba98765432a0'] } } as never);
    expect(bad.data.valid).toBe(false);
    expect(bad.data.errors.map((e) => e.code)).toContain('SUBNET_VPC_MISMATCH');
    const ok = await admin.redshift.validateProvisioning(scope, body as never);
    expect(ok.data).toMatchObject({ valid: true, errors: [] });
    const accepted = await admin.redshift.startProvisioning(scope, body as never);
    expect(accepted.data).toMatchObject({ status: 'PENDING', type: 'PROVISION_REDSHIFT' });
    expect((await h.runJob(accepted.data.operationId)).status).toBe('SUCCEEDED');
    const op = await admin.operations.get(scope, accepted.data.operationId);
    expect(op.data.status).toBe('SUCCEEDED');
    expect(op.data.steps.length).toBeGreaterThan(0);
    expect(op.data.steps.some((s) => s.status === 'FAILED')).toBe(false);
    expect((await admin.operations.list(scope, { limit: 10 })).data.map((o) => o.id)).toContain(accepted.data.operationId);
  });

  it('AC-09/10: networking discovery, validation and confirmed rule removal', async () => {
    const vpcs = await admin.network.listVpcs(scope);
    const vpcId = vpcs.data[0].vpcId;
    const subnets = await admin.network.listSubnets(scope, { vpcId });
    const groups = await admin.network.listSecurityGroups(scope, { vpcId });
    // NetworkValidationPanel: one subnet per Availability Zone, as the wizard requires.
    const perAz = [...new Map(subnets.data.map((s) => [s.availabilityZone, s.subnetId])).values()].slice(0, 3);
    const check = await admin.network.validateNetwork(scope, { vpcId, subnetIds: perAz, securityGroupIds: [groups.data[0].groupId], publiclyAccessible: false });
    expect(check.data.valid).toBe(true);
    const twoAz = await admin.network.validateNetwork(scope, { vpcId, subnetIds: perAz.slice(0, 2), securityGroupIds: [groups.data[0].groupId], publiclyAccessible: false });
    expect(twoAz.data.valid).toBe(false);
    expect(twoAz.data.errors?.map((e) => e.code)).toContain('INSUFFICIENT_AVAILABILITY_ZONES');
    const rule = await admin.network.addSecurityGroupRule(scope, groups.data[0].groupId, { direction: 'INGRESS', protocol: 'tcp', fromPort: 5439, toPort: 5439, cidr: '10.20.0.0/16', description: 'fe-it' });
    // SecurityGroupsPage: review → confirmation → delete with X-Confirmation-Id.
    const conf = await admin.confirmations.create(scope, { action: 'DELETE_SECURITY_GROUP_RULE', resourceType: 'SECURITY_GROUP_RULE', resourceName: `${groups.data[0].groupId}/${rule.data.ruleId}` });
    await admin.network.removeSecurityGroupRule(scope, groups.data[0].groupId, rule.data.ruleId, conf.data.confirmationId);
    const after = await admin.network.listSecurityGroups(scope, { vpcId });
    expect(after.data.find((g) => g.groupId === groups.data[0].groupId)!.rules.map((r) => r.ruleId)).not.toContain(rule.data.ruleId);
    // Without a confirmation the backend refuses the deletion.
    const rule2 = await admin.network.addSecurityGroupRule(scope, groups.data[0].groupId, { direction: 'INGRESS', protocol: 'tcp', fromPort: 5439, toPort: 5439, cidr: '10.30.0.0/16' });
    expect((await rejected(admin.network.removeSecurityGroupRule(scope, groups.data[0].groupId, rule2.data.ruleId, '00000000-0000-4000-8000-000000000000'))).status).toBeGreaterThanOrEqual(400);
  });

  it('AC-05: IAM role discovery, validation and association', async () => {
    const roles = await admin.iam.listRoles(scope);
    const role = roles.data.find((r) => r.trustedByRedshift)!;
    const v = await admin.iam.validateRole(scope, { roleArn: role.arn, requiredCapabilities: ['REDSHIFT_TRUST'] });
    expect(v.data).toMatchObject({ valid: true, roleArn: role.arn });
    const ns = await admin.redshift.updateNamespaceRoles(scope, 'analytics', { iamRoleArns: [role.arn], defaultIamRoleArn: role.arn });
    expect(ns.data.iamRoles).toContain(role.arn);
    h.provider.settle(accountNumber, 'us-east-1');
  });

  it('AC-06/07/13/14: S3 presigned upload, COPY import, SQL execution, catalog and history', async () => {
    const { client: engineer } = await browserSession('engineer');
    const bucket = `rc-mock-${accountNumber}-us-east-1`;
    const rows = Array.from({ length: 100 }, (_, i) => `${i + 1},customer-${i + 1},${(i + 1).toFixed(2)},2026-01-01`);
    const csv = `id,customer,amount,created_at\n${rows.join('\n')}\n`;
    // S3BucketDetailPage: initiate → multipart POST with every policy field → complete.
    const init = await engineer.s3.initiateUpload(scope, { bucket, key: 'fe-it/orders.csv', contentType: 'text/csv', sizeBytes: Buffer.byteLength(csv) });
    expect(init.data.method).toBe('POST');
    expect(init.data.fields).toMatchObject({ key: 'fe-it/orders.csv' });
    h.provider.putObject(accountNumber, bucket, 'fe-it/orders.csv', csv); // stands in for the browser → S3 POST
    const done = await engineer.s3.completeUpload(scope, init.data.uploadId);
    expect(done.data).toMatchObject({ bucket, key: 'fe-it/orders.csv', status: 'COMPLETED' });

    const run = async (sql: string): Promise<{ id: string; status: QueryStatus }> => {
      const sub = await engineer.queries.execute(scope, { workgroupName: 'analytics-workgroup', database: 'warehouse', authenticationMode: 'IAM', sql });
      for (let i = 0; i < 10; i++) {
        const st = await engineer.queries.getStatus(scope, sub.data.queryId);
        if (['FINISHED', 'FAILED', 'ABORTED'].includes(st.data.status)) return { id: sub.data.queryId, status: st.data };
      }
      throw new Error('query did not finish');
    };
    const one = await run('SELECT 1 AS result');
    expect(one.status.status).toBe('FINISHED');
    expect((await engineer.queries.getResults(scope, one.id)).data).toMatchObject({ columns: [{ name: 'result' }], rows: [[1]], rowCount: 1 });
    expect(engineer.queries.getCsvDownloadUrl(scope, one.id)).toMatch(/\/results\.csv$/);

    await run('CREATE TABLE public.fe_orders (id int8, customer varchar(64), amount decimal(10,2), created_at date)');
    const imp = await engineer.dataTransfer.startImport(scope, {
      workgroupName: 'analytics-workgroup',
      database: 'warehouse',
      target: { schema: 'public', table: 'fe_orders' },
      source: { bucket, key: 'fe-it/orders.csv' },
      format: 'CSV',
      options: { ignoreHeader: 1, delimiter: ',' },
      iamRoleArn: `arn:aws:iam::${accountNumber}:role/RedshiftDataRole`,
    });
    const job = await h.runJob(imp.data.operationId);
    expect(job.status).toBe('SUCCEEDED');
    const count = await run('SELECT COUNT(*) FROM public.fe_orders');
    expect((await engineer.queries.getResults(scope, count.id)).data.rows).toEqual([[100]]);

    // QueryEditorPage object explorer: database → schema → table → columns.
    const dbs = await engineer.queries.getCatalog(scope, { workgroupName: 'analytics-workgroup' });
    expect(dbs.data.map((n) => n.name)).toContain('warehouse');
    const schemas = await engineer.queries.getCatalog(scope, { workgroupName: 'analytics-workgroup', database: 'warehouse' });
    expect(schemas.data.map((n) => n.name)).toContain('public');
    const tables = await engineer.queries.getCatalog(scope, { workgroupName: 'analytics-workgroup', database: 'warehouse', schema: 'public' });
    const table = tables.data.find((n) => n.name === 'fe_orders')!;
    expect(table.id).toBe('table:warehouse.public.fe_orders');
    const cols = await engineer.queries.getCatalog(scope, { workgroupName: 'analytics-workgroup', database: 'warehouse', schema: 'public', table: 'fe_orders' });
    expect(cols.data.map((c) => c.type)).toEqual(['COLUMN', 'COLUMN', 'COLUMN', 'COLUMN']);

    const history = await engineer.queries.listHistory(scope, { limit: 50 });
    expect(history.data.map((q) => q.id)).toContain(one.id);
    const saved = await engineer.queries.createSaved(scope, { name: 'fe count', sql: 'SELECT COUNT(*) FROM public.fe_orders', workgroupName: 'analytics-workgroup', database: 'warehouse' });
    const renamed = await engineer.queries.updateSaved(scope, saved.data.id, { name: 'fe count v2', version: saved.data.version });
    expect(renamed.data.version).toBe(saved.data.version + 1);
    await engineer.queries.deleteSaved(scope, saved.data.id);
  });

  it('AC-08: export through UNLOAD', async () => {
    const exp = await admin.dataTransfer.startExport(scope, {
      workgroupName: 'analytics-workgroup',
      database: 'warehouse',
      sourceType: 'TABLE',
      sourceTable: { schema: 'public', table: 'fe_orders' }, // loaded by the import test above
      destination: { bucket: `rc-mock-${accountNumber}-us-east-1`, prefix: 'fe-it/exports/' },
      format: 'CSV',
      iamRoleArn: `arn:aws:iam::${accountNumber}:role/RedshiftDataRole`,
    });
    expect((await h.runJob(exp.data.operationId)).status).toBe('SUCCEEDED');
    const objects = await admin.s3.listObjects(scope, `rc-mock-${accountNumber}-us-east-1`, { prefix: 'fe-it/exports/' });
    expect(objects.data.length).toBeGreaterThan(0);
  });

  it('AC-11/17: security settings and database principals (async operation)', async () => {
    const settings = await admin.security.getNamespaceSecurity(scope, 'analytics');
    expect(settings.data).toMatchObject({ namespaceName: 'analytics', requireSsl: expect.any(Boolean) });
    const principals = await admin.security.listDatabasePrincipals(scope, 'analytics');
    expect(Array.isArray(principals.data)).toBe(true);
    const created = await admin.security.createDatabasePrincipal(scope, { namespaceName: 'analytics', name: 'fe_reader', type: 'USER', readOnly: true });
    expect(created.data).toMatchObject({ operationId: expect.any(String), type: 'DATABASE_ADMIN' });
    expect((await h.runJob(created.data.operationId)).status).toBe('SUCCEEDED');
    const grants = await admin.security.applyDatabaseGrants(scope, { namespaceName: 'analytics', principalName: 'fe_reader', principalType: 'USER', schema: 'public', privileges: ['USAGE', 'SELECT'] });
    expect(grants.data.operationId).toBeDefined();
    expect((await admin.security.listKmsKeys(scope)).data.length).toBeGreaterThan(0);
    // Secrets are metadata only.
    for (const s of (await admin.security.listSecrets(scope)).data) expect(Object.keys(s)).not.toContain('secretString');
  });

  it('AC-15/19: snapshots, confirmed restoration and confirmed deletion', async () => {
    const snap = await admin.redshift.createSnapshot(scope, { name: 'fe-manual', namespaceName: 'analytics', retentionPeriodDays: 7 });
    expect(snap.data).toMatchObject({ id: 'fe-manual', name: 'fe-manual', namespaceName: 'analytics' });
    h.provider.settle(accountNumber, 'us-east-1');
    // SnapshotsPage restore: RESTORE_NAMESPACE confirmation, then the restoration request.
    const restoreConf = await admin.confirmations.create(scope, { action: 'RESTORE_NAMESPACE', resourceType: 'NAMESPACE', resourceName: 'analytics', confirmationText: 'analytics', sourceType: 'SNAPSHOT', sourceId: 'fe-manual' });
    const restore = await admin.redshift.startRestoration(scope, { sourceType: 'SNAPSHOT', sourceId: 'fe-manual', targetNamespaceName: 'analytics', workgroupName: 'analytics-workgroup' }, restoreConf.data.confirmationId);
    expect(restore.data.type).toBe('RESTORE_SNAPSHOT');
    expect((await h.runJob(restore.data.operationId)).status).toBe('SUCCEEDED');
    h.provider.settle(accountNumber, 'us-east-1');
    const delConf = await admin.confirmations.create(scope, { action: 'DELETE_SNAPSHOT', resourceType: 'SNAPSHOT', resourceName: snap.data.name });
    await admin.redshift.deleteSnapshot(scope, snap.data.id, delConf.data.confirmationId);
    expect((await admin.redshift.listSnapshots(scope)).data.map((s) => s.id)).not.toContain('fe-manual');
  });

  it('AC-12: RDS discovery, connection test and confirmed integration removal', async () => {
    const dbs = await admin.rds.listDatabases(scope);
    expect(dbs.data.map((d) => d.id)).toContain('orders-postgres');
    const secret = `arn:aws:secretsmanager:us-east-1:${accountNumber}:secret:rds/orders/readonly-AbCdEf`;
    const ok = await admin.rds.testConnection(scope, { databaseId: 'orders-postgres', secretArn: secret, workgroupName: 'analytics-workgroup' });
    expect(ok.data).toMatchObject({ verification: 'PREREQUISITES_ONLY', prerequisitesMet: true, authenticationVerified: false });
    const created = await admin.rds.createIntegration(scope, { name: 'FE Orders', sourceArn: `arn:aws:rds:us-east-1:${accountNumber}:db:orders-postgres`, targetNamespaceName: 'analytics', secretArn: secret, externalSchemaName: 'fe_orders_pg' });
    expect(created.data.integrationId).toBeDefined();
    expect((await h.runJob(created.data.operationId)).status).toBe('SUCCEEDED');
    const integration = (await admin.rds.listIntegrations(scope)).data.find((i) => i.id === created.data.integrationId)!;
    // RdsIntegrationsPage: the confirmation targets the integration id.
    const conf = await admin.confirmations.create(scope, { action: 'DELETE_RDS_INTEGRATION', resourceType: 'RDS_INTEGRATION', resourceName: integration.id });
    const del = await admin.rds.deleteIntegration(scope, integration.id, conf.data.confirmationId);
    expect((await h.runJob(del.data.operationId)).status).toBe('SUCCEEDED');
  });

  it('AC-16: monitoring metrics and cost estimates', async () => {
    const metrics = await admin.monitoring.getMetrics(scope, { workgroupName: 'analytics-workgroup', metrics: 'ComputeCapacity,QueriesCompleted', periodSeconds: 300 });
    expect(metrics.data.series.map((s) => s.id).sort()).toEqual(['analytics-workgroup:ComputeCapacity', 'analytics-workgroup:QueriesCompleted']);
    expect(metrics.data.series.every((s) => s.resourceName === 'analytics-workgroup')).toBe(true);
    const cost = await admin.monitoring.getCostEstimates(scope);
    expect(cost.data).toMatchObject({ currency: expect.any(String), available: expect.any(Boolean) });
  });

  it('AC-19/24: confirmed workgroup and namespace deletion with audit records', async () => {
    const wgConf = await admin.confirmations.create(scope, { action: 'DELETE_WORKGROUP', resourceType: 'WORKGROUP', resourceName: 'fe-sales-wg' });
    expect(wgConf.data.impactSummary.length).toBeGreaterThan(0);
    const wgDel = await admin.redshift.deleteWorkgroup(scope, 'fe-sales-wg', wgConf.data.confirmationId);
    expect(wgDel.data.type).toBe('DELETE_WORKGROUP');
    expect((await h.runJob(wgDel.data.operationId)).status).toBe('SUCCEEDED');
    const nsConf = await admin.confirmations.create(scope, { action: 'DELETE_NAMESPACE', resourceType: 'NAMESPACE', resourceName: 'fe-sales', createFinalSnapshot: true, finalSnapshotName: 'fe-sales-final' });
    const nsDel = await admin.redshift.deleteNamespace(scope, 'fe-sales', nsConf.data.confirmationId);
    expect((await h.runJob(nsDel.data.operationId)).status).toBe('SUCCEEDED');
    // Reusing a consumed confirmation is refused.
    expect((await rejected(admin.redshift.deleteNamespace(scope, 'fe-sales', nsConf.data.confirmationId))).status).toBeGreaterThanOrEqual(400);
    const audit = await admin.audit.listLogs(scope, { limit: 200 });
    const actions = audit.data.map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(['WORKGROUP_DELETE_REQUESTED', 'NAMESPACE_DELETE_REQUESTED']));
  });

  it('AC-17: unauthorized personas are rejected by the backend', async () => {
    const { client: viewer } = await browserSession('viewer');
    expect((await viewer.redshift.listWorkgroups(scope)).data.length).toBeGreaterThan(0); // read-only inventory
    expect((await rejected(viewer.redshift.createSnapshot(scope, { name: 'viewer-snap', namespaceName: 'analytics' }))).status).toBe(403);
    expect((await rejected(viewer.queries.execute(scope, { workgroupName: 'analytics-workgroup', database: 'warehouse', authenticationMode: 'IAM', sql: 'SELECT 1' }))).status).toBe(403);
    // Unregistered accounts are invisible (404), not merely forbidden.
    expect((await rejected(viewer.redshift.listWorkgroups({ accountId: '00000000-0000-4000-8000-000000000000', region: 'us-east-1' }))).status).toBe(404);
    const { client: analyst } = await browserSession('analyst');
    expect((await rejected(analyst.confirmations.create(scope, { action: 'DELETE_WORKGROUP', resourceName: 'analytics-workgroup' }))).status).toBeGreaterThanOrEqual(403);
  });
});
