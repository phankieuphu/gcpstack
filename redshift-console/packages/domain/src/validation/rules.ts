/**
 * Pure business-rule validators. They take already-fetched AWS state so they are deterministic
 * and unit-testable; orchestration (fetching state) lives in provisioning.ts.
 */
import type { IamRole, KmsKey, PolicyDocument, SecurityGroup, Subnet, Vpc } from '@redshift-console/aws-provider';
import type { ValidationIssue } from '@redshift-console/api-contract';

export type Issue = ValidationIssue;

export interface ValidationReport {
  errors: Issue[];
  warnings: Issue[];
}

export interface CapacityPolicy {
  /** Spending control: highest base capacity the organization allows. */
  maxBaseCapacity: number;
  /** Spending control: highest max capacity the organization allows. */
  maxMaxCapacity: number;
}

export interface NetworkPolicy {
  allowPublicWorkgroups: boolean;
  minAvailabilityZones: number;
}

export const AWS_MIN_BASE_RPU = 8;
export const AWS_MAX_BASE_RPU = 1024;
export const AWS_MAX_MAX_RPU = 5632;
export const REDSHIFT_PORT = 5439;

const RESERVED_DATABASE_NAMES = new Set(['template0', 'template1', 'padb_harvest', 'sys', 'information_schema', 'pg_catalog', 'pg_internal', 'sys:internal']);
const RESERVED_USERNAMES = new Set(['rdsdb', 'rdsadmin', 'public', 'superuser', 'user', 'sys', 'admin', 'awsuser_reserved']);

export function validateCapacity(base: number, max: number | undefined, policy: CapacityPolicy, prefix = 'workgroup'): Issue[] {
  const errors: Issue[] = [];
  if (!Number.isInteger(base) || base < AWS_MIN_BASE_RPU || base > AWS_MAX_BASE_RPU || base % 8 !== 0) {
    errors.push({
      field: `${prefix}.baseCapacity`,
      code: 'CAPACITY_INVALID',
      message: `Base capacity must be a multiple of 8 between ${AWS_MIN_BASE_RPU} and ${AWS_MAX_BASE_RPU} RPUs.`,
    });
  } else if (base > policy.maxBaseCapacity) {
    errors.push({
      field: `${prefix}.baseCapacity`,
      code: 'CAPACITY_EXCEEDS_POLICY',
      message: `Base capacity ${base} exceeds the organization limit of ${policy.maxBaseCapacity} RPUs.`,
      remediation: 'Select a lower base capacity or ask an administrator to raise the capacity policy.',
    });
  }
  if (max !== undefined) {
    if (!Number.isInteger(max) || max % 8 !== 0 || max > AWS_MAX_MAX_RPU) {
      errors.push({ field: `${prefix}.maxCapacity`, code: 'CAPACITY_INVALID', message: `Maximum capacity must be a multiple of 8 up to ${AWS_MAX_MAX_RPU} RPUs.` });
    } else if (Number.isInteger(base) && max < base) {
      errors.push({ field: `${prefix}.maxCapacity`, code: 'MAX_CAPACITY_BELOW_BASE', message: 'Maximum capacity must be greater than or equal to base capacity.' });
    } else if (max > policy.maxMaxCapacity) {
      errors.push({
        field: `${prefix}.maxCapacity`,
        code: 'CAPACITY_EXCEEDS_POLICY',
        message: `Maximum capacity ${max} exceeds the organization limit of ${policy.maxMaxCapacity} RPUs.`,
      });
    }
  }
  return errors;
}

export function validateDatabaseName(name: string, field = 'namespace.databaseName'): Issue[] {
  if (!/^[a-z_][a-z0-9_$]{0,63}$/.test(name)) {
    return [{ field, code: 'DATABASE_NAME_INVALID', message: 'Database names use 1-64 lowercase letters, digits, underscores or dollar signs and start with a letter or underscore.' }];
  }
  if (RESERVED_DATABASE_NAMES.has(name)) return [{ field, code: 'DATABASE_NAME_RESERVED', message: `"${name}" is a reserved database name.` }];
  return [];
}

export function validateAdminUsername(name: string, field = 'namespace.adminUsername'): Issue[] {
  if (!/^[A-Za-z][A-Za-z0-9_$]{0,127}$/.test(name)) {
    return [{ field, code: 'ADMIN_USERNAME_INVALID', message: 'Administrator user names start with a letter and use up to 128 letters, digits, underscores or dollar signs.' }];
  }
  if (RESERVED_USERNAMES.has(name.toLowerCase())) return [{ field, code: 'ADMIN_USERNAME_RESERVED', message: `"${name}" is a reserved user name.` }];
  return [];
}

export function validateTags(tags: Record<string, string>, field = 'tags'): Issue[] {
  const reserved = Object.keys(tags).filter((k) => /^(aws:|rc:)/i.test(k) || k === 'ManagedBy' || k === 'OperationId' || k === 'CreatedBy');
  return reserved.length
    ? [{ field, code: 'TAG_KEY_RESERVED', message: `Tag keys ${reserved.join(', ')} are managed by the console and cannot be set.` }]
    : [];
}

export function accountOfArn(arn: string): string | undefined {
  return arn.split(':')[4] || undefined;
}

export function trustsRedshift(doc: PolicyDocument | undefined): boolean {
  if (!doc?.Statement) return false;
  return doc.Statement.some((s) => {
    if (s.Effect !== 'Allow') return false;
    const actions = Array.isArray(s.Action) ? s.Action : [s.Action ?? ''];
    if (!actions.some((a) => a === 'sts:AssumeRole' || a === 'sts:*' || a === '*')) return false;
    const principal = s.Principal;
    if (!principal || typeof principal === 'string') return false;
    const services = principal.Service === undefined ? [] : Array.isArray(principal.Service) ? principal.Service : [principal.Service];
    return services.some((svc) => svc === 'redshift.amazonaws.com' || svc === 'redshift-serverless.amazonaws.com');
  });
}

export function validateIamRoles(input: {
  accountNumber: string;
  roleArns: string[];
  defaultRoleArn?: string;
  roles: Map<string, IamRole | undefined>;
  field?: string;
}): ValidationReport {
  const field = input.field ?? 'namespace.iamRoleArns';
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  const seen = new Set<string>();
  for (const arn of input.roleArns) {
    if (seen.has(arn)) {
      warnings.push({ field, code: 'IAM_ROLE_DUPLICATE', message: `${arn} is listed more than once.` });
      continue;
    }
    seen.add(arn);
    if (accountOfArn(arn) !== input.accountNumber) {
      errors.push({ field, code: 'IAM_ROLE_ACCOUNT_MISMATCH', message: `Role ${arn} does not belong to the selected AWS account.` });
      continue;
    }
    const role = input.roles.get(arn);
    if (!role) {
      errors.push({ field, code: 'IAM_ROLE_NOT_FOUND', message: `Role ${arn} was not found.` });
      continue;
    }
    if (!trustsRedshift(role.trustPolicy)) {
      errors.push({
        field,
        code: 'IAM_ROLE_TRUST_INVALID',
        message: `Role ${role.name} does not trust redshift.amazonaws.com or redshift-serverless.amazonaws.com.`,
        remediation: 'Add a trust policy statement allowing the Redshift service principals to assume the role.',
      });
    }
  }
  if (input.defaultRoleArn && !input.roleArns.includes(input.defaultRoleArn)) {
    errors.push({ field: 'namespace.defaultIamRoleArn', code: 'DEFAULT_ROLE_NOT_ASSOCIATED', message: 'The default IAM role must be one of the associated roles.' });
  }
  if (input.roleArns.length === 0) {
    warnings.push({ field, code: 'NO_IAM_ROLES', message: 'Without an associated IAM role the warehouse cannot load from or unload to Amazon S3.' });
  }
  return { errors, warnings };
}

export function validateKmsKey(key: KmsKey | undefined, field = 'security.kmsKeyId'): Issue[] {
  if (!key) return [{ field, code: 'KMS_KEY_NOT_FOUND', message: 'The selected KMS key was not found in this account and region.' }];
  if (key.keyState !== 'Enabled') return [{ field, code: 'KMS_KEY_NOT_ENABLED', message: `The KMS key is ${key.keyState}.` }];
  if (key.keySpec && key.keySpec !== 'SYMMETRIC_DEFAULT') return [{ field, code: 'KMS_KEY_UNSUPPORTED', message: 'Redshift requires a symmetric encryption key.' }];
  if (key.keyUsage && key.keyUsage !== 'ENCRYPT_DECRYPT') return [{ field, code: 'KMS_KEY_UNSUPPORTED', message: 'The KMS key must be usable for encryption and decryption.' }];
  return [];
}

export interface NetworkCheck {
  id: string;
  label: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  message: string;
}

export interface NetworkEvaluation extends ValidationReport {
  checks: NetworkCheck[];
}

function ipToInt(ip: string): number {
  return ip.split('.').reduce((acc, o) => (acc << 8) + Number(o), 0) >>> 0;
}

export function cidrContains(outer: string, inner: string): boolean {
  const [oip, obits] = outer.split('/');
  const [iip, ibits] = inner.split('/');
  if (Number(ibits) < Number(obits)) return false;
  const mask = Number(obits) === 0 ? 0 : (~0 << (32 - Number(obits))) >>> 0;
  return (ipToInt(oip) & mask) === (ipToInt(iip) & mask);
}

function portCovered(rule: { protocol: string; fromPort: number; toPort: number }, port: number): boolean {
  if (rule.protocol === '-1') return true;
  return rule.protocol === 'tcp' && rule.fromPort <= port && rule.toPort >= port;
}

/**
 * Evaluates subnet/security-group compatibility for a Redshift Serverless workgroup.
 * Missing resources (undefined lookups) are reported as errors.
 */
export function evaluateNetwork(input: {
  vpcId: string;
  vpc: Vpc | undefined;
  subnetIds: string[];
  subnets: Subnet[];
  securityGroupIds: string[];
  securityGroups: SecurityGroup[];
  publiclyAccessible: boolean;
  policy: NetworkPolicy;
  fieldPrefix?: string;
}): NetworkEvaluation {
  const p = input.fieldPrefix ?? 'network';
  const errors: Issue[] = [];
  const warnings: Issue[] = [];
  const checks: NetworkCheck[] = [];
  const check = (id: string, label: string, issues: Issue[], warns: Issue[], passMessage: string) => {
    errors.push(...issues);
    warnings.push(...warns);
    checks.push({
      id,
      label,
      status: issues.length ? 'FAIL' : warns.length ? 'WARN' : 'PASS',
      message: issues[0]?.message ?? warns[0]?.message ?? passMessage,
    });
  };

  check('VPC_EXISTS', 'VPC exists', input.vpc ? [] : [{ field: `${p}.vpcId`, code: 'VPC_NOT_FOUND', message: `VPC ${input.vpcId} was not found.` }], [], 'The VPC is available.');

  const byId = new Map(input.subnets.map((s) => [s.subnetId, s]));
  const subnetErrors: Issue[] = [];
  for (const id of input.subnetIds) {
    const s = byId.get(id);
    if (!s) subnetErrors.push({ field: `${p}.subnetIds`, code: 'SUBNET_NOT_FOUND', message: `Subnet ${id} was not found.` });
    else if (s.vpcId !== input.vpcId) subnetErrors.push({ field: `${p}.subnetIds`, code: 'SUBNET_VPC_MISMATCH', message: 'Select subnets belonging to the selected VPC.' });
  }
  if (new Set(input.subnetIds).size !== input.subnetIds.length) {
    subnetErrors.push({ field: `${p}.subnetIds`, code: 'SUBNET_DUPLICATE', message: 'Each subnet may only be selected once.' });
  }
  check('SUBNETS_IN_VPC', 'Subnets belong to the VPC', subnetErrors, [], 'All subnets belong to the selected VPC.');

  const valid = input.subnetIds.map((id) => byId.get(id)).filter((s): s is Subnet => !!s && s.vpcId === input.vpcId);
  const azs = new Set(valid.map((s) => s.availabilityZone));
  check(
    'AVAILABILITY_ZONES',
    'Availability Zone coverage',
    azs.size < input.policy.minAvailabilityZones
      ? [{ field: `${p}.subnetIds`, code: 'INSUFFICIENT_AVAILABILITY_ZONES', message: `Select subnets in at least ${input.policy.minAvailabilityZones} different Availability Zones (selected: ${azs.size}).` }]
      : [],
    [],
    `Subnets span ${azs.size} Availability Zones.`,
  );

  const exhausted = valid.filter((s) => s.availableIpAddressCount < 3);
  const low = valid.filter((s) => s.availableIpAddressCount >= 3 && s.availableIpAddressCount < 32);
  check(
    'SUBNET_CAPACITY',
    'Free IP addresses',
    exhausted.map((s) => ({ field: `${p}.subnetIds`, code: 'SUBNET_IP_EXHAUSTED', message: `Subnet ${s.subnetId} has too few free IP addresses (${s.availableIpAddressCount}).` })),
    low.map((s) => ({ field: `${p}.subnetIds`, code: 'SUBNET_LOW_IP', message: `Subnet ${s.subnetId} has only ${s.availableIpAddressCount} free IP addresses; scaling may fail.` })),
    'Subnets have enough free IP addresses.',
  );

  const sgById = new Map(input.securityGroups.map((g) => [g.groupId, g]));
  const sgErrors: Issue[] = [];
  for (const id of input.securityGroupIds) {
    const g = sgById.get(id);
    if (!g) sgErrors.push({ field: `${p}.securityGroupIds`, code: 'SECURITY_GROUP_NOT_FOUND', message: `Security group ${id} was not found.` });
    else if (g.vpcId !== input.vpcId) sgErrors.push({ field: `${p}.securityGroupIds`, code: 'SECURITY_GROUP_VPC_MISMATCH', message: 'Select security groups belonging to the selected VPC.' });
  }
  check('SECURITY_GROUPS_IN_VPC', 'Security groups belong to the VPC', sgErrors, [], 'All security groups belong to the selected VPC.');

  const selectedGroups = input.securityGroupIds.map((id) => sgById.get(id)).filter((g): g is SecurityGroup => !!g);
  const ingress = selectedGroups.flatMap((g) => g.rules.filter((r) => r.direction === 'INGRESS' && portCovered(r, REDSHIFT_PORT)));
  const open = ingress.filter((r) => r.cidr === '0.0.0.0/0');
  check(
    'REDSHIFT_INGRESS',
    `Inbound access on port ${REDSHIFT_PORT}`,
    [],
    [
      ...(selectedGroups.length && !ingress.length
        ? [{ field: `${p}.securityGroupIds`, code: 'NO_REDSHIFT_INGRESS', message: `No selected security group allows inbound TCP ${REDSHIFT_PORT}; clients will not be able to connect.` }]
        : []),
      ...(open.length ? [{ field: `${p}.securityGroupIds`, code: 'OPEN_INGRESS', message: `A selected security group allows port ${REDSHIFT_PORT} from 0.0.0.0/0.` }] : []),
    ],
    `Inbound TCP ${REDSHIFT_PORT} is allowed from restricted sources.`,
  );

  const publicErrors: Issue[] = [];
  const publicWarnings: Issue[] = [];
  if (input.publiclyAccessible) {
    if (!input.policy.allowPublicWorkgroups) {
      publicErrors.push({ field: `${p}.publiclyAccessible`, code: 'PUBLIC_ACCESS_NOT_ALLOWED', message: 'Publicly accessible workgroups are disabled by organization policy.' });
    } else {
      publicWarnings.push({ field: `${p}.publiclyAccessible`, code: 'PUBLIC_ACCESS', message: 'The workgroup endpoint will be reachable from the internet subject to security group rules.' });
      if (!valid.some((s) => s.isPublic)) {
        publicWarnings.push({ field: `${p}.subnetIds`, code: 'NO_PUBLIC_SUBNET', message: 'Public access requires subnets routed to an internet gateway.' });
      }
    }
  }
  check('PRIVATE_CONNECTIVITY', 'Private connectivity', publicErrors, publicWarnings, 'The workgroup will only be reachable from private networks.');

  return { errors, warnings, checks };
}
