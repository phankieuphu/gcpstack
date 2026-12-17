import { AwsContext, AwsProvider, IamRole, isAwsProviderError, isNotFound, KmsKey, SecurityGroup, Subnet, Vpc } from '@redshift-console/aws-provider';
import type { ProvisioningRequest, ProvisioningValidationResult } from '@redshift-console/api-contract';
import { hourlyCostRange } from '../cost';
import {
  CapacityPolicy,
  evaluateNetwork,
  Issue,
  NetworkEvaluation,
  NetworkPolicy,
  validateAdminUsername,
  validateCapacity,
  validateDatabaseName,
  validateIamRoles,
  validateKmsKey,
  validateTags,
} from './rules';

export interface ProvisioningPolicy {
  capacity: CapacityPolicy;
  network: NetworkPolicy;
  /** Regions where Redshift Serverless is enabled for this deployment. */
  serverlessRegions: string[];
  rpuPriceOverrides?: Record<string, string>;
}

async function orUndefined<T>(p: Promise<T>): Promise<T | undefined> {
  try {
    return await p;
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
}

/** Fetches network state for evaluation; missing resources are reported, not thrown. */
export async function evaluateNetworkSelection(
  provider: AwsProvider,
  ctx: AwsContext,
  input: { vpcId: string; subnetIds: string[]; securityGroupIds: string[]; publiclyAccessible: boolean },
  policy: NetworkPolicy,
): Promise<NetworkEvaluation> {
  const [vpcs, subnets, groups] = await Promise.all([
    orUndefined(provider.network.describeVpcs(ctx, { vpcIds: [input.vpcId] })),
    // Fetch by VPC and by ID so mismatched subnets are reported as mismatches, not "missing".
    describeSubnetsTolerant(provider, ctx, input.subnetIds),
    describeGroupsTolerant(provider, ctx, input.securityGroupIds),
  ]);
  const vpc: Vpc | undefined = vpcs?.find((v) => v.vpcId === input.vpcId);
  return evaluateNetwork({ ...input, vpc, subnets, securityGroups: groups, policy });
}

async function describeSubnetsTolerant(provider: AwsProvider, ctx: AwsContext, ids: string[]): Promise<Subnet[]> {
  try {
    return await provider.network.describeSubnets(ctx, { subnetIds: ids });
  } catch (err) {
    if (!isNotFound(err)) throw err;
    // One or more IDs are unknown: resolve individually so the others are still evaluated.
    const results = await Promise.all(ids.map((id) => orUndefined(provider.network.describeSubnets(ctx, { subnetIds: [id] }))));
    return results.flatMap((r) => r ?? []);
  }
}

async function describeGroupsTolerant(provider: AwsProvider, ctx: AwsContext, ids: string[]): Promise<SecurityGroup[]> {
  try {
    return await provider.network.describeSecurityGroups(ctx, { groupIds: ids });
  } catch (err) {
    if (!isNotFound(err)) throw err;
    const results = await Promise.all(ids.map((id) => orUndefined(provider.network.describeSecurityGroups(ctx, { groupIds: [id] }))));
    return results.flatMap((r) => r ?? []);
  }
}

export async function fetchRoles(provider: AwsProvider, ctx: AwsContext, arns: string[]): Promise<{ roles: Map<string, IamRole | undefined>; warnings: Issue[] }> {
  const roles = new Map<string, IamRole | undefined>();
  const warnings: Issue[] = [];
  await Promise.all(
    [...new Set(arns)].map(async (arn) => {
      if (arn.split(':')[4] !== ctx.accountNumber) return;
      try {
        roles.set(arn, await provider.iam.getRole(ctx, arn.split('/').pop()!));
      } catch (err) {
        if (isNotFound(err)) roles.set(arn, undefined);
        else if (isAwsProviderError(err) && err.kind === 'ACCESS_DENIED') {
          // Cannot verify: let AWS enforce at creation time but tell the user.
          roles.set(arn, { id: '', name: arn.split('/').pop()!, arn, path: '/', trustPolicy: undefined });
          warnings.push({ field: 'namespace.iamRoleArns', code: 'IAM_VALIDATION_UNAVAILABLE', message: `The account role cannot read IAM role ${arn}; trust could not be verified.` });
        } else throw err;
      }
    }),
  );
  return { roles, warnings };
}

export async function findKmsKey(provider: AwsProvider, ctx: AwsContext, keyId: string): Promise<KmsKey | undefined> {
  return orUndefined(provider.kms.describeKey(ctx, keyId));
}

/**
 * Full provisioning validation against live AWS state. Used by the validate endpoint, by the
 * submit endpoint (blocking errors → 422) and again by the worker before creating resources.
 */
export async function validateProvisioning(
  provider: AwsProvider,
  ctx: AwsContext,
  req: ProvisioningRequest,
  policy: ProvisioningPolicy,
  options: { operationId?: string } = {},
): Promise<ProvisioningValidationResult> {
  const errors: Issue[] = [];
  const warnings: Issue[] = [];

  if (!policy.serverlessRegions.includes(ctx.region)) {
    errors.push({ code: 'REGION_UNSUPPORTED', message: `Redshift Serverless provisioning is not enabled for ${ctx.region}.` });
  }
  if (!req.costAcknowledged) {
    errors.push({ field: 'costAcknowledged', code: 'COST_ACKNOWLEDGEMENT_REQUIRED', message: 'Acknowledge that the workgroup incurs AWS charges while running.' });
  }
  errors.push(...validateCapacity(req.workgroup.baseCapacity, req.workgroup.maxCapacity, policy.capacity));
  errors.push(...validateTags(req.tags));
  if (req.workgroup.usageLimitRpuHours === undefined && (req.workgroup.usageLimitPeriod || req.workgroup.usageLimitBreachAction)) {
    errors.push({ field: 'workgroup.usageLimitRpuHours', code: 'USAGE_LIMIT_INCOMPLETE', message: 'Specify the RPU-hour amount for the usage limit.' });
  }
  if (req.workgroup.usageLimitRpuHours === undefined) {
    warnings.push({ field: 'workgroup.usageLimitRpuHours', code: 'NO_USAGE_LIMIT', message: 'No usage limit is configured; RPU consumption is not capped.' });
  }

  const ns = req.namespace;
  if (ns.mode === 'CREATE') {
    if (!ns.databaseName) errors.push({ field: 'namespace.databaseName', code: 'REQUIRED', message: 'A database name is required.' });
    else errors.push(...validateDatabaseName(ns.databaseName));
    if (!ns.adminUsername) errors.push({ field: 'namespace.adminUsername', code: 'REQUIRED', message: 'An administrator user name is required.' });
    else errors.push(...validateAdminUsername(ns.adminUsername));
    if (!ns.credentialMode) errors.push({ field: 'namespace.credentialMode', code: 'REQUIRED', message: 'Select how administrator credentials are managed.' });
    if (ns.credentialMode === 'SECRETS_MANAGER' && req.security.encryptionMode !== 'CUSTOMER_MANAGED') {
      errors.push({
        field: 'namespace.credentialMode',
        code: 'SECRET_KMS_KEY_REQUIRED',
        message: 'SECRETS_MANAGER credential mode encrypts the managed administrator secret with the customer managed KMS key; select CUSTOMER_MANAGED encryption.',
      });
    }
    if (ns.secretArn) {
      errors.push({ field: 'namespace.secretArn', code: 'UNSUPPORTED_CREDENTIAL_SOURCE', message: 'Administrator passwords are always generated and stored by AWS; existing secrets cannot be imported.' });
    }
  }
  if (req.security.encryptionMode === 'CUSTOMER_MANAGED' && !req.security.kmsKeyId) {
    errors.push({ field: 'security.kmsKeyId', code: 'REQUIRED', message: 'Select a customer managed KMS key.' });
  }
  if (req.security.encryptionMode === 'AWS_MANAGED' && req.security.kmsKeyId) {
    warnings.push({ field: 'security.kmsKeyId', code: 'KMS_KEY_IGNORED', message: 'The KMS key is ignored when AWS managed encryption is selected.' });
  }
  if (!req.security.requireSsl) warnings.push({ field: 'security.requireSsl', code: 'SSL_NOT_REQUIRED', message: 'Clients will be allowed to connect without TLS.' });
  if (!req.security.auditLogging) warnings.push({ field: 'security.auditLogging', code: 'AUDIT_LOGGING_DISABLED', message: 'Database audit logs will not be exported to CloudWatch.' });

  // AWS-state checks run concurrently.
  const [existingNs, existingWg, network, roleLookup, kmsKey] = await Promise.all([
    orUndefined(provider.redshift.getNamespace(ctx, ns.name)),
    orUndefined(provider.redshift.getWorkgroup(ctx, req.workgroup.name)),
    evaluateNetworkSelection(provider, ctx, req.network, policy.network),
    fetchRoles(provider, ctx, ns.mode === 'CREATE' ? ns.iamRoleArns : []),
    req.security.encryptionMode === 'CUSTOMER_MANAGED' && req.security.kmsKeyId ? findKmsKey(provider, ctx, req.security.kmsKeyId) : Promise.resolve(undefined),
  ]);

  // Resources created by this very operation (worker re-validation) are not conflicts.
  const ownedByOperation = async (arn: string) => {
    if (!options.operationId) return false;
    try {
      return (await provider.redshift.listTags(ctx, arn)).OperationId === options.operationId;
    } catch {
      return false;
    }
  };

  if (ns.mode === 'CREATE' && existingNs && !(await ownedByOperation(existingNs.arn))) {
    errors.push({ field: 'namespace.name', code: 'NAMESPACE_EXISTS', message: `Namespace ${ns.name} already exists. Choose another name or reuse it.` });
  }
  if (ns.mode === 'REUSE') {
    if (!existingNs) errors.push({ field: 'namespace.name', code: 'NAMESPACE_NOT_FOUND', message: `Namespace ${ns.name} was not found.` });
    else if (existingNs.status !== 'AVAILABLE') errors.push({ field: 'namespace.name', code: 'NAMESPACE_NOT_AVAILABLE', message: `Namespace ${ns.name} is ${existingNs.status}.` });
    else {
      const workgroups = await provider.redshift.listWorkgroups(ctx, {});
      if (workgroups.items.some((w) => w.namespaceName === ns.name && w.name !== req.workgroup.name)) {
        errors.push({ field: 'namespace.name', code: 'NAMESPACE_HAS_WORKGROUP', message: `Namespace ${ns.name} is already associated with a workgroup.` });
      }
    }
  }
  if (existingWg && !(await ownedByOperation(existingWg.arn))) {
    errors.push({ field: 'workgroup.name', code: 'WORKGROUP_EXISTS', message: `Workgroup ${req.workgroup.name} already exists.` });
  }

  errors.push(...network.errors);
  warnings.push(...network.warnings);

  if (ns.mode === 'CREATE') {
    const iam = validateIamRoles({ accountNumber: ctx.accountNumber, roleArns: ns.iamRoleArns, defaultRoleArn: ns.defaultIamRoleArn, roles: roleLookup.roles });
    errors.push(...iam.errors);
    warnings.push(...iam.warnings, ...roleLookup.warnings);
  }
  if (req.security.encryptionMode === 'CUSTOMER_MANAGED' && req.security.kmsKeyId) errors.push(...validateKmsKey(kmsKey));

  const cost = hourlyCostRange(ctx.region, req.workgroup.baseCapacity, req.workgroup.maxCapacity, policy.rpuPriceOverrides);
  if (cost) warnings.push({ code: 'BILLABLE_RESOURCE', message: `The workgroup is billed per RPU-hour while active (${cost.minAmount}-${cost.maxAmount} ${cost.currency}/hour).` });

  return { valid: errors.length === 0, errors, warnings, estimatedHourlyCost: cost };
}
