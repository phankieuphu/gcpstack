import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { APPLICATION_ROLES, confirmationRequest, executeQueryRequest, exportRequest, metricsQuery, PERMISSIONS, provisioningRequest, registerAccountRequest, ROLE_PERMISSIONS } from '../src';

describe('permission catalogue', () => {
  it('matches the permissions seeded by migration 002', () => {
    const sql = readFileSync(path.resolve(__dirname, '../../database/migrations/002_authorization/up.sql'), 'utf8');
    const seeded = [...sql.matchAll(/\('([a-z0-9:]+)', '/g)].map((m) => m[1]);
    expect(seeded.sort()).toEqual([...PERMISSIONS].sort());
  });

  it('assigns only known permissions, and least privilege to analysts and viewers', () => {
    for (const role of APPLICATION_ROLES) for (const p of ROLE_PERMISSIONS[role]) expect(PERMISSIONS).toContain(p);
    expect(ROLE_PERMISSIONS.Analyst).not.toContain('query:privileged');
    expect(ROLE_PERMISSIONS.Viewer.some((p) => /write|delete|manage|provision|execute/.test(p))).toBe(false);
    expect(ROLE_PERMISSIONS.Auditor).toContain('audit:read');
    expect(ROLE_PERMISSIONS['Data Engineer']).toContain('data:import');
  });
});

describe('request schemas', () => {
  it('parses the provisioning example from the contract with defaults', () => {
    const r = provisioningRequest.parse({
      namespace: { mode: 'CREATE', name: 'analytics', databaseName: 'warehouse', adminUsername: 'warehouse_admin', credentialMode: 'AWS_MANAGED', iamRoleArns: ['arn:aws:iam::123456789012:role/RedshiftDataRole'] },
      workgroup: { name: 'analytics-workgroup', baseCapacity: 32, maxCapacity: 128 },
      network: { vpcId: 'vpc-0123456789abcdef0', subnetIds: ['subnet-0123456789abcdef0'], securityGroupIds: ['sg-0123456789abcdef0'] },
      security: {},
      costAcknowledged: true,
    });
    expect(r.network.publiclyAccessible).toBe(false);
    expect(r.security).toEqual({ encryptionMode: 'AWS_MANAGED', requireSsl: true, auditLogging: true });
    expect(r.tags).toEqual({});
  });

  it('rejects malformed identifiers', () => {
    expect(registerAccountRequest.safeParse({ accountNumber: '123', roleArn: 'arn:aws:iam::123456789012:role/x' }).success).toBe(false);
    expect(registerAccountRequest.safeParse({ accountNumber: '123456789012', roleArn: 'not-an-arn' }).success).toBe(false);
    expect(provisioningRequest.safeParse({ namespace: { mode: 'CREATE', name: 'Bad_Name' } }).success).toBe(false);
  });

  it('requires secretArn for Secrets Manager query authentication', () => {
    expect(executeQueryRequest.safeParse({ workgroupName: 'abc', database: 'dev', authenticationMode: 'SECRETS_MANAGER', sql: 'select 1' }).success).toBe(false);
    expect(executeQueryRequest.parse({ workgroupName: 'abc', database: 'dev', sql: 'select 1' }).authenticationMode).toBe('IAM');
    const secret = 'arn:aws:secretsmanager:us-east-1:123456789012:secret:x-AbCdEf';
    expect(executeQueryRequest.safeParse({ workgroupName: 'abc', database: 'dev', authenticationMode: 'IAM', secretArn: secret, sql: 'select 1' }).success).toBe(false);
    expect(executeQueryRequest.safeParse({ workgroupName: 'abc', database: 'dev', secretArn: secret, sql: 'select 1' }).success).toBe(false);
    expect(executeQueryRequest.safeParse({ workgroupName: 'abc', database: 'dev', authenticationMode: 'SECRETS_MANAGER', secretArn: secret, sql: 'select 1' }).success).toBe(true);
  });

  it('enforces export source rules and confirmation rules', () => {
    const base = { workgroupName: 'abc', database: 'dev', destination: { bucket: 'bkt-1' }, format: 'CSV', iamRoleArn: 'arn:aws:iam::123456789012:role/r' };
    expect(exportRequest.safeParse({ ...base, sourceType: 'TABLE' }).success).toBe(false);
    expect(exportRequest.safeParse({ ...base, sourceType: 'QUERY', sourceSql: 'select 1' }).success).toBe(true);
    expect(confirmationRequest.safeParse({ action: 'DELETE_WORKGROUP', resourceName: 'wg', confirmationText: 'other' }).success).toBe(false);
    expect(confirmationRequest.safeParse({ action: 'DELETE_WORKGROUP', resourceType: 'NAMESPACE', resourceName: 'wg' }).success).toBe(false);
    expect(confirmationRequest.safeParse({ action: 'DELETE_S3_OBJECTS', resourceName: 'bkt-1' }).success).toBe(false);
    expect(confirmationRequest.safeParse({ action: 'DELETE_NAMESPACE', resourceName: 'ns', createFinalSnapshot: true }).success).toBe(false);
  });

  it('parses comma separated metric lists', () => {
    expect(metricsQuery.parse({ metrics: 'ComputeCapacity, QueriesCompleted' }).metrics).toEqual(['ComputeCapacity', 'QueriesCompleted']);
    expect(metricsQuery.safeParse({ metrics: 'CPUUtilization' }).success).toBe(false);
  });
});
