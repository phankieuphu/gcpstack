import type { IamRole, SecurityGroup, Subnet, Vpc } from '@redshift-console/aws-provider';
import { describe, expect, it } from 'vitest';
import {
  cidrContains,
  evaluateNetwork,
  trustsRedshift,
  validateAdminUsername,
  validateCapacity,
  validateDatabaseName,
  validateIamRoles,
  validateKmsKey,
  validateTags,
} from '../src';

const policy = { maxBaseCapacity: 128, maxMaxCapacity: 512 };

describe('validateCapacity', () => {
  it.each([
    [32, 128, []],
    [8, undefined, []],
    [12, 128, ['CAPACITY_INVALID']],
    [0, undefined, ['CAPACITY_INVALID']],
    [2048, undefined, ['CAPACITY_INVALID']],
    [256, undefined, ['CAPACITY_EXCEEDS_POLICY']],
    [64, 32, ['MAX_CAPACITY_BELOW_BASE']],
    [32, 1024, ['CAPACITY_EXCEEDS_POLICY']],
    [32, 100, ['CAPACITY_INVALID']],
  ])('base %s max %s → %j', (base, max, codes) => {
    expect(validateCapacity(base, max, policy).map((e) => e.code)).toEqual(codes);
  });
});

describe('names and tags', () => {
  it('validates database names and administrator user names', () => {
    expect(validateDatabaseName('warehouse')).toEqual([]);
    expect(validateDatabaseName('Warehouse')[0].code).toBe('DATABASE_NAME_INVALID');
    expect(validateDatabaseName('template0')[0].code).toBe('DATABASE_NAME_RESERVED');
    expect(validateAdminUsername('warehouse_admin')).toEqual([]);
    expect(validateAdminUsername('rdsdb')[0].code).toBe('ADMIN_USERNAME_RESERVED');
    expect(validateAdminUsername('1admin')[0].code).toBe('ADMIN_USERNAME_INVALID');
  });
  it('reserves console-managed tag keys', () => {
    expect(validateTags({ Environment: 'dev' })).toEqual([]);
    expect(validateTags({ OperationId: 'x', 'rc:owner': 'y' })[0].code).toBe('TAG_KEY_RESERVED');
  });
});

const trusted: IamRole = {
  id: 'AROA1',
  name: 'RedshiftDataRole',
  arn: 'arn:aws:iam::123456789012:role/RedshiftDataRole',
  path: '/',
  trustPolicy: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: { Service: 'redshift-serverless.amazonaws.com' }, Action: 'sts:AssumeRole' }] },
};
const lambda: IamRole = { ...trusted, name: 'Lambda', arn: 'arn:aws:iam::123456789012:role/Lambda', trustPolicy: { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }] } };

describe('IAM role eligibility', () => {
  it('detects Redshift trust', () => {
    expect(trustsRedshift(trusted.trustPolicy)).toBe(true);
    expect(trustsRedshift(lambda.trustPolicy)).toBe(false);
    expect(trustsRedshift({ Version: '2012-10-17', Statement: [{ Effect: 'Deny', Principal: { Service: 'redshift.amazonaws.com' }, Action: 'sts:AssumeRole' }] })).toBe(false);
    expect(trustsRedshift(undefined)).toBe(false);
  });

  it('reports missing, foreign, untrusted and unassociated default roles', () => {
    const roles = new Map<string, IamRole | undefined>([
      [trusted.arn, trusted],
      [lambda.arn, lambda],
      ['arn:aws:iam::123456789012:role/Missing', undefined],
    ]);
    const report = validateIamRoles({
      accountNumber: '123456789012',
      roleArns: [trusted.arn, lambda.arn, 'arn:aws:iam::123456789012:role/Missing', 'arn:aws:iam::999999999999:role/Other'],
      defaultRoleArn: 'arn:aws:iam::123456789012:role/NotListed',
      roles,
    });
    expect(report.errors.map((e) => e.code).sort()).toEqual(['DEFAULT_ROLE_NOT_ASSOCIATED', 'IAM_ROLE_ACCOUNT_MISMATCH', 'IAM_ROLE_NOT_FOUND', 'IAM_ROLE_TRUST_INVALID']);
  });

  it('warns when no role is associated', () => {
    expect(validateIamRoles({ accountNumber: '123456789012', roleArns: [], roles: new Map() }).warnings[0].code).toBe('NO_IAM_ROLES');
  });
});

describe('KMS key checks', () => {
  const key = { keyId: 'k', arn: 'arn', keyState: 'Enabled', manager: 'CUSTOMER' as const, keySpec: 'SYMMETRIC_DEFAULT', keyUsage: 'ENCRYPT_DECRYPT' };
  it('accepts enabled symmetric keys only', () => {
    expect(validateKmsKey(key)).toEqual([]);
    expect(validateKmsKey(undefined)[0].code).toBe('KMS_KEY_NOT_FOUND');
    expect(validateKmsKey({ ...key, keyState: 'Disabled' })[0].code).toBe('KMS_KEY_NOT_ENABLED');
    expect(validateKmsKey({ ...key, keySpec: 'RSA_2048' })[0].code).toBe('KMS_KEY_UNSUPPORTED');
  });
});

describe('network evaluation', () => {
  const vpc: Vpc = { vpcId: 'vpc-0123456789abcdef0', cidrBlock: '10.0.0.0/16', state: 'available', isDefault: false };
  const subnet = (id: string, az: string, vpcId = vpc.vpcId, free = 250): Subnet => ({ subnetId: id, vpcId, availabilityZone: az, cidrBlock: '10.0.0.0/24', availableIpAddressCount: free, isPublic: false });
  const sg = (id: string, vpcId = vpc.vpcId, cidr = '10.0.0.0/16'): SecurityGroup => ({ groupId: id, vpcId, groupName: id, description: '', rules: [{ ruleId: 'r', direction: 'INGRESS', protocol: 'tcp', fromPort: 5439, toPort: 5439, cidr }] });
  const policy = { allowPublicWorkgroups: false, minAvailabilityZones: 3 };
  const subnets = [subnet('subnet-a', 'us-east-1a'), subnet('subnet-b', 'us-east-1b'), subnet('subnet-c', 'us-east-1c')];

  it('passes a private three-AZ configuration', () => {
    const r = evaluateNetwork({ vpcId: vpc.vpcId, vpc, subnetIds: ['subnet-a', 'subnet-b', 'subnet-c'], subnets, securityGroupIds: ['sg-1'], securityGroups: [sg('sg-1')], publiclyAccessible: false, policy });
    expect(r.errors).toEqual([]);
    expect(r.checks.every((c) => c.status === 'PASS')).toBe(true);
  });

  it('rejects subnets and security groups from another VPC (SUBNET_VPC_MISMATCH)', () => {
    const r = evaluateNetwork({
      vpcId: vpc.vpcId,
      vpc,
      subnetIds: ['subnet-a', 'subnet-b', 'subnet-x'],
      subnets: [...subnets, subnet('subnet-x', 'us-east-1c', 'vpc-other')],
      securityGroupIds: ['sg-x'],
      securityGroups: [sg('sg-x', 'vpc-other')],
      publiclyAccessible: false,
      policy,
    });
    const codes = r.errors.map((e) => e.code);
    expect(codes).toContain('SUBNET_VPC_MISMATCH');
    expect(codes).toContain('SECURITY_GROUP_VPC_MISMATCH');
    expect(codes).toContain('INSUFFICIENT_AVAILABILITY_ZONES');
    expect(r.errors.find((e) => e.code === 'SUBNET_VPC_MISMATCH')!.field).toBe('network.subnetIds');
  });

  it('reports missing resources, exhausted subnets and public access by policy', () => {
    const r = evaluateNetwork({
      vpcId: vpc.vpcId,
      vpc: undefined,
      subnetIds: ['subnet-a', 'subnet-b', 'subnet-c', 'subnet-missing'],
      subnets: [subnet('subnet-a', 'us-east-1a', vpc.vpcId, 2), subnet('subnet-b', 'us-east-1b', vpc.vpcId, 10), subnets[2]],
      securityGroupIds: ['sg-missing'],
      securityGroups: [],
      publiclyAccessible: true,
      policy,
    });
    const codes = r.errors.map((e) => e.code);
    expect(codes).toEqual(expect.arrayContaining(['VPC_NOT_FOUND', 'SUBNET_NOT_FOUND', 'SUBNET_IP_EXHAUSTED', 'SECURITY_GROUP_NOT_FOUND', 'PUBLIC_ACCESS_NOT_ALLOWED']));
    expect(r.warnings.map((w) => w.code)).toContain('SUBNET_LOW_IP');
  });

  it('warns about missing or open Redshift ingress and allowed public access', () => {
    const noIngress = { ...sg('sg-1'), rules: [] };
    const r1 = evaluateNetwork({ vpcId: vpc.vpcId, vpc, subnetIds: ['subnet-a', 'subnet-b', 'subnet-c'], subnets, securityGroupIds: ['sg-1'], securityGroups: [noIngress], publiclyAccessible: false, policy });
    expect(r1.errors).toEqual([]);
    expect(r1.warnings.map((w) => w.code)).toEqual(['NO_REDSHIFT_INGRESS']);
    const r2 = evaluateNetwork({ vpcId: vpc.vpcId, vpc, subnetIds: ['subnet-a', 'subnet-b', 'subnet-c'], subnets, securityGroupIds: ['sg-1'], securityGroups: [sg('sg-1', vpc.vpcId, '0.0.0.0/0')], publiclyAccessible: true, policy: { ...policy, allowPublicWorkgroups: true } });
    expect(r2.warnings.map((w) => w.code)).toEqual(['OPEN_INGRESS', 'PUBLIC_ACCESS', 'NO_PUBLIC_SUBNET']);
  });

  it('computes CIDR containment', () => {
    expect(cidrContains('10.0.0.0/16', '10.0.5.0/24')).toBe(true);
    expect(cidrContains('10.0.0.0/16', '10.1.0.0/24')).toBe(false);
    expect(cidrContains('10.0.0.0/24', '10.0.0.0/16')).toBe(false);
    expect(cidrContains('0.0.0.0/0', '192.168.1.0/24')).toBe(true);
  });
});
