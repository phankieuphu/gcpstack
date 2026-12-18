import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Put, Patch, Query, Req } from '@nestjs/common';
import {
  addSecurityGroupRuleRequest,
  createDatabasePrincipalRequest,
  createIamPolicyRequest,
  createIamRoleRequest,
  createRdsIntegrationRequest,
  createSecretRequest,
  createSecurityGroupRequest,
  createSubnetRequest,
  createVpcRequest,
  databaseGrantRequest,
  ErrorCodes,
  iamValidationRequest,
  listQuery,
  networkValidationRequest,
  OperationAccepted,
  principalsQuery,
  rdsConnectionTestRequest,
  serverlessName,
  updateSecuritySettingsRequest,
  uuid,
  vpcId as vpcIdSchema,
} from '@redshift-console/api-contract';
import { AwsContext, AwsProvider, isAwsProviderError, isNotFound, PolicyDocument, RdsDatabase, SecurityGroup } from '@redshift-console/aws-provider';
import { PrismaClient, RdsIntegration } from '@redshift-console/database';
import {
  buildCreateExternalSchema,
  buildCreatePrincipal,
  buildDescribeExternalSchema,
  buildDropExternalSchema,
  buildSchemaGrants,
  cidrContains,
  evaluateNetworkSelection,
  findKmsKey,
  listInMemory,
  ProvisioningPolicy,
  trustsRedshift,
  validateKmsKey,
} from '@redshift-console/domain';
import type { Request } from 'express';
import { z } from 'zod';
import { CurrentScope, RequirePermissions } from '../auth/decorators';
import { APP_CONFIG, AppConfig } from '../config';
import { observed, ok } from '../common/envelope';
import { AppError, conflict, notFound, unprocessable } from '../common/errors';
import { parse } from '../common/http';
import type { RegionScope } from '../common/types';
import { AuditService } from '../core/audit.service';
import { ConfirmationService } from '../core/confirmation.service';
import { JobsService, toAccepted } from '../core/jobs.service';
import { AWS_PROVIDER, PRISMA, PROVISIONING_POLICY } from '../core/tokens';
import { confirmationIdFrom, listAll } from './support';

const SCOPE = 'accounts/:accountId/regions/:region';
const FEDERATED_ENGINES = new Set(['postgres', 'aurora-postgresql', 'mysql', 'aurora-mysql']);
const PRIVATE_RANGES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'];
const MANAGED_TAGS = (userId: string) => ({ ManagedBy: 'redshift-console', CreatedBy: userId });

function rdsDto(d: RdsDatabase) {
  return {
    id: d.id,
    arn: d.arn,
    kind: d.kind,
    engine: d.engine,
    engineVersion: d.engineVersion,
    status: d.status,
    endpoint: d.endpoint ?? '',
    port: d.port ?? 0,
    vpcId: d.vpcId ?? '',
    databaseName: d.databaseName,
    federatedQuerySupported: FEDERATED_ENGINES.has(d.engine) && d.status === 'available',
  };
}

function integrationDto(i: RdsIntegration) {
  const status = i.status === 'CREATING' ? 'CREATING' : i.status === 'AVAILABLE' ? 'AVAILABLE' : i.status === 'DELETING' ? 'DELETING' : i.status === 'DELETED' ? 'DELETED' : 'FAILED';
  return {
    id: i.id,
    name: i.name,
    sourceArn: i.sourceArn,
    sourceEngine: i.sourceEngine,
    targetNamespaceName: i.targetNamespace,
    workgroupName: i.workgroupName,
    database: i.databaseName,
    externalSchemaName: i.externalSchema,
    secretArn: i.secretArn,
    iamRoleArn: i.iamRoleArn,
    type: 'FEDERATED_QUERY' as const,
    status,
    awsStatus: i.status,
    operationId: i.jobId ?? undefined,
    createdAt: i.createdAt.toISOString(),
  };
}

/** Approved IAM policy templates: least-privilege documents scoped to explicit resources. */
export function policyFromTemplate(templateId: string, bucketArns: string[] = [], kmsKeyArns: string[] = []): PolicyDocument {
  const objects = bucketArns.map((b) => (b.includes('/') ? b : `${b}/*`));
  const buckets = bucketArns.map((b) => b.split('/')[0]);
  switch (templateId) {
    case 'S3_READ_ONLY':
      return {
        Version: '2012-10-17',
        Statement: [
          { Sid: 'ListBuckets', Effect: 'Allow', Action: ['s3:ListBucket', 's3:GetBucketLocation'], Resource: [...new Set(buckets)] },
          { Sid: 'ReadObjects', Effect: 'Allow', Action: ['s3:GetObject'], Resource: objects },
        ],
      };
    case 'S3_READ_WRITE':
      return {
        Version: '2012-10-17',
        Statement: [
          { Sid: 'ListBuckets', Effect: 'Allow', Action: ['s3:ListBucket', 's3:GetBucketLocation'], Resource: [...new Set(buckets)] },
          { Sid: 'ReadWriteObjects', Effect: 'Allow', Action: ['s3:GetObject', 's3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'], Resource: objects },
        ],
      };
    case 'KMS_DECRYPT':
      return { Version: '2012-10-17', Statement: [{ Sid: 'UseKeys', Effect: 'Allow', Action: ['kms:Decrypt', 'kms:GenerateDataKey', 'kms:DescribeKey'], Resource: kmsKeyArns }] };
    default:
      throw new Error(`Unknown template ${templateId}`);
  }
}

@Controller(SCOPE)
export class InfraController {
  constructor(
    @Inject(AWS_PROVIDER) private readonly provider: AwsProvider,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PROVISIONING_POLICY) private readonly policy: ProvisioningPolicy,
    private readonly audit: AuditService,
    private readonly confirmations: ConfirmationService,
    private readonly jobs: JobsService,
  ) {}

  // -------------------------------------------------------------------------------------------
  // IAM
  // -------------------------------------------------------------------------------------------
  @Get('iam/roles')
  @RequirePermissions('iam:read')
  async listRoles(@CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(listQuery, query);
    const { items, truncated } = await listAll((nextToken) => this.provider.iam.listRoles(scope.aws, { nextToken }), this.config.INVENTORY_LIMIT);
    const dtos = items.map((r) => ({ id: r.name, name: r.name, arn: r.arn, description: r.description, trustedByRedshift: trustsRedshift(r.trustPolicy), createdAt: r.createdAt ?? '' }));
    const filtered = q.status === 'TRUSTED' ? dtos.filter((d) => d.trustedByRedshift) : dtos;
    const page = listInMemory(filtered, { ...q, status: undefined, searchFields: ['name', 'arn'], sortFields: ['name', 'createdAt'], defaultSort: 'name' });
    return observed(page.items, page.nextCursor, { inventoryTruncated: truncated });
  }

  private async capabilities(ctx: AwsContext, roleArn: string, bucket?: string) {
    const resources = bucket ? [`arn:aws:s3:::${bucket}/*`] : ['*'];
    const sim = await this.provider.iam.simulatePrincipalPolicy(ctx, { policySourceArn: roleArn, actionNames: ['s3:GetObject', 's3:PutObject'], resourceArns: resources });
    const allowed = (action: string) => sim.filter((s) => s.action === action).every((s) => s.decision === 'allowed') && sim.some((s) => s.action === action);
    return { hasS3Read: allowed('s3:GetObject'), hasS3Write: allowed('s3:PutObject') };
  }

  @Get('iam/roles/:id')
  @RequirePermissions('iam:read')
  async getRole(@CurrentScope() scope: RegionScope, @Param('id') id: string) {
    parse(z.string().min(1).max(64).regex(/^[\w+=,.@-]+$/), id);
    const role = await this.provider.iam.getRole(scope.aws, id);
    const caps = await this.capabilities(scope.aws, role.arn).catch(() => ({ hasS3Read: undefined, hasS3Write: undefined }));
    return observed({
      id: role.name,
      name: role.name,
      arn: role.arn,
      description: role.description,
      trustedByRedshift: trustsRedshift(role.trustPolicy),
      trustPolicy: role.trustPolicy,
      attachedPolicies: role.attachedPolicyArns ?? [],
      ...caps,
      createdAt: role.createdAt ?? '',
    });
  }

  @Post('iam/roles')
  @RequirePermissions('iam:write')
  @HttpCode(201)
  async createRole(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(createIamRoleRequest, body);
    // Only approved (console-managed template) customer policies may be attached.
    for (const [i, arn] of input.policyArns.entries()) {
      if (arn.split(':')[4] !== scope.account.accountNumber) {
        throw unprocessable('Only approved policies in this account can be attached.', [{ field: `policyArns.${i}`, code: 'POLICY_NOT_APPROVED', message: `${arn} is not an approved policy.` }]);
      }
      const policy = await this.provider.iam.getPolicy(scope.aws, arn).catch((err) => {
        if (isNotFound(err)) return undefined;
        throw err;
      });
      if (!policy || policy.tags?.ManagedBy !== 'redshift-console') {
        throw unprocessable('Only approved policies can be attached.', [{ field: `policyArns.${i}`, code: 'POLICY_NOT_APPROVED', message: `${arn} was not created from an approved template.` }]);
      }
    }
    const role = await this.provider.iam.createRole(scope.aws, {
      name: input.name,
      description: input.description,
      trustPolicy: {
        Version: '2012-10-17',
        Statement: [{ Effect: 'Allow', Principal: { Service: ['redshift.amazonaws.com', 'redshift-serverless.amazonaws.com'] }, Action: 'sts:AssumeRole', Condition: { StringEquals: { 'aws:SourceAccount': scope.account.accountNumber } } }],
      },
      tags: MANAGED_TAGS(req.principal!.userId),
    });
    for (const arn of input.policyArns) await this.provider.iam.attachRolePolicy(scope.aws, role.name, arn);
    await this.audit.record(req, { action: 'IAM_ROLE_CREATED', resourceRef: role.arn, outcome: 'SUCCESS', details: { policyArns: input.policyArns } });
    return { id: role.name, name: role.name, arn: role.arn, description: role.description, trustedByRedshift: true, attachedPolicies: input.policyArns, createdAt: role.createdAt ?? new Date().toISOString() };
  }

  @Get('iam/policies')
  @RequirePermissions('iam:read')
  async listPolicies(@CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(listQuery, query);
    const { items, truncated } = await listAll((nextToken) => this.provider.iam.listPolicies(scope.aws, { nextToken }), this.config.INVENTORY_LIMIT);
    const dtos = items.map((p) => ({ arn: p.arn, name: p.name, description: p.description, approvedTemplate: p.tags?.ManagedBy === 'redshift-console', scope: p.tags?.Template, createdAt: p.createdAt }));
    const page = listInMemory(dtos, { ...q, searchFields: ['name', 'arn'], sortFields: ['name', 'createdAt'], defaultSort: 'name' });
    return observed(page.items, page.nextCursor, { inventoryTruncated: truncated });
  }

  @Post('iam/policies')
  @RequirePermissions('iam:write')
  @HttpCode(201)
  async createPolicy(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(createIamPolicyRequest, body);
    if (input.templateId.startsWith('S3') && !input.bucketArns?.length) {
      throw unprocessable('Select at least one bucket for S3 policies.', [{ field: 'bucketArns', code: 'REQUIRED', message: 'Approved S3 policies must be scoped to explicit buckets.' }]);
    }
    if (input.templateId === 'KMS_DECRYPT') {
      if (!input.kmsKeyArns?.length) throw unprocessable('Select at least one KMS key.', [{ field: 'kmsKeyArns', code: 'REQUIRED', message: 'Approved KMS policies must be scoped to explicit keys.' }]);
      const foreign = input.kmsKeyArns.find((a) => a.split(':')[4] !== scope.account.accountNumber);
      if (foreign) throw unprocessable('KMS keys must belong to this account.', [{ field: 'kmsKeyArns', code: 'RESOURCE_OUT_OF_SCOPE', message: `${foreign} is not in this account.` }]);
    }
    const policy = await this.provider.iam.createPolicy(scope.aws, {
      name: input.name,
      description: input.description ?? `Approved template ${input.templateId}`,
      document: policyFromTemplate(input.templateId, input.bucketArns, input.kmsKeyArns),
      tags: { ...MANAGED_TAGS(req.principal!.userId), Template: input.templateId },
    });
    await this.audit.record(req, { action: 'IAM_POLICY_CREATED', resourceRef: policy.arn, outcome: 'SUCCESS', details: { templateId: input.templateId, bucketArns: input.bucketArns, kmsKeyArns: input.kmsKeyArns } });
    return { arn: policy.arn, name: policy.name, description: policy.description, approvedTemplate: true, scope: input.templateId, createdAt: policy.createdAt };
  }

  @Post('iam/validate')
  @RequirePermissions('iam:read')
  @HttpCode(200)
  async validateRole(@CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(iamValidationRequest, body);
    const checks: Array<{ capability: string; passed: boolean; message: string }> = [];
    if (input.roleArn.split(':')[4] !== scope.account.accountNumber) {
      return { valid: false, roleArn: input.roleArn, checks: [{ capability: 'ACCOUNT', passed: false, message: 'The role does not belong to the selected account.' }] };
    }
    let role;
    try {
      role = await this.provider.iam.getRole(scope.aws, input.roleArn.split('/').pop()!);
    } catch (err) {
      if (isNotFound(err)) return { valid: false, roleArn: input.roleArn, checks: [{ capability: 'EXISTS', passed: false, message: 'The role was not found.' }] };
      throw err;
    }
    const simulate = async (actions: string[], resources: string[]) => {
      const res = await this.provider.iam.simulatePrincipalPolicy(scope.aws, { policySourceArn: role.arn, actionNames: actions, resourceArns: resources });
      return actions.every((a) => res.filter((r) => r.action === a).length > 0 && res.filter((r) => r.action === a).every((r) => r.decision === 'allowed'));
    };
    const bucketObjects = input.bucketName ? [`arn:aws:s3:::${input.bucketName}/*`] : ['*'];
    for (const cap of input.requiredCapabilities) {
      if (cap === 'REDSHIFT_TRUST') {
        const ok = trustsRedshift(role.trustPolicy);
        checks.push({ capability: cap, passed: ok, message: ok ? 'The role trusts the Redshift service.' : 'The trust policy does not allow redshift.amazonaws.com / redshift-serverless.amazonaws.com.' });
      } else if (cap === 'S3_READ') {
        const ok = await simulate(['s3:GetObject'], bucketObjects);
        checks.push({ capability: cap, passed: ok, message: ok ? 'The role can read objects.' : `The role cannot read objects${input.bucketName ? ` in ${input.bucketName}` : ''}.` });
      } else if (cap === 'S3_WRITE') {
        const ok = await simulate(['s3:PutObject'], bucketObjects);
        checks.push({ capability: cap, passed: ok, message: ok ? 'The role can write objects.' : `The role cannot write objects${input.bucketName ? ` in ${input.bucketName}` : ''}.` });
      } else if (cap === 'KMS_DECRYPT') {
        const key = input.kmsKeyId ? await findKmsKey(this.provider, scope.aws, input.kmsKeyId) : undefined;
        const ok = await simulate(['kms:Decrypt'], key ? [key.arn] : ['*']);
        checks.push({ capability: cap, passed: ok, message: ok ? 'The role can decrypt with the key.' : 'The role cannot use the KMS key.' });
      }
    }
    return { valid: checks.every((c) => c.passed), roleArn: role.arn, checks };
  }

  // -------------------------------------------------------------------------------------------
  // KMS, Secrets Manager and namespace security
  // -------------------------------------------------------------------------------------------
  @Get('kms/keys')
  @RequirePermissions('security:read')
  async kmsKeys(@CurrentScope() scope: RegionScope) {
    const keys = await this.provider.kms.listKeys(scope.aws);
    return observed(
      keys
        .filter((k) => k.keyState === 'Enabled' && (k.keySpec ?? 'SYMMETRIC_DEFAULT') === 'SYMMETRIC_DEFAULT' && (k.keyUsage ?? 'ENCRYPT_DECRYPT') === 'ENCRYPT_DECRYPT')
        .map((k) => ({ keyId: k.keyId, arn: k.arn, alias: k.alias, description: k.description, keyState: k.keyState, manager: k.manager })),
    );
  }

  @Get('secrets')
  @RequirePermissions('security:read')
  async secrets(@CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(listQuery, query);
    const { items, truncated } = await listAll((nextToken) => this.provider.secrets.listSecrets(scope.aws, { nextToken }), this.config.INVENTORY_LIMIT);
    // Metadata only: secret values are never retrieved by the application.
    const dtos = items.map((s) => ({ arn: s.arn, name: s.name, description: s.description, kmsKeyId: s.kmsKeyId, lastRotatedAt: s.lastRotatedAt, createdAt: s.createdAt ?? '' }));
    const page = listInMemory(dtos, { ...q, searchFields: ['name'], sortFields: ['name', 'createdAt'], defaultSort: 'name' });
    return observed(page.items, page.nextCursor, { inventoryTruncated: truncated });
  }

  @Post('secrets')
  @RequirePermissions('security:write')
  @HttpCode(201)
  async createSecret(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(createSecretRequest, body);
    if (input.kmsKeyId) {
      const errs = validateKmsKey(await findKmsKey(this.provider, scope.aws, input.kmsKeyId), 'kmsKeyId');
      if (errs.length) throw unprocessable('The KMS key cannot be used.', errs.map((e) => ({ field: e.field!, code: e.code, message: e.message })));
    }
    const secret = await this.provider.secrets.createDatabaseSecret(scope.aws, { ...input, tags: MANAGED_TAGS(req.principal!.userId) });
    await this.audit.record(req, { action: 'SECRET_CREATED', resourceRef: secret.arn, outcome: 'SUCCESS', details: { name: secret.name } });
    return { arn: secret.arn, name: secret.name, description: secret.description, kmsKeyId: secret.kmsKeyId, createdAt: secret.createdAt ?? new Date().toISOString() };
  }

  private async securitySettings(scope: RegionScope, namespace: string) {
    const ns = await this.provider.redshift.getNamespace(scope.aws, namespace);
    const { items } = await listAll((nextToken) => this.provider.redshift.listWorkgroups(scope.aws, { nextToken }), this.config.INVENTORY_LIMIT);
    const workgroups = items.filter((w) => w.namespaceName === namespace);
    const customer = !!ns.kmsKeyId && ns.kmsKeyId !== 'AWS_OWNED_KMS_KEY';
    return {
      namespaceName: ns.name,
      encryptionMode: customer ? ('CUSTOMER_MANAGED' as const) : ('AWS_MANAGED' as const),
      kmsKeyId: customer ? ns.kmsKeyId : undefined,
      requireSsl: workgroups.length > 0 && workgroups.every((w) => w.configParameters.require_ssl !== 'false'),
      auditLogging: ns.logExports.length > 0,
      logExports: ns.logExports,
      iamAuthEnabled: true,
      managedAdminSecretArn: ns.adminPasswordSecretArn,
      workgroups: workgroups.map((w) => w.name),
      namespace: ns,
      workgroupObjects: workgroups,
    };
  }

  @Get('security/:namespace')
  @RequirePermissions('security:read')
  async getSecurity(@CurrentScope() scope: RegionScope, @Param('namespace') namespace: string) {
    parse(serverlessName, namespace);
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { namespace: _ns, workgroupObjects: _w, ...dto } = await this.securitySettings(scope, namespace);
    return observed(dto);
  }

  @Patch('security/:namespace')
  @RequirePermissions('security:write')
  async updateSecurity(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('namespace') namespace: string, @Body() body: unknown) {
    parse(serverlessName, namespace);
    const input = parse(updateSecuritySettingsRequest, body);
    const current = await this.securitySettings(scope, namespace);
    if (current.namespace.status !== 'AVAILABLE') throw conflict(`Namespace ${namespace} is ${current.namespace.status}.`, ErrorCodes.INVALID_STATE);
    const updates: { kmsKeyId?: string; logExports?: string[] } = {};
    if (input.encryptionMode === 'CUSTOMER_MANAGED' || (input.kmsKeyId && input.encryptionMode !== 'AWS_MANAGED')) {
      if (!input.kmsKeyId) throw unprocessable('Select a customer managed KMS key.', [{ field: 'kmsKeyId', code: 'REQUIRED', message: 'A KMS key is required for CUSTOMER_MANAGED encryption.' }]);
      const errs = validateKmsKey(await findKmsKey(this.provider, scope.aws, input.kmsKeyId), 'kmsKeyId');
      if (errs.length) throw unprocessable('The KMS key cannot be used.', errs.map((e) => ({ field: e.field!, code: e.code, message: e.message })));
      updates.kmsKeyId = input.kmsKeyId;
    } else if (input.encryptionMode === 'AWS_MANAGED' && current.encryptionMode !== 'AWS_MANAGED') {
      updates.kmsKeyId = 'AWS_OWNED_KMS_KEY';
    }
    if (input.auditLogging !== undefined) updates.logExports = input.auditLogging ? ['userlog', 'connectionlog', 'useractivitylog'] : [];
    if (updates.kmsKeyId !== undefined || updates.logExports !== undefined) await this.provider.redshift.updateNamespace(scope.aws, namespace, updates);
    if (input.requireSsl !== undefined) {
      for (const wg of current.workgroupObjects) {
        if (wg.status !== 'AVAILABLE') throw conflict(`Workgroup ${wg.name} is ${wg.status}; SSL settings cannot be changed now.`, ErrorCodes.INVALID_STATE);
        await this.provider.redshift.updateWorkgroup(scope.aws, wg.name, { configParameters: { require_ssl: String(input.requireSsl) } });
      }
    }
    await this.audit.record(req, { action: 'SECURITY_SETTINGS_UPDATED', resourceRef: current.namespace.arn, outcome: 'SUCCESS', details: input });
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { namespace: _ns, workgroupObjects: _w, ...dto } = await this.securitySettings(scope, namespace);
    return ok(dto);
  }

  // -------------------------------------------------------------------------------------------
  // Database principals and grants (executed as audited background operations)
  // -------------------------------------------------------------------------------------------
  private async databaseTarget(scope: RegionScope, namespaceName: string, workgroupName?: string) {
    const ns = await this.provider.redshift.getNamespace(scope.aws, namespaceName);
    const { items } = await listAll((nextToken) => this.provider.redshift.listWorkgroups(scope.aws, { nextToken }), this.config.INVENTORY_LIMIT);
    const wg = items.find((w) => w.namespaceName === namespaceName && (!workgroupName || w.name === workgroupName));
    if (!wg) throw unprocessable('The namespace has no workgroup to run statements on.', [{ field: 'workgroupName', code: 'WORKGROUP_NOT_FOUND', message: 'Create a workgroup for the namespace first.' }]);
    if (wg.status !== 'AVAILABLE') throw conflict(`Workgroup ${wg.name} is ${wg.status}.`, ErrorCodes.INVALID_STATE);
    return { workgroupName: wg.name, database: ns.databaseName };
  }

  /** Whether a schema (of any kind) already exists; reads every page of the catalog. */
  private async schemaExists(scope: RegionScope, workgroupName: string, database: string, schema: string): Promise<boolean> {
    const wanted = schema.toLowerCase();
    let nextToken: string | undefined;
    do {
      const page = await this.provider.dataApi.listSchemas(scope.aws, { workgroupName, database, nextToken });
      if (page.items.some((s) => s.toLowerCase() === wanted)) return true;
      nextToken = page.nextToken;
    } while (nextToken);
    return false;
  }

  /** Runs a short metadata statement and waits briefly for completion. */
  private async runSync(ctx: AwsContext, target: { workgroupName: string; database: string }, sql: string, timeoutMs = 15_000) {
    const { statementId } = await this.provider.dataApi.executeStatement(ctx, { ...target, sql });
    const deadline = Date.now() + timeoutMs;
    for (let delay = 100; Date.now() < deadline; delay = Math.min(delay * 2, 1000)) {
      const d = await this.provider.dataApi.describeStatement(ctx, statementId);
      if (d.status === 'FINISHED') return (await this.provider.dataApi.getStatementResult(ctx, statementId)).records;
      if (d.status === 'FAILED' || d.status === 'ABORTED') throw unprocessable(d.error ?? 'The statement failed.', undefined, 'STATEMENT_FAILED');
      await new Promise((r) => setTimeout(r, delay));
    }
    await this.provider.dataApi.cancelStatement(ctx, statementId).catch(() => undefined);
    throw new AppError(504, ErrorCodes.AWS_TIMEOUT, 'The database did not respond in time.', { retryable: true });
  }

  @Get('database-principals')
  @RequirePermissions('database:admin')
  async listPrincipals(@CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(principalsQuery, query);
    const target = await this.databaseTarget(scope, q.namespaceName, q.workgroupName);
    const users = await this.runSync(scope.aws, target, "SELECT user_name FROM svv_user_info WHERE user_name NOT LIKE 'IAM%' ORDER BY user_name");
    const roles = await this.runSync(scope.aws, target, 'SELECT role_name FROM svv_roles ORDER BY role_name');
    const name = (r: Array<{ stringValue?: string }>) => r[0]?.stringValue ?? '';
    return observed([
      ...users.map((r) => ({ name: name(r), type: 'USER' as const, namespaceName: q.namespaceName })),
      ...roles.map((r) => ({ name: name(r), type: 'ROLE' as const, namespaceName: q.namespaceName })),
    ]);
  }

  @Post('database-principals')
  @RequirePermissions('database:admin')
  @HttpCode(202)
  async createPrincipal(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown): Promise<OperationAccepted> {
    const input = parse(createDatabasePrincipalRequest, body);
    const target = await this.databaseTarget(scope, input.namespaceName, input.workgroupName);
    const statements = [buildCreatePrincipal(input.name, input.type)];
    if (input.readOnly) statements.push(...buildSchemaGrants({ action: 'GRANT', principalName: input.name, principalType: input.type, schema: 'public', privileges: ['USAGE', 'SELECT'] }));
    const job = await this.prisma.$transaction(async (tx) => {
      const j = await this.jobs.enqueue(tx, req, 'DATABASE_ADMIN', { ...target, description: `Create ${input.type.toLowerCase()} ${input.name}`, statements }, { resourceName: input.name });
      await this.audit.record(req, { action: 'DATABASE_PRINCIPAL_CREATE_REQUESTED', resourceRef: `redshift-principal:${input.namespaceName}/${input.name}`, outcome: 'SUCCESS', operationId: j.id, details: { type: input.type, readOnly: input.readOnly } }, tx);
      return j;
    });
    return toAccepted(job);
  }

  @Put('database-grants')
  @RequirePermissions('database:admin')
  @HttpCode(202)
  async applyGrants(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown): Promise<OperationAccepted> {
    const input = parse(databaseGrantRequest, body);
    const target = await this.databaseTarget(scope, input.namespaceName, input.workgroupName);
    const statements = buildSchemaGrants(input);
    const job = await this.prisma.$transaction(async (tx) => {
      const j = await this.jobs.enqueue(tx, req, 'DATABASE_ADMIN', { ...target, description: `${input.action} on schema ${input.schema} for ${input.principalName}`, statements }, { resourceName: input.principalName });
      await this.audit.record(req, { action: 'DATABASE_GRANTS_REQUESTED', resourceRef: `redshift-principal:${input.namespaceName}/${input.principalName}`, outcome: 'SUCCESS', operationId: j.id, details: { action: input.action, schema: input.schema, privileges: input.privileges } }, tx);
      return j;
    });
    return toAccepted(job);
  }

  // -------------------------------------------------------------------------------------------
  // Networking
  // -------------------------------------------------------------------------------------------
  @Get('vpcs')
  @RequirePermissions('network:read')
  async vpcs(@CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(listQuery, query);
    const vpcs = await this.provider.network.describeVpcs(scope.aws);
    const page = listInMemory(vpcs, { ...q, searchFields: ['vpcId', 'name', 'cidrBlock'], sortFields: ['vpcId', 'name', 'cidrBlock'], defaultSort: 'vpcId', statusField: 'state' });
    return observed(page.items, page.nextCursor);
  }

  @Post('vpcs')
  @RequirePermissions('network:write')
  @HttpCode(201)
  async createVpc(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(createVpcRequest, body);
    const bits = Number(input.cidrBlock.split('/')[1]);
    if (bits < 16 || bits > 28) throw unprocessable('VPC CIDR blocks must be between /16 and /28.', [{ field: 'cidrBlock', code: 'CIDR_SIZE_INVALID', message: 'Use a prefix length between 16 and 28.' }]);
    if (!PRIVATE_RANGES.some((r) => cidrContains(r, input.cidrBlock))) {
      throw unprocessable('VPC CIDR blocks must use private (RFC 1918) address space.', [{ field: 'cidrBlock', code: 'CIDR_NOT_PRIVATE', message: 'Use 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16.' }]);
    }
    const vpc = await this.provider.network.createVpc(scope.aws, { ...input, tags: MANAGED_TAGS(req.principal!.userId) });
    await this.audit.record(req, { action: 'VPC_CREATED', resourceRef: `vpc:${vpc.vpcId}`, outcome: 'SUCCESS', details: { cidrBlock: vpc.cidrBlock } });
    return vpc;
  }

  @Get('subnets')
  @RequirePermissions('network:read')
  async subnets(@CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(listQuery.extend({ vpcId: vpcIdSchema.optional() }), query);
    const subnets = await this.provider.network.describeSubnets(scope.aws, { vpcId: q.vpcId });
    const page = listInMemory(subnets, { ...q, limit: q.limit ?? 100, searchFields: ['subnetId', 'name', 'cidrBlock', 'availabilityZone'], sortFields: ['subnetId', 'name', 'availabilityZone', 'availableIpAddressCount'], defaultSort: 'availabilityZone' });
    return observed(page.items, page.nextCursor);
  }

  @Post('subnets')
  @RequirePermissions('network:write')
  @HttpCode(201)
  async createSubnet(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(createSubnetRequest, body);
    if (input.isPublic) {
      throw unprocessable('Public subnets are not created by the console.', [{ field: 'isPublic', code: 'POLICY_VIOLATION', message: 'Private connectivity is the default; create public routing outside the console.' }], ErrorCodes.POLICY_VIOLATION);
    }
    const [vpc] = await this.provider.network.describeVpcs(scope.aws, { vpcIds: [input.vpcId] }).catch((err) => {
      if (isNotFound(err)) throw unprocessable('The VPC was not found.', [{ field: 'vpcId', code: 'VPC_NOT_FOUND', message: 'Select an existing VPC.' }]);
      throw err;
    });
    const bits = Number(input.cidrBlock.split('/')[1]);
    const errors = [];
    if (!cidrContains(vpc.cidrBlock, input.cidrBlock)) errors.push({ field: 'cidrBlock', code: 'CIDR_OUTSIDE_VPC', message: `The subnet CIDR must be within ${vpc.cidrBlock}.` });
    if (bits < 16 || bits > 28) errors.push({ field: 'cidrBlock', code: 'CIDR_SIZE_INVALID', message: 'Use a prefix length between 16 and 28.' });
    const azs = await this.provider.network.describeAvailabilityZones(scope.aws);
    if (!azs.includes(input.availabilityZone)) errors.push({ field: 'availabilityZone', code: 'AZ_NOT_AVAILABLE', message: `${input.availabilityZone} is not available in ${scope.region}.` });
    const existing = await this.provider.network.describeSubnets(scope.aws, { vpcId: input.vpcId });
    const overlap = existing.find((s) => cidrContains(s.cidrBlock, input.cidrBlock) || cidrContains(input.cidrBlock, s.cidrBlock));
    if (overlap) errors.push({ field: 'cidrBlock', code: 'CIDR_OVERLAP', message: `The CIDR overlaps subnet ${overlap.subnetId} (${overlap.cidrBlock}).` });
    if (errors.length) throw unprocessable('The subnet configuration is invalid.', errors, ErrorCodes.NETWORK_CONFIGURATION_INVALID);
    const subnet = await this.provider.network.createSubnet(scope.aws, { vpcId: input.vpcId, name: input.name, availabilityZone: input.availabilityZone, cidrBlock: input.cidrBlock, tags: MANAGED_TAGS(req.principal!.userId) });
    await this.audit.record(req, { action: 'SUBNET_CREATED', resourceRef: `subnet:${subnet.subnetId}`, outcome: 'SUCCESS', details: { vpcId: input.vpcId, cidrBlock: input.cidrBlock } });
    return subnet;
  }

  @Get('security-groups')
  @RequirePermissions('network:read')
  async securityGroups(@CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(listQuery.extend({ vpcId: vpcIdSchema.optional() }), query);
    const groups = await this.provider.network.describeSecurityGroups(scope.aws, { vpcId: q.vpcId });
    const page = listInMemory(groups, { ...q, searchFields: ['groupId', 'groupName', 'description'], sortFields: ['groupId', 'groupName'], defaultSort: 'groupName' });
    return observed(page.items, page.nextCursor);
  }

  @Post('security-groups')
  @RequirePermissions('network:write')
  @HttpCode(201)
  async createSecurityGroup(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown): Promise<SecurityGroup> {
    const input = parse(createSecurityGroupRequest, body);
    if (/^sg-/i.test(input.groupName)) throw unprocessable('Security group names cannot start with "sg-".', [{ field: 'groupName', code: 'NAME_INVALID', message: 'Choose a different name.' }]);
    await this.provider.network.describeVpcs(scope.aws, { vpcIds: [input.vpcId] }).catch((err) => {
      if (isNotFound(err)) throw unprocessable('The VPC was not found.', [{ field: 'vpcId', code: 'VPC_NOT_FOUND', message: 'Select an existing VPC.' }]);
      throw err;
    });
    const group = await this.provider.network.createSecurityGroup(scope.aws, { ...input, tags: MANAGED_TAGS(req.principal!.userId) });
    await this.audit.record(req, { action: 'SECURITY_GROUP_CREATED', resourceRef: `security-group:${group.groupId}`, outcome: 'SUCCESS', details: { vpcId: input.vpcId } });
    return group;
  }

  @Post('security-groups/:id/rules')
  @RequirePermissions('network:write')
  @HttpCode(201)
  async addRule(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('id') id: string, @Body() body: unknown) {
    parse(z.string().regex(/^sg-[0-9a-f]{8,17}$/), id);
    const input = parse(addSecurityGroupRuleRequest, body);
    const [group] = await this.provider.network.describeSecurityGroups(scope.aws, { groupIds: [id] });
    if (input.direction === 'INGRESS' && input.cidr === '0.0.0.0/0' && !this.policy.network.allowPublicWorkgroups) {
      throw unprocessable('Inbound rules open to the internet are not allowed by policy.', [{ field: 'cidr', code: 'PUBLIC_INGRESS_NOT_ALLOWED', message: 'Restrict the source CIDR or reference a security group.' }], ErrorCodes.POLICY_VIOLATION);
    }
    if (input.referencedGroupId) {
      const [ref] = await this.provider.network.describeSecurityGroups(scope.aws, { groupIds: [input.referencedGroupId] }).catch((err) => {
        if (isNotFound(err)) throw unprocessable('The referenced security group was not found.', [{ field: 'referencedGroupId', code: 'SECURITY_GROUP_NOT_FOUND', message: 'Select an existing group.' }]);
        throw err;
      });
      if (ref.vpcId !== group.vpcId) throw unprocessable('The referenced security group is in another VPC.', [{ field: 'referencedGroupId', code: 'SECURITY_GROUP_VPC_MISMATCH', message: 'Reference a group in the same VPC.' }]);
    }
    const rule = await this.provider.network.addSecurityGroupRule(scope.aws, id, input);
    await this.audit.record(req, { action: 'SECURITY_GROUP_RULE_ADDED', resourceRef: `security-group:${id}`, outcome: 'SUCCESS', details: rule as unknown as Record<string, unknown> });
    return rule;
  }

  @Delete('security-groups/:id/rules/:ruleId')
  @RequirePermissions('network:write')
  @HttpCode(204)
  async removeRule(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('id') id: string, @Param('ruleId') ruleId: string): Promise<void> {
    parse(z.string().regex(/^sg-[0-9a-f]{8,17}$/), id);
    parse(z.string().regex(/^sgr-[0-9a-f]{8,17}$/), ruleId);
    const [group] = await this.provider.network.describeSecurityGroups(scope.aws, { groupIds: [id] });
    const rule = group?.rules.find((r) => r.ruleId === ruleId);
    if (!rule) throw notFound('The security group rule was not found.');
    await this.confirmations.consume(req, scope, confirmationIdFrom(req), 'DELETE_SECURITY_GROUP_RULE', `${id}/${ruleId}`);
    await this.provider.network.removeSecurityGroupRule(scope.aws, id, ruleId, rule.direction);
    await this.audit.record(req, { action: 'SECURITY_GROUP_RULE_REMOVED', resourceRef: `security-group:${id}`, outcome: 'SUCCESS', details: rule as unknown as Record<string, unknown> });
  }

  @Post('network/validate')
  @RequirePermissions('network:read')
  @HttpCode(200)
  async validateNetwork(@CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(networkValidationRequest, body);
    const result = await evaluateNetworkSelection(this.provider, scope.aws, input, this.policy.network);
    return { valid: result.errors.length === 0, checks: result.checks, errors: result.errors, warnings: result.warnings };
  }

  // -------------------------------------------------------------------------------------------
  // RDS
  // -------------------------------------------------------------------------------------------
  @Get('rds/databases')
  @RequirePermissions('rds:read')
  async rdsDatabases(@CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(listQuery, query);
    const dbs = (await this.provider.rds.listDatabases(scope.aws)).map(rdsDto);
    const page = listInMemory(dbs, { ...q, searchFields: ['id', 'engine', 'endpoint'], sortFields: ['id', 'engine', 'status'], defaultSort: 'id', statusField: 'status' });
    return observed(page.items, page.nextCursor);
  }

  /**
   * Validates federated-query prerequisites (engine compatibility, secret access, network path).
   * Failures are categorized as COMPATIBILITY, AUTHENTICATION or NETWORK.
   *
   * This is a prerequisite check only: it never opens an authenticated database session, so it
   * cannot detect wrong passwords, expired credentials, routing or TLS failures. Responses state
   * this explicitly (verification PREREQUISITES_ONLY, authenticationVerified false) and never
   * report a successful connection or authentication.
   */
  @Post('rds/connections/test')
  @RequirePermissions('rds:manage')
  @HttpCode(200)
  async testConnection(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(rdsConnectionTestRequest, body);
    const started = Date.now();
    const checks: Array<{ name: string; passed: boolean; message: string }> = [];
    const result = (category: 'PREREQUISITES_MET' | 'NETWORK' | 'AUTHENTICATION' | 'COMPATIBILITY', message: string) => ({
      verification: 'PREREQUISITES_ONLY' as const,
      prerequisitesMet: category === 'PREREQUISITES_MET',
      authenticationVerified: false as const,
      category,
      latencyMs: Date.now() - started,
      message,
      checks,
    });
    const db = (await this.provider.rds.listDatabases(scope.aws)).find((d) => d.id === input.databaseId || d.arn === input.databaseId);
    if (!db) throw unprocessable('The RDS database was not found.', [{ field: 'databaseId', code: 'RDS_DATABASE_NOT_FOUND', message: 'Select a discovered database.' }]);
    const compatible = FEDERATED_ENGINES.has(db.engine);
    checks.push({ name: 'ENGINE_COMPATIBILITY', passed: compatible, message: compatible ? `${db.engine} supports federated queries.` : `${db.engine} is not supported for federated queries.` });
    if (!compatible) return result('COMPATIBILITY', `${db.engine} is not supported for federated queries.`);
    checks.push({ name: 'DATABASE_AVAILABLE', passed: db.status === 'available', message: `Database status is ${db.status}.` });
    if (db.status !== 'available') return result('COMPATIBILITY', `The database is ${db.status}.`);
    try {
      await this.provider.secrets.describeSecret(scope.aws, input.secretArn);
      checks.push({ name: 'SECRET_ACCESSIBLE', passed: true, message: 'The credentials secret is accessible.' });
    } catch (err) {
      checks.push({ name: 'SECRET_ACCESSIBLE', passed: false, message: isNotFound(err) ? 'The secret was not found.' : 'The secret cannot be accessed.' });
      if (isNotFound(err) || (isAwsProviderError(err) && err.kind === 'ACCESS_DENIED')) return result('AUTHENTICATION', 'The database credentials secret is not accessible.');
      throw err;
    }
    const wg = await this.provider.redshift.getWorkgroup(scope.aws, input.workgroupName);
    const wgSubnets = await this.provider.network.describeSubnets(scope.aws, { subnetIds: wg.subnetIds });
    const wgVpc = wgSubnets[0]?.vpcId;
    const sameVpc = !!db.vpcId && db.vpcId === wgVpc;
    checks.push({ name: 'SAME_VPC', passed: sameVpc, message: sameVpc ? 'The workgroup and database share a VPC.' : 'The workgroup and database are in different VPCs; peering or routing is required.' });
    if (!sameVpc) return result('NETWORK', 'The workgroup cannot reach the database VPC.');
    const groups = db.securityGroupIds.length ? await this.provider.network.describeSecurityGroups(scope.aws, { groupIds: db.securityGroupIds }) : [];
    const allowed = groups.some((g) =>
      g.rules.some(
        (r) =>
          r.direction === 'INGRESS' &&
          (r.protocol === '-1' || (r.protocol === 'tcp' && r.fromPort <= (db.port ?? 0) && r.toPort >= (db.port ?? 0))) &&
          ((r.referencedGroupId && wg.securityGroupIds.includes(r.referencedGroupId)) || (r.cidr && wgSubnets.some((s) => cidrContains(r.cidr!, s.cidrBlock)))),
      ),
    );
    checks.push({ name: 'SECURITY_GROUP_INGRESS', passed: allowed, message: allowed ? `Database security groups allow port ${db.port} from the workgroup.` : `No database security group rule allows port ${db.port} from the workgroup.` });
    if (!allowed) return result('NETWORK', `Inbound port ${db.port} from the workgroup is not allowed.`);
    await this.audit.record(req, { action: 'RDS_CONNECTION_PREREQUISITES_CHECKED', resourceRef: db.arn, outcome: 'SUCCESS', details: { authenticationVerified: false } });
    return result(
      'PREREQUISITES_MET',
      'All federated-query prerequisites are satisfied. Credentials and live connectivity were not verified; they are checked when the external schema is first queried.',
    );
  }

  @Get('rds/integrations')
  @RequirePermissions('rds:read')
  async integrations(@CurrentScope() scope: RegionScope) {
    const rows = await this.prisma.rdsIntegration.findMany({ where: { accountId: scope.account.id, region: scope.region, status: { not: 'DELETED' } }, orderBy: { createdAt: 'desc' }, take: 500 });
    return rows.map(integrationDto);
  }

  @Post('rds/integrations')
  @RequirePermissions('rds:manage')
  @HttpCode(202)
  async createIntegration(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(createRdsIntegrationRequest, body);
    const [, , , region, account] = input.sourceArn.split(':');
    if (region !== scope.region || account !== scope.account.accountNumber) {
      throw unprocessable('The source database must be in this account and region.', [{ field: 'sourceArn', code: 'RESOURCE_OUT_OF_SCOPE', message: 'Select a database in this account and region.' }]);
    }
    const db = (await this.provider.rds.listDatabases(scope.aws)).find((d) => d.arn === input.sourceArn);
    if (!db) throw unprocessable('The source database was not found.', [{ field: 'sourceArn', code: 'RDS_DATABASE_NOT_FOUND', message: 'Select a discovered database.' }]);
    if (!FEDERATED_ENGINES.has(db.engine)) throw unprocessable(`${db.engine} is not supported.`, [{ field: 'sourceArn', code: 'ENGINE_UNSUPPORTED', message: 'Federated queries support PostgreSQL and MySQL engines.' }]);
    if (!db.endpoint || !db.port) throw unprocessable('The database has no endpoint yet.', [{ field: 'sourceArn', code: 'ENDPOINT_UNAVAILABLE', message: 'Wait until the database is available.' }]);
    const ns = await this.provider.redshift.getNamespace(scope.aws, input.targetNamespaceName);
    const iamRoleArn = input.iamRoleArn ?? ns.defaultIamRoleArn;
    if (!iamRoleArn || !ns.iamRoles.includes(iamRoleArn)) {
      throw unprocessable('An IAM role associated with the namespace is required.', [{ field: 'iamRoleArn', code: 'IAM_ROLE_NOT_ASSOCIATED', message: 'Associate a role with Secrets Manager access to the namespace.' }]);
    }
    const target = await this.databaseTarget(scope, input.targetNamespaceName, input.workgroupName);
    const database = input.database ?? target.database;
    const statement = buildCreateExternalSchema({ schemaName: input.externalSchemaName, engine: db.engine, sourceDatabase: input.sourceDatabase ?? db.databaseName ?? 'postgres', endpoint: db.endpoint, port: db.port, iamRoleArn, secretArn: input.secretArn });
    const existing = await this.prisma.rdsIntegration.findFirst({ where: { accountId: scope.account.id, region: scope.region, workgroupName: target.workgroupName, databaseName: database, externalSchema: input.externalSchemaName, status: { not: 'DELETED' } } });
    if (existing) throw conflict(`External schema ${input.externalSchemaName} is already integrated.`, ErrorCodes.RESOURCE_EXISTS);
    // Reject schemas that already exist in the database: the console must never adopt (and later
    // drop) a schema it did not create. The CREATE statement also omits IF NOT EXISTS as a guard
    // against races between this check and execution.
    if (await this.schemaExists(scope, target.workgroupName, database, input.externalSchemaName)) {
      throw new AppError(409, ErrorCodes.RESOURCE_EXISTS, `Schema ${input.externalSchemaName} already exists in database ${database}.`, {
        fieldErrors: [{ field: 'externalSchemaName', code: 'SCHEMA_EXISTS', message: 'Choose a schema name that does not already exist.' }],
      });
    }
    const { job, integration } = await this.prisma.$transaction(async (tx) => {
      const integration = await tx.rdsIntegration.create({
        data: {
          organizationId: req.principal!.organizationId,
          accountId: scope.account.id,
          region: scope.region,
          name: input.name,
          sourceArn: db.arn,
          sourceEngine: db.engine,
          targetNamespace: input.targetNamespaceName,
          workgroupName: target.workgroupName,
          databaseName: database,
          externalSchema: input.externalSchemaName,
          sourceDatabase: input.sourceDatabase ?? db.databaseName ?? 'postgres',
          secretArn: input.secretArn,
          iamRoleArn,
          sourceEndpoint: db.endpoint,
          createdBy: req.principal!.userId,
        },
      });
      const job = await this.jobs.enqueue(tx, req, 'CREATE_RDS_INTEGRATION', { integrationId: integration.id, workgroupName: target.workgroupName, database, statement }, { resourceName: input.name });
      await tx.rdsIntegration.update({ where: { id: integration.id }, data: { jobId: job.id } });
      await this.audit.record(req, { action: 'RDS_INTEGRATION_REQUESTED', resourceRef: db.arn, outcome: 'SUCCESS', operationId: job.id, details: { externalSchema: input.externalSchemaName, namespace: input.targetNamespaceName } }, tx);
      return { job, integration };
    });
    return { ...toAccepted(job), integrationId: integration.id };
  }

  @Delete('rds/integrations/:id')
  @RequirePermissions('rds:manage')
  @HttpCode(202)
  async deleteIntegration(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('id') id: string): Promise<OperationAccepted> {
    if (!uuid.safeParse(id).success) throw notFound();
    const integration = await this.prisma.rdsIntegration.findFirst({ where: { id, accountId: scope.account.id, region: scope.region, status: { not: 'DELETED' } } });
    if (!integration) throw notFound();
    if (integration.status === 'CREATING' || integration.status === 'DELETING') throw conflict(`The integration is ${integration.status}.`, ErrorCodes.INVALID_STATE, integration.jobId ?? undefined);
    await this.confirmations.consume(req, scope, confirmationIdFrom(req), 'DELETE_RDS_INTEGRATION', id);
    const job = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.rdsIntegration.updateMany({ where: { id, version: integration.version }, data: { status: 'DELETING', version: { increment: 1 } } });
      if (updated.count !== 1) throw conflict('The integration was modified concurrently.', ErrorCodes.VERSION_CONFLICT);
      // Only schemas the console verifiably created are dropped (and re-validated first). Failed or
      // legacy integrations without proven ownership only have their application record removed.
      const dropSchema = integration.schemaOwned && integration.status === 'AVAILABLE';
      const j = await this.jobs.enqueue(
        tx,
        req,
        'DELETE_RDS_INTEGRATION',
        {
          integrationId: id,
          workgroupName: integration.workgroupName,
          database: integration.databaseName,
          statement: buildDropExternalSchema(integration.externalSchema),
          dropSchema,
          verifyStatement: buildDescribeExternalSchema(integration.externalSchema),
          expected: { sourceDatabase: integration.sourceDatabase, endpoint: integration.sourceEndpoint ?? undefined },
        },
        { resourceName: integration.name },
      );
      await tx.rdsIntegration.update({ where: { id }, data: { jobId: j.id } });
      await this.audit.record(req, { action: 'RDS_INTEGRATION_DELETE_REQUESTED', resourceRef: integration.sourceArn, outcome: 'SUCCESS', operationId: j.id, details: { externalSchema: integration.externalSchema, schemaDropped: dropSchema } }, tx);
      return j;
    });
    return toAccepted(job);
  }
}
