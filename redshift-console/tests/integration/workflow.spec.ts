/**
 * AC-24 release-gate workflow (mock AWS provider): provisioning → SELECT 1 → CSV import with
 * row-count verification → aggregation → UNLOAD export with object verification → snapshot and
 * restoration with restored-data verification → confirmed cleanup with audit verification.
 *
 * Mock-provider success cannot establish real IAM enforcement, networking or service behaviour;
 * the same sequence must also pass in the authorized AWS sandbox before production release
 * (see docs/runbooks).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { aggregateSql, compareExportedCsv, countAndTotalSql, EXPECTED_AGGREGATE, EXPECTED_COUNT_AND_TOTAL, FIXTURE_ROW_COUNT, SELECT_ONE, tableDdl } from '../shared/warehouse-fixture';
import { Client, createHarness, Harness, provisioningBody, ROLE } from './harness';

let h: Harness;
let admin: Client;
let engineer: Client;
let scope: string;
let accountNumber: string;
let accountId: string;
let bucket: string;

const WG = 'sales-workgroup';
const NS = 'sales';

beforeAll(async () => {
  h = await createHarness();
  admin = await h.login('admin');
  engineer = await h.login('engineer');
  ({ scope, accountNumber, id: accountId } = await h.registerAccount(admin));
  bucket = `rc-mock-${accountNumber}-us-east-1`;
});
afterAll(() => h.close());

const key = () => `wf-${Math.random().toString(36).slice(2)}-${Date.now()}`;

async function sql(text: string): Promise<string> {
  const id = (await engineer.post(`${scope}/queries`, { workgroupName: WG, database: 'warehouse', authenticationMode: 'IAM', sql: text }).expect(202)).body.data.queryId as string;
  for (let i = 0; i < 10; i++) {
    const s = (await engineer.get(`${scope}/queries/${id}`).expect(200)).body.data;
    if (s.status === 'FINISHED') return id;
    if (s.status === 'FAILED' || s.status === 'ABORTED') throw new Error(`${text}: ${s.errorMessage}`);
  }
  throw new Error(`statement did not finish: ${text}`);
}

async function rows(text: string): Promise<unknown[][]> {
  const id = await sql(text);
  return (await engineer.get(`${scope}/queries/${id}/results`).expect(200)).body.data.rows;
}

async function confirm(body: Record<string, unknown>): Promise<string> {
  return (await admin.post(`${scope}/confirmations`, body).expect(201)).body.data.confirmationId;
}

describe('AC-24 complete provisioning, import, query, export, snapshot and cleanup workflow', () => {
  it('runs the full release-gate sequence and verifies every outcome', async () => {
    // 1. Select account/region (registered above) and validate private networking.
    const body = provisioningBody(accountNumber);
    const net = await admin.post(`${scope}/network/validate`, { vpcId: body.network.vpcId, subnetIds: body.network.subnetIds, securityGroupIds: body.network.securityGroupIds, publiclyAccessible: false }).expect(200);
    expect(net.body.data.valid).toBe(true);

    // 2. Provision namespace + workgroup with an authorized IAM role and wait for availability.
    const prov = await admin.post(`${scope}/provisioning`, body, { 'Idempotency-Key': key() }).expect(202);
    expect((await h.runJob(prov.body.data.operationId)).status).toBe('SUCCEEDED');
    expect((await admin.get(`${scope}/workgroups/${WG}`).expect(200)).body.data).toMatchObject({ status: 'AVAILABLE', namespaceName: NS });
    expect((await admin.get(`${scope}/namespaces/${NS}`).expect(200)).body.data.iamRoles).toContain(ROLE(accountNumber));

    // 3. SELECT 1.
    expect(await rows(SELECT_ONE)).toEqual([[1]]);

    // 4. Fixture table + CSV of 100 known records imported with COPY; verify the row count.
    await sql(tableDdl('public', 'wf_orders'));
    const imp = await engineer
      .post(`${scope}/imports`, { workgroupName: WG, database: 'warehouse', target: { schema: 'public', table: 'wf_orders' }, source: { bucket, key: 'samples/orders.csv' }, format: 'CSV', options: { ignoreHeader: 1 }, iamRoleArn: ROLE(accountNumber) }, { 'Idempotency-Key': key() })
      .expect(202);
    const imported = await h.runJob(imp.body.data.operationId);
    expect(imported.status).toBe('SUCCEEDED');
    expect(imported.result).toMatchObject({ rowsLoaded: FIXTURE_ROW_COUNT, rowCountVerified: true });
    expect(await rows('SELECT COUNT(*) AS n FROM public.wf_orders')).toEqual([[FIXTURE_ROW_COUNT]]);

    // 5. Aggregation with known expected values.
    expect(await rows(aggregateSql('public', 'wf_orders'))).toEqual(EXPECTED_AGGREGATE);

    // 6. UNLOAD export and verification of the exported objects through the S3 API.
    const exp = await engineer
      .post(`${scope}/exports`, { workgroupName: WG, database: 'warehouse', sourceType: 'TABLE', sourceTable: { schema: 'public', table: 'wf_orders' }, destination: { bucket, prefix: 'exports/wf' }, format: 'CSV', includeHeader: true, iamRoleArn: ROLE(accountNumber) })
      .expect(202);
    const exported = await h.runJob(exp.body.data.operationId);
    expect(exported.status).toBe('SUCCEEDED');
    const prefix = (exported.result as { prefix: string }).prefix;
    const listed = await engineer.get(`${scope}/s3/buckets/${bucket}/objects?prefix=${encodeURIComponent(prefix)}`).expect(200);
    const exportedKeys = listed.body.data.filter((o: { isPrefix: boolean }) => !o.isPrefix).map((o: { key: string }) => o.key);
    expect(exportedKeys).toEqual(expect.arrayContaining([`${prefix}0000_part_00`, `${prefix}manifest`]));
    expect(compareExportedCsv([h.provider.getObject(bucket, `${prefix}0000_part_00`)!], { header: true })).toMatchObject({ ok: true, rowCount: FIXTURE_ROW_COUNT });

    // 7. Snapshot, destroy the data, restore, and verify the restored fixture rows.
    await admin.post(`${scope}/snapshots`, { name: 'wf-snapshot', namespaceName: NS, retentionPeriodDays: 1 }).expect(201);
    h.provider.settle(accountNumber, 'us-east-1');
    await sql('DROP TABLE public.wf_orders');
    await expect(sql('SELECT COUNT(*) FROM public.wf_orders')).rejects.toThrow(/does not exist/);
    const restoreConf = await confirm({ action: 'RESTORE_NAMESPACE', resourceName: NS, sourceType: 'SNAPSHOT', sourceId: 'wf-snapshot' });
    const restore = await admin.post(`${scope}/restorations`, { sourceType: 'SNAPSHOT', sourceId: 'wf-snapshot', targetNamespaceName: NS, workgroupName: WG, confirmationId: restoreConf }).expect(202);
    expect((await h.runJob(restore.body.data.operationId)).status).toBe('SUCCEEDED');
    expect(await rows(countAndTotalSql('public', 'wf_orders'))).toEqual(EXPECTED_COUNT_AND_TOTAL);

    // 8. Cleanup of everything the test created, each with explicit confirmation.
    const objConf = await confirm({ action: 'DELETE_S3_OBJECTS', resourceName: bucket, keys: exportedKeys });
    expect((await admin.del(`${scope}/s3/objects`, { bucket, keys: exportedKeys, confirmationId: objConf }).expect(200)).body.data.deleted.sort()).toEqual([...exportedKeys].sort());
    const snapConf = await confirm({ action: 'DELETE_SNAPSHOT', resourceName: 'wf-snapshot' });
    await admin.del(`${scope}/snapshots/wf-snapshot`, undefined, { 'X-Confirmation-Id': snapConf }).expect(204);
    const wgConf = await confirm({ action: 'DELETE_WORKGROUP', resourceType: 'WORKGROUP', resourceName: WG });
    const wgDel = await admin.del(`${scope}/workgroups/${WG}`, undefined, { 'X-Confirmation-Id': wgConf }).expect(202);
    expect((await h.runJob(wgDel.body.data.operationId)).status).toBe('SUCCEEDED');
    const nsConf = await confirm({ action: 'DELETE_NAMESPACE', resourceName: NS });
    const nsDel = await admin.del(`${scope}/namespaces/${NS}?confirmationId=${nsConf}`).expect(202);
    expect((await h.runJob(nsDel.body.data.operationId)).status).toBe('SUCCEEDED');

    // 9. Verify cleanup and the audit trail.
    await admin.get(`${scope}/workgroups/${WG}`).expect(404);
    await admin.get(`${scope}/namespaces/${NS}`).expect(404);
    expect((await admin.get(`${scope}/snapshots?namespaceName=${NS}`).expect(200)).body.data.map((s: { name: string }) => s.name)).not.toContain('wf-snapshot');
    expect(h.provider.getObject(bucket, `${prefix}0000_part_00`)).toBeUndefined();
    const actions = new Set((await h.prisma.auditLog.findMany({ where: { accountId } })).map((a) => a.action));
    for (const a of ['PROVISIONING_REQUESTED', 'QUERY_SUBMITTED', 'CONFIRMATION_ISSUED', 'WORKGROUP_DELETE_REQUESTED', 'NAMESPACE_DELETE_REQUESTED', 'OPERATION_SUCCEEDED']) {
      expect(actions, a).toContain(a);
    }
  });
});
