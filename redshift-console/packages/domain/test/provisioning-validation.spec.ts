import { AwsContext, MockAwsProvider } from '@redshift-console/aws-provider';
import type { ProvisioningRequest } from '@redshift-console/api-contract';
import { describe, expect, it } from 'vitest';
import { ProvisioningPolicy, validateProvisioning } from '../src';

const ctx: AwsContext = { accountNumber: '123456789012', region: 'us-east-1', roleArn: 'arn:aws:iam::123456789012:role/ConsoleRole', requestId: 't' };
const policy: ProvisioningPolicy = { capacity: { maxBaseCapacity: 128, maxMaxCapacity: 512 }, network: { allowPublicWorkgroups: false, minAvailabilityZones: 3 }, serverlessRegions: ['us-east-1'] };
const ROLE = 'arn:aws:iam::123456789012:role/RedshiftDataRole';

export function request(overrides: Partial<ProvisioningRequest> = {}): ProvisioningRequest {
  return {
    namespace: { mode: 'CREATE', name: 'sales', databaseName: 'warehouse', adminUsername: 'warehouse_admin', credentialMode: 'AWS_MANAGED', iamRoleArns: [ROLE], defaultIamRoleArn: ROLE },
    workgroup: { name: 'sales-workgroup', baseCapacity: 32, maxCapacity: 128 },
    network: { vpcId: 'vpc-0123456789abcdef0', subnetIds: ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1', 'subnet-0123456789abcdef2'], securityGroupIds: ['sg-0123456789abcdef0'], publiclyAccessible: false },
    security: { encryptionMode: 'AWS_MANAGED', requireSsl: true, auditLogging: true },
    tags: { Environment: 'development' },
    costAcknowledged: true,
    ...overrides,
  };
}

describe('validateProvisioning (against deterministic mock AWS state)', () => {
  it('accepts a valid private configuration and estimates cost', async () => {
    const r = await validateProvisioning(new MockAwsProvider(), ctx, request(), policy);
    expect(r.errors).toEqual([]);
    expect(r.valid).toBe(true);
    expect(r.estimatedHourlyCost).toMatchObject({ minAmount: '12.00', maxAmount: '48.00' });
    expect(r.warnings.map((w) => w.code)).toContain('BILLABLE_RESOURCE');
    expect(r.warnings.map((w) => w.code)).toContain('NO_USAGE_LIMIT');
  });

  it('reports SUBNET_VPC_MISMATCH for subnets of another VPC', async () => {
    const r = await validateProvisioning(new MockAwsProvider(), ctx, request({ network: { ...request().network, subnetIds: ['subnet-0123456789abcdef0', 'subnet-0123456789abcdef1', 'subnet-0fedcba98765432a0'] } }), policy);
    expect(r.valid).toBe(false);
    expect(r.errors).toContainEqual(expect.objectContaining({ field: 'network.subnetIds', code: 'SUBNET_VPC_MISMATCH' }));
  });

  it('requires cost acknowledgement, supported region and available names', async () => {
    const r = await validateProvisioning(
      new MockAwsProvider(),
      { ...ctx, region: 'us-west-1' },
      request({ costAcknowledged: false, namespace: { ...request().namespace, name: 'analytics' } }),
      policy,
    );
    expect(r.errors.map((e) => e.code)).toEqual(expect.arrayContaining(['REGION_UNSUPPORTED', 'COST_ACKNOWLEDGEMENT_REQUIRED']));
    const r2 = await validateProvisioning(new MockAwsProvider(), ctx, request({ namespace: { ...request().namespace, name: 'analytics' }, workgroup: { ...request().workgroup, name: 'analytics-workgroup' } }), policy);
    expect(r2.errors.map((e) => e.code)).toEqual(expect.arrayContaining(['NAMESPACE_EXISTS', 'WORKGROUP_EXISTS']));
  });

  it('validates reuse mode, IAM trust and KMS keys', async () => {
    const reuse = await validateProvisioning(new MockAwsProvider(), ctx, request({ namespace: { mode: 'REUSE', name: 'analytics', iamRoleArns: [] } }), policy);
    expect(reuse.errors.map((e) => e.code)).toEqual(['NAMESPACE_HAS_WORKGROUP']);
    const badRole = await validateProvisioning(
      new MockAwsProvider(),
      ctx,
      request({ namespace: { ...request().namespace, iamRoleArns: ['arn:aws:iam::123456789012:role/LambdaExecutionRole'], defaultIamRoleArn: undefined } }),
      policy,
    );
    expect(badRole.errors.map((e) => e.code)).toEqual(['IAM_ROLE_TRUST_INVALID']);
    const kms = await validateProvisioning(new MockAwsProvider(), ctx, request({ security: { encryptionMode: 'CUSTOMER_MANAGED', kmsKeyId: 'alias/disabled-key', requireSsl: true, auditLogging: true } }), policy);
    expect(kms.errors.map((e) => e.code)).toEqual(['KMS_KEY_NOT_ENABLED']);
  });
});
