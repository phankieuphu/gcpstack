import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client, createHarness, Harness, ROLE } from './harness';

let h: Harness;
let admin: Client;
let operator: Client;
let scope: string;
let accountNumber: string;
const responses: string[] = [];

beforeAll(async () => {
  h = await createHarness();
  admin = await h.login('admin');
  operator = await h.login('operator');
  ({ scope, accountNumber } = await h.registerAccount(admin));
});
afterAll(() => h.close());

const track = <T extends { text: string }>(r: T) => {
  responses.push(r.text);
  return r;
};

describe('IAM', () => {
  it('discovers roles with Redshift trust and validates capabilities', async () => {
    const roles = track(await admin.get(`${scope}/iam/roles?status=TRUSTED`).expect(200));
    expect(roles.body.data.map((r: { name: string }) => r.name).sort()).toEqual(['RedshiftDataRole', 'RedshiftReadOnlyRole']);
    const role = track(await admin.get(`${scope}/iam/roles/RedshiftDataRole`).expect(200));
    expect(role.body.data).toMatchObject({ trustedByRedshift: true, hasS3Read: true, hasS3Write: true });
    const v = await admin.post(`${scope}/iam/validate`, { roleArn: ROLE(accountNumber), requiredCapabilities: ['REDSHIFT_TRUST', 'S3_READ', 'S3_WRITE'], bucketName: `rc-mock-${accountNumber}-us-east-1` }).expect(200);
    expect(v.body.data.valid).toBe(true);
    const bad = await admin.post(`${scope}/iam/validate`, { roleArn: `arn:aws:iam::${accountNumber}:role/LambdaExecutionRole`, requiredCapabilities: ['REDSHIFT_TRUST', 'S3_READ'] }).expect(200);
    expect(bad.body.data).toMatchObject({ valid: false, checks: [{ capability: 'REDSHIFT_TRUST', passed: false }, { capability: 'S3_READ', passed: false }] });
    const foreign = await admin.post(`${scope}/iam/validate`, { roleArn: 'arn:aws:iam::999999999999:role/X', requiredCapabilities: ['REDSHIFT_TRUST'] }).expect(200);
    expect(foreign.body.data.valid).toBe(false);
  });

  it('creates approved policies and roles; refuses unapproved policies', async () => {
    const policy = await admin.post(`${scope}/iam/policies`, { name: 'ExportsWrite', templateId: 'S3_READ_WRITE', bucketArns: ['arn:aws:s3:::rc-exports'] }).expect(201);
    expect(policy.body.data).toMatchObject({ approvedTemplate: true, scope: 'S3_READ_WRITE' });
    await admin.post(`${scope}/iam/policies`, { name: 'NoBuckets', templateId: 'S3_READ_ONLY' }).expect(422);
    await admin.post(`${scope}/iam/policies`, { name: 'Wildcard', templateId: 'S3_READ_ONLY', bucketArns: ['arn:aws:s3:::*'] }).expect(400);
    const role = await admin.post(`${scope}/iam/roles`, { name: 'ExportsRole', policyArns: [policy.body.data.arn] }).expect(201);
    expect(role.body.data).toMatchObject({ trustedByRedshift: true, attachedPolicies: [policy.body.data.arn] });
    await admin.post(`${scope}/iam/roles`, { name: 'AdminRole', policyArns: ['arn:aws:iam::aws:policy/AdministratorAccess'] }).expect(422);
    await operator.post(`${scope}/iam/roles`, { name: 'X', policyArns: [] }).expect(403);
  });

  it('associates IAM roles with a namespace after validation', async () => {
    const ok = await admin.put(`${scope}/namespaces/analytics/roles`, { iamRoleArns: [ROLE(accountNumber), `arn:aws:iam::${accountNumber}:role/RedshiftReadOnlyRole`], defaultIamRoleArn: ROLE(accountNumber) }).expect(200);
    expect(ok.body.data.iamRoles).toHaveLength(2);
    h.provider.settle(accountNumber, 'us-east-1');
    const bad = await admin.put(`${scope}/namespaces/analytics/roles`, { iamRoleArns: [`arn:aws:iam::${accountNumber}:role/LambdaExecutionRole`] }).expect(422);
    expect(bad.body.error.fieldErrors[0].code).toBe('IAM_ROLE_TRUST_INVALID');
  });
});

describe('networking', () => {
  it('lists VPCs, subnets and security groups and validates connectivity prerequisites', async () => {
    const vpcs = await operator.get(`${scope}/vpcs`).expect(200);
    expect(vpcs.body.data.map((v: { vpcId: string }) => v.vpcId)).toContain('vpc-0123456789abcdef0');
    const subnets = await operator.get(`${scope}/subnets?vpcId=vpc-0123456789abcdef0`).expect(200);
    expect(subnets.body.data).toHaveLength(4);
    const ok = await operator.post(`${scope}/network/validate`, { vpcId: 'vpc-0123456789abcdef0', subnetIds: ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1', 'subnet-0123456789abcdef2'], securityGroupIds: ['sg-0123456789abcdef0'], publiclyAccessible: false }).expect(200);
    expect(ok.body.data.valid).toBe(true);
    const bad = await operator.post(`${scope}/network/validate`, { vpcId: 'vpc-0123456789abcdef0', subnetIds: ['subnet-0fedcba98765432a0'], securityGroupIds: ['sg-0fedcba9876543210'], publiclyAccessible: true }).expect(200);
    expect(bad.body.data.valid).toBe(false);
    expect(bad.body.data.checks.filter((c: { status: string }) => c.status === 'FAIL').map((c: { id: string }) => c.id)).toEqual(
      expect.arrayContaining(['SUBNETS_IN_VPC', 'AVAILABILITY_ZONES', 'SECURITY_GROUPS_IN_VPC', 'PRIVATE_CONNECTIVITY']),
    );
  });

  it('creates private VPCs/subnets/security groups and guarded rules', async () => {
    await operator.post(`${scope}/vpcs`, { name: 'public-range', cidrBlock: '8.8.0.0/16' }).expect(422);
    const vpc = await operator.post(`${scope}/vpcs`, { name: 'etl', cidrBlock: '10.20.0.0/16' }).expect(201);
    const vpcId = vpc.body.data.vpcId;
    await operator.post(`${scope}/subnets`, { vpcId, name: 'outside', availabilityZone: 'us-east-1a', cidrBlock: '10.30.0.0/24' }).expect(422);
    await operator.post(`${scope}/subnets`, { vpcId, name: 'pub', availabilityZone: 'us-east-1a', cidrBlock: '10.20.1.0/24', isPublic: true }).expect(422);
    await operator.post(`${scope}/subnets`, { vpcId, name: 'a', availabilityZone: 'us-east-1a', cidrBlock: '10.20.1.0/24' }).expect(201);
    const overlap = await operator.post(`${scope}/subnets`, { vpcId, name: 'b', availabilityZone: 'us-east-1b', cidrBlock: '10.20.1.0/25' }).expect(422);
    expect(overlap.body.error.fieldErrors[0].code).toBe('CIDR_OVERLAP');
    const sg = await operator.post(`${scope}/security-groups`, { vpcId, groupName: 'etl-redshift', description: 'ETL access' }).expect(201);
    const sgId = sg.body.data.groupId;
    const open = await operator.post(`${scope}/security-groups/${sgId}/rules`, { direction: 'INGRESS', protocol: 'tcp', fromPort: 5439, toPort: 5439, cidr: '0.0.0.0/0' }).expect(422);
    expect(open.body.error.fieldErrors[0].code).toBe('PUBLIC_INGRESS_NOT_ALLOWED');
    await operator.post(`${scope}/security-groups/${sgId}/rules`, { direction: 'INGRESS', protocol: 'tcp', fromPort: 5439, toPort: 5439, referencedGroupId: 'sg-0123456789abcdef0' }).expect(422);
    const rule = await operator.post(`${scope}/security-groups/${sgId}/rules`, { direction: 'INGRESS', protocol: 'tcp', fromPort: 5439, toPort: 5439, cidr: '10.20.0.0/16' }).expect(201);
    await operator.del(`${scope}/security-groups/${sgId}/rules/${rule.body.data.ruleId}`).expect(412);
    const conf = await operator.post(`${scope}/confirmations`, { action: 'DELETE_SECURITY_GROUP_RULE', resourceName: `${sgId}/${rule.body.data.ruleId}` }).expect(201);
    await operator.del(`${scope}/security-groups/${sgId}/rules/${rule.body.data.ruleId}`, undefined, { 'X-Confirmation-Id': conf.body.data.confirmationId }).expect(204);
  });
});

describe('security configuration', () => {
  it('lists usable KMS keys and secret metadata only', async () => {
    const keys = await admin.get(`${scope}/kms/keys`).expect(200);
    expect(keys.body.data.map((k: { alias: string }) => k.alias).sort()).toEqual(['alias/aws/redshift', 'alias/redshift-console-dev']);
    const created = track(await admin.post(`${scope}/secrets`, { name: 'redshift/etl/loader', username: 'loader', kmsKeyId: 'alias/redshift-console-dev' }).expect(201));
    expect(created.body.data).toEqual({ arn: expect.stringContaining('secret:redshift/etl/loader'), name: 'redshift/etl/loader', kmsKeyId: 'alias/redshift-console-dev', createdAt: expect.any(String) });
    const list = track(await admin.get(`${scope}/secrets`).expect(200));
    for (const s of list.body.data) expect(Object.keys(s).sort()).toEqual(expect.arrayContaining(['arn', 'name']));
    expect(list.text).not.toMatch(/"(password|secretString|SecretString)"/);
    await admin.post(`${scope}/secrets`, { name: 'x', username: 'u', kmsKeyId: 'alias/disabled-key' }).expect(422);
  });

  it('reads and updates namespace security settings', async () => {
    const s = await admin.get(`${scope}/security/analytics`).expect(200);
    expect(s.body.data).toMatchObject({ encryptionMode: 'AWS_MANAGED', requireSsl: true, auditLogging: true, iamAuthEnabled: true });
    h.provider.settle(accountNumber, 'us-east-1');
    const u = await admin.patch(`${scope}/security/analytics`, { encryptionMode: 'CUSTOMER_MANAGED', kmsKeyId: 'alias/redshift-console-dev', auditLogging: true, requireSsl: true }).expect(200);
    expect(u.body.data).toMatchObject({ encryptionMode: 'CUSTOMER_MANAGED', kmsKeyId: 'alias/redshift-console-dev' });
    h.provider.settle(accountNumber, 'us-east-1');
    await admin.patch(`${scope}/security/analytics`, { encryptionMode: 'CUSTOMER_MANAGED' }).expect(422);
    await operator.patch(`${scope}/security/analytics`, { requireSsl: false }).expect(403);
  });

  it('manages database principals and grants through audited operations', async () => {
    h.provider.settle(accountNumber, 'us-east-1');
    const create = await admin.post(`${scope}/database-principals`, { namespaceName: 'analytics', name: 'reporting', type: 'ROLE', readOnly: true }).expect(202);
    expect((await h.runJob(create.body.data.operationId)).status).toBe('SUCCEEDED');
    const list = await admin.get(`${scope}/database-principals?namespaceName=analytics`).expect(200);
    expect(list.body.data).toEqual(expect.arrayContaining([{ name: 'reporting', type: 'ROLE', namespaceName: 'analytics' }, { name: 'warehouse_admin', type: 'USER', namespaceName: 'analytics' }]));
    const grant = await admin.put(`${scope}/database-grants`, { namespaceName: 'analytics', principalName: 'reporting', principalType: 'ROLE', schema: 'sales', privileges: ['USAGE', 'SELECT'] }).expect(202);
    expect((await h.runJob(grant.body.data.operationId)).status).toBe('SUCCEEDED');
    const missing = await admin.put(`${scope}/database-grants`, { namespaceName: 'analytics', principalName: 'nobody', principalType: 'USER', schema: 'sales', privileges: ['SELECT'] }).expect(202);
    expect((await h.runJob(missing.body.data.operationId)).status).toBe('FAILED');
    await admin.post(`${scope}/database-principals`, { namespaceName: 'analytics', name: 'x"; drop', type: 'USER' }).expect(400);
    await operator.put(`${scope}/database-grants`, {}).expect(403);
  });
});

describe('RDS discovery, connectivity tests and integrations', () => {
  it('discovers databases and categorizes connection test failures', async () => {
    const dbs = await operator.get(`${scope}/rds/databases`).expect(200);
    expect(dbs.body.data.find((d: { id: string }) => d.id === 'orders-postgres')).toMatchObject({ engine: 'postgres', federatedQuerySupported: true });
    const secret = `arn:aws:secretsmanager:us-east-1:${accountNumber}:secret:rds/orders/readonly-AbCdEf`;
    const ok = await operator.post(`${scope}/rds/connections/test`, { databaseId: 'orders-postgres', secretArn: secret, workgroupName: 'analytics-workgroup' }).expect(200);
    // Prerequisite check only: never claims an authenticated connection.
    expect(ok.body.data).toMatchObject({ verification: 'PREREQUISITES_ONLY', prerequisitesMet: true, authenticationVerified: false, category: 'PREREQUISITES_MET' });
    expect(ok.body.data).not.toHaveProperty('reachable');
    expect(ok.body.data.message).toMatch(/not verified/);
    const audit = await h.prisma.auditLog.findFirst({ where: { action: 'RDS_CONNECTION_PREREQUISITES_CHECKED' }, orderBy: { createdAt: 'desc' } });
    expect(audit?.details).toMatchObject({ authenticationVerified: false });
    expect(await h.prisma.auditLog.count({ where: { action: 'RDS_CONNECTION_TESTED' } })).toBe(0);
    const net = await operator.post(`${scope}/rds/connections/test`, { databaseId: 'legacy-mysql', secretArn: secret, workgroupName: 'analytics-workgroup' }).expect(200);
    expect(net.body.data).toMatchObject({ prerequisitesMet: false, authenticationVerified: false, category: 'NETWORK' });
    const auth = await operator.post(`${scope}/rds/connections/test`, { databaseId: 'orders-postgres', secretArn: `arn:aws:secretsmanager:us-east-1:${accountNumber}:secret:missing-AbCdEf`, workgroupName: 'analytics-workgroup' }).expect(200);
    expect(auth.body.data).toMatchObject({ prerequisitesMet: false, authenticationVerified: false, category: 'AUTHENTICATION' });
    const compat = await operator.post(`${scope}/rds/connections/test`, { databaseId: 'reporting-oracle', secretArn: secret, workgroupName: 'analytics-workgroup' }).expect(200);
    expect(compat.body.data.category).toBe('COMPATIBILITY');
  });

  it('creates and removes a federated-query integration', async () => {
    h.provider.settle(accountNumber, 'us-east-1');
    const secret = `arn:aws:secretsmanager:us-east-1:${accountNumber}:secret:rds/orders/readonly-AbCdEf`;
    const created = await operator.post(`${scope}/rds/integrations`, { name: 'Orders', sourceArn: `arn:aws:rds:us-east-1:${accountNumber}:db:orders-postgres`, targetNamespaceName: 'analytics', secretArn: secret, externalSchemaName: 'orders_pg' }).expect(202);
    expect((await h.runJob(created.body.data.operationId)).status).toBe('SUCCEEDED');
    const list = await operator.get(`${scope}/rds/integrations`).expect(200);
    expect(list.body.data[0]).toMatchObject({ id: created.body.data.integrationId, status: 'AVAILABLE', externalSchemaName: 'orders_pg', type: 'FEDERATED_QUERY' });
    await operator.post(`${scope}/rds/integrations`, { name: 'Dup', sourceArn: `arn:aws:rds:us-east-1:${accountNumber}:db:orders-postgres`, targetNamespaceName: 'analytics', secretArn: secret, externalSchemaName: 'orders_pg' }).expect(409);
    const id = created.body.data.integrationId;
    const conf = await operator.post(`${scope}/confirmations`, { action: 'DELETE_RDS_INTEGRATION', resourceName: id }).expect(201);
    const del = await operator.del(`${scope}/rds/integrations/${id}`, undefined, { 'X-Confirmation-Id': conf.body.data.confirmationId }).expect(202);
    expect((await h.runJob(del.body.data.operationId)).status).toBe('SUCCEEDED');
    expect((await operator.get(`${scope}/rds/integrations`)).body.data).toEqual([]);
    expect(await schemaNames()).not.toContain('orders_pg');
  });

  const secretFor = () => `arn:aws:secretsmanager:us-east-1:${accountNumber}:secret:rds/orders/readonly-AbCdEf`;
  const integrationBody = (externalSchemaName: string) => ({ name: externalSchemaName, sourceArn: `arn:aws:rds:us-east-1:${accountNumber}:db:orders-postgres`, targetNamespaceName: 'analytics', secretArn: secretFor(), externalSchemaName });
  async function schemaNames(): Promise<string[]> {
    const engineer = await h.login('engineer');
    const res = await engineer.get(`${scope}/catalog?workgroupName=analytics-workgroup&database=warehouse`).expect(200);
    return res.body.data.map((s: { name: string }) => s.name);
  }
  async function runSql(sql: string) {
    const engineer = await h.login('engineer');
    const sub = await engineer.post(`${scope}/queries`, { workgroupName: 'analytics-workgroup', database: 'warehouse', authenticationMode: 'IAM', sql }).expect(202);
    for (let i = 0; i < 10; i++) {
      const r = await engineer.get(`${scope}/queries/${sub.body.data.queryId}`).expect(200);
      if (r.body.data.status === 'FINISHED') return;
      if (['FAILED', 'ABORTED'].includes(r.body.data.status)) throw new Error(r.body.data.errorMessage);
    }
    throw new Error('statement did not finish');
  }
  async function deleteIntegration(id: string) {
    const conf = await operator.post(`${scope}/confirmations`, { action: 'DELETE_RDS_INTEGRATION', resourceName: id }).expect(201);
    const del = await operator.del(`${scope}/rds/integrations/${id}`, undefined, { 'X-Confirmation-Id': conf.body.data.confirmationId }).expect(202);
    return h.runJob(del.body.data.operationId);
  }

  it('rejects integrations whose external schema already exists in the database', async () => {
    h.provider.settle(accountNumber, 'us-east-1');
    expect(await schemaNames()).toContain('sales');
    const res = await operator.post(`${scope}/rds/integrations`, integrationBody('sales')).expect(409);
    expect(res.body.error.fieldErrors).toEqual([expect.objectContaining({ field: 'externalSchemaName', code: 'SCHEMA_EXISTS' })]);
    expect((await operator.get(`${scope}/rds/integrations`)).body.data).toEqual([]);
  });

  it('never drops a schema created by someone else between validation and execution', async () => {
    h.provider.settle(accountNumber, 'us-east-1');
    const created = await operator.post(`${scope}/rds/integrations`, integrationBody('race_schema')).expect(202);
    // A pre-existing schema appears after the API check but before the worker runs.
    await runSql(`CREATE EXTERNAL SCHEMA "race_schema" FROM POSTGRES DATABASE 'unrelated' SCHEMA 'public' URI 'other.example.com' PORT 5432 IAM_ROLE '${ROLE(accountNumber)}' SECRET_ARN '${secretFor()}'`);
    expect((await h.runJob(created.body.data.operationId)).status).toBe('FAILED');
    const id = created.body.data.integrationId;
    const row = await h.prisma.rdsIntegration.findUniqueOrThrow({ where: { id } });
    expect(row).toMatchObject({ status: 'FAILED', schemaOwned: false });
    expect((await deleteIntegration(id)).status).toBe('SUCCEEDED');
    expect(await schemaNames()).toContain('race_schema');
    const audit = await h.prisma.auditLog.findFirst({ where: { action: 'RDS_INTEGRATION_DELETE_REQUESTED' }, orderBy: { createdAt: 'desc' } });
    expect(audit?.details).toMatchObject({ externalSchema: 'race_schema', schemaDropped: false });
    await runSql('DROP SCHEMA "race_schema"');
  });

  it('re-validates ownership before dropping and refuses mismatched schemas', async () => {
    h.provider.settle(accountNumber, 'us-east-1');
    const created = await operator.post(`${scope}/rds/integrations`, integrationBody('owned_schema')).expect(202);
    expect((await h.runJob(created.body.data.operationId)).status).toBe('SUCCEEDED');
    const id = created.body.data.integrationId;
    expect(await h.prisma.rdsIntegration.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'AVAILABLE', schemaOwned: true });
    // The schema is replaced out of band with one pointing at a different source.
    await runSql('DROP SCHEMA "owned_schema"');
    await runSql(`CREATE EXTERNAL SCHEMA "owned_schema" FROM POSTGRES DATABASE 'unrelated' SCHEMA 'public' URI 'other.example.com' PORT 5432 IAM_ROLE '${ROLE(accountNumber)}' SECRET_ARN '${secretFor()}'`);
    const failed = await deleteIntegration(id);
    expect(failed).toMatchObject({ status: 'FAILED', errorCode: 'SCHEMA_OWNERSHIP_MISMATCH' });
    expect(await schemaNames()).toContain('owned_schema');
    expect((await h.prisma.rdsIntegration.findUniqueOrThrow({ where: { id } })).status).toBe('AVAILABLE');
    await runSql('DROP SCHEMA "owned_schema"');
    // A schema that is already gone is treated as removed without issuing DROP.
    expect((await deleteIntegration(id)).status).toBe('SUCCEEDED');
    expect((await h.prisma.rdsIntegration.findUniqueOrThrow({ where: { id } })).status).toBe('DELETED');
  });
});

describe('monitoring, cost estimates and audit', () => {
  it('returns time-series metrics and marks missing data as unavailable (not zero)', async () => {
    const end = new Date('2026-12-01T12:00:00Z');
    const start = new Date('2026-12-01T09:00:00Z');
    const res = await operator.get(`${scope}/metrics?workgroupName=analytics-workgroup&metrics=ComputeCapacity,QueriesCompleted&startTime=${start.toISOString()}&endTime=${end.toISOString()}`).expect(200);
    expect(res.body.data).toMatchObject({ periodSeconds: 60, startTime: start.toISOString(), endTime: end.toISOString() });
    expect(res.body.data.series.map((s: { id: string }) => s.id)).toEqual(['analytics-workgroup:ComputeCapacity', 'analytics-workgroup:QueriesCompleted']);
    expect(res.body.data.series[0].available).toBe(true);
    expect(res.body.data.series[0].points.length).toBeGreaterThan(100);
    await operator.get(`${scope}/metrics?startTime=${end.toISOString()}&endTime=${start.toISOString()}`).expect(400);
    await operator.get(`${scope}/metrics?metrics=CPU`).expect(400);
  });

  it('estimates costs with decimal strings and explicit assumptions', async () => {
    const res = await operator.get(`${scope}/cost-estimates`).expect(200);
    expect(res.body.data).toMatchObject({ available: true, currency: 'USD', estimatedMonthToDateAmount: expect.stringMatching(/^\d+\.\d{2}$/), projectedMonthlyAmount: expect.stringMatching(/^\d+\.\d{2}$/) });
    expect(res.body.data.assumptions.length).toBeGreaterThan(0);
    const other = await h.registerAccount(admin, { regions: ['us-west-1'] });
    const unavailable = await admin.get(`${other.scope}/cost-estimates`).expect(200);
    expect(unavailable.body.data).toMatchObject({ available: false });
  });

  it('exposes audit events to auditors only, with redacted details and keyset pagination', async () => {
    const auditor = await h.login('auditor');
    const page = await auditor.get(`${scope}/audit-logs?limit=5`).expect(200);
    expect(page.body.data).toHaveLength(5);
    expect(page.body.meta.nextCursor).toBeDefined();
    const next = await auditor.get(`${scope}/audit-logs?limit=5&cursor=${page.body.meta.nextCursor}`).expect(200);
    expect(next.body.data[0].id).not.toBe(page.body.data[4].id);
    const denied = await auditor.get(`${scope}/audit-logs?outcome=DENIED`).expect(200);
    expect(denied.body.data.every((e: { outcome: string }) => e.outcome === 'DENIED')).toBe(true);
    await operator.get(`${scope}/audit-logs`).expect(403);
  });
});

describe('secret isolation (AC-18)', () => {
  it('never returns or logs credentials, temporary keys, session tokens or query text', async () => {
    const all = responses.join('\n');
    expect(all).not.toMatch(/AKIA|ASIA[A-Z0-9]{16}/);
    expect(all).not.toMatch(/"password"\s*:/i);
    const logs = h.logs.join('\n');
    expect(logs).not.toContain(admin.cookies.find((c) => c.startsWith('rc_session='))!.split('=')[1]);
    expect(logs).not.toContain(admin.csrf);
    expect(logs).not.toMatch(/SELECT \* FROM public\.orders/);
    const sessions = await h.prisma.session.findMany();
    const rawToken = admin.cookies.find((c) => c.startsWith('rc_session='))!.split('=')[1];
    expect(sessions.some((s) => s.tokenHash === rawToken)).toBe(false);
  });
});
