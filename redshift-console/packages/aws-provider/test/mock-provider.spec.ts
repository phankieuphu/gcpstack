import { describe, expect, it } from 'vitest';
import { AwsContext, AwsProviderError, MockAwsProvider, parseCsv } from '../src';

const ctx: AwsContext = { accountNumber: '123456789012', region: 'us-east-1', roleArn: 'arn:aws:iam::123456789012:role/ConsoleRole', requestId: 't' };
const ROLE = 'arn:aws:iam::123456789012:role/RedshiftDataRole';

async function run(p: MockAwsProvider, sql: string, wg = 'analytics-workgroup', db = 'warehouse') {
  const { statementId } = await p.dataApi.executeStatement(ctx, { workgroupName: wg, database: db, sql });
  let d = await p.dataApi.describeStatement(ctx, statementId);
  while (!['FINISHED', 'FAILED', 'ABORTED'].includes(d.status)) d = await p.dataApi.describeStatement(ctx, statementId);
  return { statementId, d };
}

describe('MockAwsProvider', () => {
  it('seeds deterministic fixtures per account and region', async () => {
    const p = new MockAwsProvider();
    expect((await p.redshift.listNamespaces(ctx)).items.map((n) => n.name)).toEqual(['analytics']);
    expect((await p.network.describeSubnets(ctx, { vpcId: 'vpc-0123456789abcdef0' })).length).toBe(4);
    const other = await new MockAwsProvider().redshift.listWorkgroups(ctx);
    expect(other.items[0].arn).toBe((await p.redshift.listWorkgroups(ctx)).items[0].arn);
  });

  it('advances resource states by read ticks', async () => {
    const p = new MockAwsProvider({ transitionTicks: 2 });
    await p.redshift.createNamespace(ctx, { name: 'n1', databaseName: 'dev', manageAdminPassword: true, iamRoles: [], logExports: [], tags: {} });
    expect((await p.redshift.getNamespace(ctx, 'n1')).status).toBe('MODIFYING');
    expect((await p.redshift.getNamespace(ctx, 'n1')).status).toBe('AVAILABLE');
    await p.redshift.deleteNamespace(ctx, 'n1');
    await p.redshift.getNamespace(ctx, 'n1');
    await expect(p.redshift.getNamespace(ctx, 'n1')).rejects.toMatchObject({ kind: 'NOT_FOUND' });
  });

  it('injects faults and denies roles named *Denied*', async () => {
    const p = new MockAwsProvider();
    p.injectFault('redshift:ListWorkgroups', 'THROTTLED', 1);
    await expect(p.redshift.listWorkgroups(ctx)).rejects.toBeInstanceOf(AwsProviderError);
    await expect(p.redshift.listWorkgroups(ctx)).resolves.toBeDefined();
    await expect(p.sts.getCallerIdentity({ ...ctx, roleArn: 'arn:aws:iam::123456789012:role/DeniedRole' })).rejects.toMatchObject({ kind: 'ACCESS_DENIED' });
  });

  it('paginates list operations with continuation tokens', async () => {
    const p = new MockAwsProvider({ pageSize: 1 });
    await p.redshift.createNamespace(ctx, { name: 'n2', databaseName: 'dev', manageAdminPassword: true, iamRoles: [], logExports: [], tags: {} });
    const first = await p.redshift.listNamespaces(ctx);
    expect(first.items).toHaveLength(1);
    const second = await p.redshift.listNamespaces(ctx, { nextToken: first.nextToken });
    expect(second.items).toHaveLength(1);
    expect(second.nextToken).toBeUndefined();
  });

  it('executes SELECT, CREATE TABLE, COPY (100 rows), aggregates and UNLOAD through the Data API', async () => {
    const p = new MockAwsProvider();
    expect((await run(p, 'SELECT 1 AS result')).d.status).toBe('FINISHED');
    await run(p, 'CREATE TABLE public.fixture (id int8, customer varchar(64), amount numeric(12,2), created_at date)');
    const copy = await run(p, `COPY "public"."fixture" FROM 's3://rc-mock-123456789012-us-east-1/samples/orders.csv' IAM_ROLE '${ROLE}' FORMAT AS CSV IGNOREHEADER 1`);
    expect(copy.d).toMatchObject({ status: 'FINISHED', resultRows: 100 });
    const agg = await run(p, 'SELECT COUNT(*) AS n, SUM(amount) AS total FROM public.fixture');
    const res = await p.dataApi.getStatementResult(ctx, agg.statementId);
    expect(res.records[0]).toEqual([{ longValue: 100 }, { stringValue: '7575.00' }]);
    const unload = await run(p, `UNLOAD ('SELECT * FROM "public"."fixture"') TO 's3://rc-mock-123456789012-us-east-1/exports/x/' IAM_ROLE '${ROLE}' FORMAT AS CSV HEADER MANIFEST VERBOSE`);
    expect(unload.d.status).toBe('FINISHED');
    expect(p.getObject('rc-mock-123456789012-us-east-1', 'exports/x/0000_part_00')!.split('\n')[0]).toBe('id,customer,amount,created_at');
    const again = await run(p, `UNLOAD ('SELECT * FROM "public"."fixture"') TO 's3://rc-mock-123456789012-us-east-1/exports/x/' IAM_ROLE '${ROLE}' FORMAT AS CSV`);
    expect(again.d).toMatchObject({ status: 'FAILED' });
  });

  it('fails COPY when the role is not associated with the namespace', async () => {
    const p = new MockAwsProvider();
    const r = await run(p, `COPY public.orders FROM 's3://rc-mock-123456789012-us-east-1/samples/orders.csv' IAM_ROLE 'arn:aws:iam::123456789012:role/RedshiftReadOnlyRole' CSV`);
    expect(r.d.status).toBe('FAILED');
    expect(r.d.error).toMatch(/not authorized to assume IAM Role/);
  });

  it('supports cancellation and result expiry', async () => {
    const p = new MockAwsProvider();
    const { statementId } = await p.dataApi.executeStatement(ctx, { workgroupName: 'analytics-workgroup', database: 'warehouse', sql: 'SELECT pg_sleep(100)' });
    expect((await p.dataApi.describeStatement(ctx, statementId)).status).toBe('STARTED');
    await expect(p.dataApi.cancelStatement(ctx, statementId)).resolves.toBe(true);
    await expect(p.dataApi.cancelStatement(ctx, statementId)).rejects.toMatchObject({ kind: 'VALIDATION' });
    const done = await run(p, 'SELECT 1');
    p.expireStatement(done.statementId);
    await expect(p.dataApi.getStatementResult(ctx, done.statementId)).rejects.toMatchObject({ kind: 'NOT_FOUND' });
  });

  it('parses RFC 4180 CSV', () => {
    expect(parseCsv('a,"b,c","d""e"\r\n1,,3\n')).toEqual([['a', 'b,c', 'd"e'], ['1', '', '3']]);
  });

  it('simulates IAM policy decisions from attached policies', async () => {
    const p = new MockAwsProvider();
    const sim = await p.iam.simulatePrincipalPolicy(ctx, { policySourceArn: ROLE, actionNames: ['s3:GetObject', 'iam:CreateUser'], resourceArns: ['arn:aws:s3:::rc-mock-x/*'] });
    expect(sim.map((s) => s.decision)).toEqual(['allowed', 'implicitDeny']);
  });
});
