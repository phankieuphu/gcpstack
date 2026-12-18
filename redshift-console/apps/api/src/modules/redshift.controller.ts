import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
import {
  createNamespaceRequest,
  createSnapshotRequest,
  createUsageLimitRequest,
  createWorkgroupRequest,
  ErrorCodes,
  listQuery,
  OperationAccepted,
  provisioningRequest,
  ProvisioningValidationResult,
  restorationRequest,
  serverlessName,
  updateNamespaceRequest,
  updateNamespaceRolesRequest,
  updateUsageLimitRequest,
  updateWorkgroupRequest,
  ValidationIssue,
} from '@redshift-console/api-contract';
import { AwsProvider, isNotFound, Namespace, UsageLimit, Workgroup } from '@redshift-console/aws-provider';
import { PrismaClient } from '@redshift-console/database';
import {
  evaluateNetworkSelection,
  fetchRoles,
  findKmsKey,
  listInMemory,
  ProvisioningPolicy,
  validateAdminUsername,
  validateCapacity,
  validateDatabaseName,
  validateIamRoles,
  validateKmsKey,
  validateProvisioning,
  validateTags,
} from '@redshift-console/domain';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { CurrentScope, RequirePermissions } from '../auth/decorators';
import { APP_CONFIG, AppConfig } from '../config';
import { observed, ok } from '../common/envelope';
import { conflict, unprocessable } from '../common/errors';
import { parse } from '../common/http';
import type { RegionScope } from '../common/types';
import { AuditService } from '../core/audit.service';
import { ConfirmationService } from '../core/confirmation.service';
import { IdempotencyService } from '../core/idempotency.service';
import { JobsService, toAccepted, toOperationDto } from '../core/jobs.service';
import { AWS_PROVIDER, PRISMA, PROVISIONING_POLICY } from '../core/tokens';
import { confirmationIdFrom, listAll, mapLimit, namespaceDto, normalizeStatus, snapshotDto, workgroupDto } from './support';

const SCOPE = 'accounts/:accountId/regions/:region';

const issuesError = (message: string, issues: ValidationIssue[], code: string = ErrorCodes.VALIDATION_FAILED) =>
  unprocessable(
    message,
    issues.map((i) => ({ field: i.field ?? '(request)', code: i.code, message: i.message })),
    code,
  );

function usageLimitDto(l: UsageLimit) {
  return { id: l.id, arn: l.arn, resourceArn: l.resourceArn, usageType: l.usageType, amount: l.amount, period: l.period, breachAction: l.breachAction };
}

@Controller(SCOPE)
export class RedshiftController {
  constructor(
    @Inject(AWS_PROVIDER) private readonly provider: AwsProvider,
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(PROVISIONING_POLICY) private readonly policy: ProvisioningPolicy,
    private readonly audit: AuditService,
    private readonly idempotency: IdempotencyService,
    private readonly jobs: JobsService,
    private readonly confirmations: ConfirmationService,
  ) {}

  private async namespaceInventory(scope: RegionScope): Promise<{ items: Namespace[]; truncated: boolean }> {
    return listAll((nextToken) => this.provider.redshift.listNamespaces(scope.aws, { nextToken }), this.config.INVENTORY_LIMIT);
  }

  private async workgroupInventory(scope: RegionScope): Promise<{ items: Workgroup[]; truncated: boolean }> {
    return listAll((nextToken) => this.provider.redshift.listWorkgroups(scope.aws, { nextToken }), this.config.INVENTORY_LIMIT);
  }

  private async allWorkgroups(scope: RegionScope): Promise<Workgroup[]> {
    return (await this.workgroupInventory(scope)).items;
  }

  private async withTags<T extends { arn: string }>(scope: RegionScope, items: T[], needed: boolean): Promise<Map<string, Record<string, string>>> {
    const tags = new Map<string, Record<string, string>>();
    if (!needed) return tags;
    await mapLimit(items, 5, async (i) => tags.set(i.arn, await this.provider.redshift.listTags(scope.aws, i.arn).catch(() => ({}))));
    return tags;
  }

  // -------------------------------------------------------------------------------------------
  // Dashboard
  // -------------------------------------------------------------------------------------------
  @Get('dashboard')
  @RequirePermissions('redshift:read')
  async dashboard(@Req() req: Request, @CurrentScope() scope: RegionScope) {
    const [nsInventory, wgInventory] = await Promise.all([this.namespaceInventory(scope), this.workgroupInventory(scope)]);
    const [namespaces, workgroups] = [nsInventory.items, wgInventory.items];
    const inventoryTruncated = nsInventory.truncated || wgInventory.truncated;
    const since = new Date(Date.now() - 24 * 3600_000);
    const [activeOperationsCount, recentQueriesCount, recentJobs, failedRecently] = await Promise.all([
      this.prisma.provisioningJob.count({ where: { accountId: scope.account.id, region: scope.region, status: { in: ['PENDING', 'VALIDATING', 'RUNNING', 'WAITING_FOR_AWS', 'RETRY_WAIT'] } } }),
      this.prisma.queryHistory.count({ where: { accountId: scope.account.id, region: scope.region, ownerId: req.principal!.userId, createdAt: { gte: since } } }),
      scope.permissions.has('operations:read')
        ? this.prisma.provisioningJob.findMany({ where: { accountId: scope.account.id, region: scope.region }, orderBy: { createdAt: 'desc' }, take: 5 })
        : Promise.resolve([]),
      this.prisma.provisioningJob.count({ where: { accountId: scope.account.id, region: scope.region, status: { in: ['FAILED', 'PARTIALLY_FAILED'] }, completedAt: { gte: since } } }),
    ]);
    const steps = await this.prisma.jobStep.findMany({ where: { jobId: { in: recentJobs.map((j) => j.id) } } });
    const alerts: Array<{ id: string; severity: 'info' | 'warning' | 'error'; title: string; message: string }> = [];
    for (const w of workgroups.filter((w) => w.publiclyAccessible)) {
      alerts.push({ id: `public-${w.name}`, severity: 'warning', title: 'Publicly accessible workgroup', message: `Workgroup ${w.name} is publicly accessible.` });
    }
    if (inventoryTruncated) {
      alerts.push({ id: 'inventory-truncated', severity: 'info', title: 'Large inventory', message: `This region has more than ${this.config.INVENTORY_LIMIT} namespaces or workgroups; counts and capacity cover the first ${this.config.INVENTORY_LIMIT}.` });
    }
    if (failedRecently) alerts.push({ id: 'failed-operations', severity: 'error', title: 'Failed operations', message: `${failedRecently} operation(s) failed in the last 24 hours.` });
    const transitional = [...namespaces, ...workgroups].some((r) => ['CREATING', 'MODIFYING', 'DELETING'].includes(normalizeStatus(r.status)));
    return observed({
      namespaceCount: namespaces.length,
      workgroupCount: workgroups.length,
      activeOperationsCount,
      recentQueriesCount,
      totalBaseCapacityRpu: workgroups.filter((w) => w.status === 'AVAILABLE').reduce((s, w) => s + w.baseCapacity, 0),
      estimatedMonthlyCost: { amount: '0.00', currency: 'USD', unavailableReason: 'See cost estimates for consumption-based estimates.' },
      healthStatus: failedRecently ? 'ATTENTION_REQUIRED' : transitional ? 'DEGRADED' : 'HEALTHY',
      recentOperations: recentJobs.map((j) => toOperationDto(j, steps.filter((s) => s.jobId === j.id))),
      alerts,
      inventoryTruncated,
    }, undefined, { inventoryTruncated });
  }

  // -------------------------------------------------------------------------------------------
  // Namespaces
  // -------------------------------------------------------------------------------------------
  @Get('namespaces')
  @RequirePermissions('redshift:read')
  async listNamespaces(@CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(listQuery, query);
    const { items, truncated } = await this.namespaceInventory(scope);
    const tags = await this.withTags(scope, items, !!q.tagKey);
    const dtos = items.map((n) => namespaceDto(n, tags.get(n.arn)));
    const page = listInMemory(dtos, { ...q, searchFields: ['name', 'databaseName'], sortFields: ['name', 'status', 'createdAt', 'databaseName'], defaultSort: 'name', statusField: 'status', tagsField: 'tags' });
    return observed(page.items, page.nextCursor, { inventoryTruncated: truncated });
  }

  @Post('namespaces')
  @RequirePermissions('redshift:write')
  @HttpCode(201)
  async createNamespace(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(createNamespaceRequest, body);
    const errors: ValidationIssue[] = [
      ...validateDatabaseName(input.databaseName, 'databaseName'),
      ...validateAdminUsername(input.adminUsername, 'adminUsername'),
      ...validateTags(input.tags ?? {}),
    ];
    const roles = await fetchRoles(this.provider, scope.aws, input.iamRoleArns ?? []);
    errors.push(...validateIamRoles({ accountNumber: scope.account.accountNumber, roleArns: input.iamRoleArns ?? [], defaultRoleArn: input.defaultIamRoleArn, roles: roles.roles, field: 'iamRoleArns' }).errors);
    if (input.kmsKeyId) errors.push(...validateKmsKey(await findKmsKey(this.provider, scope.aws, input.kmsKeyId), 'kmsKeyId'));
    if (input.credentialMode === 'SECRETS_MANAGER' && !input.kmsKeyId) {
      errors.push({ field: 'kmsKeyId', code: 'SECRET_KMS_KEY_REQUIRED', message: 'SECRETS_MANAGER mode requires a customer managed KMS key for the administrator secret.' });
    }
    try {
      await this.provider.redshift.getNamespace(scope.aws, input.name);
      errors.push({ field: 'name', code: 'NAMESPACE_EXISTS', message: `Namespace ${input.name} already exists.` });
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
    if (errors.length) throw issuesError('The namespace configuration is invalid.', errors);
    const ns = await this.provider.redshift.createNamespace(scope.aws, {
      name: input.name,
      databaseName: input.databaseName,
      adminUsername: input.adminUsername,
      manageAdminPassword: true,
      adminPasswordSecretKmsKeyId: input.credentialMode === 'SECRETS_MANAGER' ? input.kmsKeyId : undefined,
      kmsKeyId: input.kmsKeyId,
      iamRoles: input.iamRoleArns ?? [],
      defaultIamRoleArn: input.defaultIamRoleArn,
      logExports: input.logExports ?? ['userlog', 'connectionlog', 'useractivitylog'],
      tags: { ...(input.tags ?? {}), ManagedBy: 'redshift-console', CreatedBy: req.principal!.userId },
    });
    await this.audit.record(req, { action: 'NAMESPACE_CREATED', resourceRef: ns.arn, outcome: 'SUCCESS', details: { name: ns.name } });
    return namespaceDto(ns, input.tags);
  }

  @Get('namespaces/:name')
  @RequirePermissions('redshift:read')
  async getNamespace(@CurrentScope() scope: RegionScope, @Param('name') name: string) {
    parse(serverlessName, name);
    const ns = await this.provider.redshift.getNamespace(scope.aws, name);
    return observed(namespaceDto(ns, await this.provider.redshift.listTags(scope.aws, ns.arn).catch(() => undefined)));
  }

  @Patch('namespaces/:name')
  @RequirePermissions('redshift:write')
  async updateNamespace(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('name') name: string, @Body() body: unknown) {
    parse(serverlessName, name);
    const input = parse(updateNamespaceRequest, body);
    const ns = await this.provider.redshift.getNamespace(scope.aws, name);
    const errors: ValidationIssue[] = [...validateTags(input.tags ?? {})];
    if (input.kmsKeyId) errors.push(...validateKmsKey(await findKmsKey(this.provider, scope.aws, input.kmsKeyId), 'kmsKeyId'));
    if (input.defaultIamRoleArn && !ns.iamRoles.includes(input.defaultIamRoleArn)) {
      errors.push({ field: 'defaultIamRoleArn', code: 'DEFAULT_ROLE_NOT_ASSOCIATED', message: 'The default IAM role must be associated with the namespace.' });
    }
    if (errors.length) throw issuesError('The namespace update is invalid.', errors);
    if (ns.status !== 'AVAILABLE') throw conflict(`Namespace ${name} is ${ns.status}; retry when it is AVAILABLE.`, ErrorCodes.INVALID_STATE);
    let updated = ns;
    if (input.kmsKeyId !== undefined || input.defaultIamRoleArn !== undefined || input.logExports !== undefined) {
      updated = await this.provider.redshift.updateNamespace(scope.aws, name, { kmsKeyId: input.kmsKeyId, defaultIamRoleArn: input.defaultIamRoleArn, logExports: input.logExports });
    }
    if (input.tags) await this.provider.redshift.tagResource(scope.aws, ns.arn, input.tags);
    await this.audit.record(req, { action: 'NAMESPACE_UPDATED', resourceRef: ns.arn, outcome: 'SUCCESS', details: { fields: Object.keys(input) } });
    return namespaceDto(updated);
  }

  @Delete('namespaces/:name')
  @RequirePermissions('redshift:delete')
  @HttpCode(202)
  async deleteNamespace(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('name') name: string): Promise<OperationAccepted> {
    parse(serverlessName, name);
    const active = await this.jobs.findActive(scope.account.id, scope.region, 'DELETE_NAMESPACE', name);
    if (active) throw conflict(`A deletion of ${name} is already in progress.`, ErrorCodes.CONFLICT, active.id);
    const options = await this.confirmations.consume(req, scope, confirmationIdFrom(req), 'DELETE_NAMESPACE', name);
    const job = await this.prisma.$transaction(async (tx) => {
      const j = await this.jobs.enqueue(tx, req, 'DELETE_NAMESPACE', { namespaceName: name, finalSnapshotName: options.finalSnapshotName }, { resourceName: name });
      await this.audit.record(req, { action: 'NAMESPACE_DELETE_REQUESTED', resourceRef: `namespace:${name}`, outcome: 'SUCCESS', operationId: j.id, details: { finalSnapshotName: options.finalSnapshotName } }, tx);
      return j;
    });
    return toAccepted(job);
  }

  // -------------------------------------------------------------------------------------------
  // Workgroups
  // -------------------------------------------------------------------------------------------
  @Get('workgroups')
  @RequirePermissions('redshift:read')
  async listWorkgroups(@CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(listQuery, query);
    const { items, truncated } = await this.workgroupInventory(scope);
    const tags = await this.withTags(scope, items, !!q.tagKey);
    const dtos = items.map((w) => workgroupDto(w, tags.get(w.arn)));
    const page = listInMemory(dtos, {
      ...q,
      searchFields: ['name', 'namespaceName'],
      sortFields: ['name', 'namespaceName', 'status', 'baseCapacity', 'maxCapacity', 'createdAt'],
      defaultSort: 'name',
      statusField: 'status',
      tagsField: 'tags',
    });
    return observed(page.items, page.nextCursor, { inventoryTruncated: truncated });
  }

  private async validateWorkgroupNetwork(scope: RegionScope, input: { subnetIds: string[]; securityGroupIds: string[]; publiclyAccessible: boolean }) {
    const subnets = await this.provider.network.describeSubnets(scope.aws, { subnetIds: input.subnetIds }).catch((err) => {
      if (isNotFound(err)) return [];
      throw err;
    });
    const vpcId = subnets[0]?.vpcId ?? 'vpc-unknown';
    return evaluateNetworkSelection(this.provider, scope.aws, { vpcId, ...input }, this.policy.network);
  }

  @Post('workgroups')
  @RequirePermissions('redshift:write')
  @HttpCode(201)
  async createWorkgroup(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(createWorkgroupRequest, body);
    const errors: ValidationIssue[] = [...validateCapacity(input.baseCapacity, input.maxCapacity, this.policy.capacity, ''), ...validateTags(input.tags ?? {})].map((e) => ({
      ...e,
      field: e.field?.replace(/^\./, ''),
    }));
    if (!input.costAcknowledged) errors.push({ field: 'costAcknowledged', code: 'COST_ACKNOWLEDGEMENT_REQUIRED', message: 'Acknowledge that the workgroup incurs AWS charges while running.' });
    const network = await this.validateWorkgroupNetwork(scope, input);
    errors.push(...network.errors.map((e) => ({ ...e, field: e.field?.replace(/^network\./, '') })));
    try {
      const ns = await this.provider.redshift.getNamespace(scope.aws, input.namespaceName);
      if (ns.status !== 'AVAILABLE') errors.push({ field: 'namespaceName', code: 'NAMESPACE_NOT_AVAILABLE', message: `Namespace ${ns.name} is ${ns.status}.` });
    } catch (err) {
      if (!isNotFound(err)) throw err;
      errors.push({ field: 'namespaceName', code: 'NAMESPACE_NOT_FOUND', message: `Namespace ${input.namespaceName} was not found.` });
    }
    const workgroups = await this.allWorkgroups(scope);
    if (workgroups.some((w) => w.name === input.name)) errors.push({ field: 'name', code: 'WORKGROUP_EXISTS', message: `Workgroup ${input.name} already exists.` });
    if (workgroups.some((w) => w.namespaceName === input.namespaceName)) errors.push({ field: 'namespaceName', code: 'NAMESPACE_HAS_WORKGROUP', message: 'The namespace is already associated with a workgroup.' });
    if (errors.length) throw issuesError('The workgroup configuration is invalid.', errors, network.errors.length === errors.length ? ErrorCodes.NETWORK_CONFIGURATION_INVALID : ErrorCodes.VALIDATION_FAILED);
    const wg = await this.provider.redshift.createWorkgroup(scope.aws, {
      name: input.name,
      namespaceName: input.namespaceName,
      baseCapacity: input.baseCapacity,
      maxCapacity: input.maxCapacity,
      subnetIds: input.subnetIds,
      securityGroupIds: input.securityGroupIds,
      publiclyAccessible: input.publiclyAccessible,
      enhancedVpcRouting: input.enhancedVpcRouting ?? false,
      configParameters: { require_ssl: String(input.requireSsl) },
      tags: { ...(input.tags ?? {}), ManagedBy: 'redshift-console', CreatedBy: req.principal!.userId },
    });
    await this.audit.record(req, { action: 'WORKGROUP_CREATED', resourceRef: wg.arn, outcome: 'SUCCESS', details: { name: wg.name, baseCapacity: wg.baseCapacity, maxCapacity: wg.maxCapacity, costAcknowledged: true } });
    return workgroupDto(wg, input.tags);
  }

  @Get('workgroups/:name')
  @RequirePermissions('redshift:read')
  async getWorkgroup(@CurrentScope() scope: RegionScope, @Param('name') name: string) {
    parse(serverlessName, name);
    const wg = await this.provider.redshift.getWorkgroup(scope.aws, name);
    return observed(workgroupDto(wg, await this.provider.redshift.listTags(scope.aws, wg.arn).catch(() => undefined)));
  }

  @Patch('workgroups/:name')
  @RequirePermissions('redshift:write')
  async updateWorkgroup(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('name') name: string, @Body() body: unknown) {
    parse(serverlessName, name);
    const input = parse(updateWorkgroupRequest, body);
    const wg = await this.provider.redshift.getWorkgroup(scope.aws, name);
    const base = input.baseCapacity ?? wg.baseCapacity;
    const max = input.maxCapacity ?? wg.maxCapacity;
    const errors: ValidationIssue[] = [...validateCapacity(base, max, this.policy.capacity, ''), ...validateTags(input.tags ?? {})].map((e) => ({ ...e, field: e.field?.replace(/^\./, '') }));
    const increasesCost = base > wg.baseCapacity || (max ?? 0) > (wg.maxCapacity ?? 0);
    if (increasesCost && !input.costAcknowledged) {
      errors.push({ field: 'costAcknowledged', code: 'COST_ACKNOWLEDGEMENT_REQUIRED', message: 'Increasing capacity increases AWS charges; acknowledge the cost change.' });
    }
    if (input.subnetIds || input.securityGroupIds || input.publiclyAccessible !== undefined) {
      const network = await this.validateWorkgroupNetwork(scope, {
        subnetIds: input.subnetIds ?? wg.subnetIds,
        securityGroupIds: input.securityGroupIds ?? wg.securityGroupIds,
        publiclyAccessible: input.publiclyAccessible ?? wg.publiclyAccessible,
      });
      errors.push(...network.errors.map((e) => ({ ...e, field: e.field?.replace(/^network\./, '') })));
    }
    if (errors.length) throw issuesError('The workgroup update is invalid.', errors);
    if (wg.status !== 'AVAILABLE') throw conflict(`Workgroup ${name} is ${wg.status}; retry when it is AVAILABLE.`, ErrorCodes.INVALID_STATE);
    const { tags, costAcknowledged, ...changes } = input;
    let updated = wg;
    if (Object.values(changes).some((v) => v !== undefined)) updated = await this.provider.redshift.updateWorkgroup(scope.aws, name, changes);
    if (tags) await this.provider.redshift.tagResource(scope.aws, wg.arn, tags);
    await this.audit.record(req, { action: 'WORKGROUP_UPDATED', resourceRef: wg.arn, outcome: 'SUCCESS', details: { changes, costAcknowledged } });
    return workgroupDto(updated);
  }

  @Delete('workgroups/:name')
  @RequirePermissions('redshift:delete')
  @HttpCode(202)
  async deleteWorkgroup(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('name') name: string): Promise<OperationAccepted> {
    parse(serverlessName, name);
    const active = await this.jobs.findActive(scope.account.id, scope.region, 'DELETE_WORKGROUP', name);
    if (active) throw conflict(`A deletion of ${name} is already in progress.`, ErrorCodes.CONFLICT, active.id);
    await this.confirmations.consume(req, scope, confirmationIdFrom(req), 'DELETE_WORKGROUP', name);
    const job = await this.prisma.$transaction(async (tx) => {
      const j = await this.jobs.enqueue(tx, req, 'DELETE_WORKGROUP', { workgroupName: name }, { resourceName: name });
      await this.audit.record(req, { action: 'WORKGROUP_DELETE_REQUESTED', resourceRef: `workgroup:${name}`, outcome: 'SUCCESS', operationId: j.id }, tx);
      return j;
    });
    return toAccepted(job);
  }

  @Get('workgroups/:name/endpoint')
  @RequirePermissions('redshift:read')
  async endpoint(@CurrentScope() scope: RegionScope, @Param('name') name: string) {
    parse(serverlessName, name);
    const wg = await this.provider.redshift.getWorkgroup(scope.aws, name);
    if (!wg.endpoint) throw conflict(`Workgroup ${name} does not have an endpoint yet (status ${wg.status}).`, ErrorCodes.INVALID_STATE);
    const ns = await this.provider.redshift.getNamespace(scope.aws, wg.namespaceName);
    const { address, port } = wg.endpoint;
    return observed({
      workgroupName: wg.name,
      address,
      port,
      vpcEndpoints: wg.endpoint.vpcEndpoints,
      jdbcUrl: `jdbc:redshift://${address}:${port}/${ns.databaseName}`,
      odbcConnectionString: `Driver={Amazon Redshift (x64)}; Server=${address}; Database=${ns.databaseName}; Port=${port}`,
      databaseName: ns.databaseName,
      publiclyAccessible: wg.publiclyAccessible,
      requireSsl: wg.configParameters.require_ssl !== 'false',
    });
  }

  // -------------------------------------------------------------------------------------------
  // Usage limits
  // -------------------------------------------------------------------------------------------
  @Get('usage-limits')
  @RequirePermissions('redshift:read')
  async listUsageLimits(@CurrentScope() scope: RegionScope, @Query('workgroupName') workgroupName?: string) {
    if (workgroupName) {
      parse(serverlessName, workgroupName);
      const wg = await this.provider.redshift.getWorkgroup(scope.aws, workgroupName);
      const { items } = await listAll((nextToken) => this.provider.redshift.listUsageLimits(scope.aws, { resourceArn: wg.arn, nextToken }), this.config.INVENTORY_LIMIT);
      return observed(items.map(usageLimitDto));
    }
    const { items } = await listAll((nextToken) => this.provider.redshift.listUsageLimits(scope.aws, { nextToken }), this.config.INVENTORY_LIMIT);
    return observed(items.map(usageLimitDto));
  }

  @Post('usage-limits')
  @RequirePermissions('redshift:write')
  @HttpCode(201)
  async createUsageLimit(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(createUsageLimitRequest, body);
    const [, , , region, account] = input.resourceArn.split(':');
    if (region !== scope.region || account !== scope.account.accountNumber) {
      throw unprocessable('The workgroup must belong to the selected account and region.', [{ field: 'resourceArn', code: 'RESOURCE_OUT_OF_SCOPE', message: 'Select a workgroup in this account and region.' }]);
    }
    const limit = await this.provider.redshift.createUsageLimit(scope.aws, input);
    await this.audit.record(req, { action: 'USAGE_LIMIT_CREATED', resourceRef: limit.arn, outcome: 'SUCCESS', details: { amount: limit.amount, period: limit.period, breachAction: limit.breachAction } });
    return usageLimitDto(limit);
  }

  @Patch('usage-limits/:id')
  @RequirePermissions('redshift:write')
  async updateUsageLimit(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('id') id: string, @Body() body: unknown) {
    parse(z.string().min(1).max(256).regex(/^[\w-]+$/), id);
    const input = parse(updateUsageLimitRequest, body);
    const limit = await this.provider.redshift.updateUsageLimit(scope.aws, id, input);
    await this.audit.record(req, { action: 'USAGE_LIMIT_UPDATED', resourceRef: limit.arn, outcome: 'SUCCESS', details: input });
    return usageLimitDto(limit);
  }

  @Delete('usage-limits/:id')
  @RequirePermissions('redshift:write')
  @HttpCode(204)
  async deleteUsageLimit(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('id') id: string): Promise<void> {
    parse(z.string().min(1).max(256).regex(/^[\w-]+$/), id);
    const limit = await this.provider.redshift.getUsageLimit(scope.aws, id);
    await this.provider.redshift.deleteUsageLimit(scope.aws, id);
    await this.audit.record(req, { action: 'USAGE_LIMIT_DELETED', resourceRef: limit.arn, outcome: 'SUCCESS' });
  }

  // -------------------------------------------------------------------------------------------
  // Provisioning
  // -------------------------------------------------------------------------------------------
  @Post('provisioning/validate')
  @RequirePermissions('redshift:provision')
  @HttpCode(200)
  async validateProvisioning(@CurrentScope() scope: RegionScope, @Body() body: unknown): Promise<ProvisioningValidationResult> {
    return validateProvisioning(this.provider, scope.aws, parse(provisioningRequest, body), this.policy);
  }

  @Post('provisioning')
  @RequirePermissions('redshift:provision')
  async provision(@Req() req: Request, @Res({ passthrough: true }) res: Response, @CurrentScope() scope: RegionScope, @Body() body: unknown): Promise<OperationAccepted> {
    const input = parse(provisioningRequest, body);
    const out = await this.idempotency.execute<OperationAccepted>(
      req,
      body,
      {
        required: true,
        before: async () => {
          const active = await this.jobs.findActive(scope.account.id, scope.region, 'PROVISION_REDSHIFT', input.workgroup.name);
          if (active) throw conflict(`Workgroup ${input.workgroup.name} is already being provisioned.`, ErrorCodes.CONFLICT, active.id);
          const report = await validateProvisioning(this.provider, scope.aws, input, this.policy);
          if (!report.valid) {
            const networkOnly = report.errors.every((e) => e.field?.startsWith('network.'));
            await this.audit.record(req, { action: 'PROVISIONING_REJECTED', resourceRef: `workgroup:${input.workgroup.name}`, outcome: 'FAILURE', details: { errors: report.errors.map((e) => e.code) } });
            throw issuesError(
              networkOnly ? 'The selected network configuration is incompatible.' : 'The provisioning configuration is invalid.',
              report.errors,
              networkOnly ? ErrorCodes.NETWORK_CONFIGURATION_INVALID : report.errors.some((e) => e.code === 'COST_ACKNOWLEDGEMENT_REQUIRED') && report.errors.length === 1 ? ErrorCodes.COST_ACKNOWLEDGEMENT_REQUIRED : ErrorCodes.PROVISIONING_CONFIGURATION_INVALID,
            );
          }
        },
      },
      async (tx) => {
        const job = await this.jobs.enqueue(tx, req, 'PROVISION_REDSHIFT', input as unknown as Record<string, unknown>, { resourceName: input.workgroup.name });
        await this.audit.record(
          req,
          { action: 'PROVISIONING_REQUESTED', resourceRef: `workgroup:${input.workgroup.name}`, outcome: 'SUCCESS', operationId: job.id, details: { namespace: input.namespace.name, mode: input.namespace.mode, baseCapacity: input.workgroup.baseCapacity, costAcknowledged: input.costAcknowledged } },
          tx,
        );
        return { status: 202, body: toAccepted(job), ref: job.id };
      },
    );
    res.status(out.status);
    if (out.replayed) res.setHeader('Idempotent-Replayed', 'true');
    return out.body;
  }

  // -------------------------------------------------------------------------------------------
  // Snapshots, recovery points and restoration
  // -------------------------------------------------------------------------------------------
  @Get('snapshots')
  @RequirePermissions('snapshots:read')
  async listSnapshots(@CurrentScope() scope: RegionScope, @Query() query: unknown) {
    const q = parse(listQuery.extend({ namespaceName: serverlessName.optional() }), query);
    const { items, truncated } = await listAll((nextToken) => this.provider.redshift.listSnapshots(scope.aws, { namespaceName: q.namespaceName, nextToken }), this.config.INVENTORY_LIMIT);
    const page = listInMemory(items.map(snapshotDto), { ...q, searchFields: ['name', 'namespaceName'], sortFields: ['name', 'namespaceName', 'createdAt', 'status'], defaultSort: 'createdAt', statusField: 'status' });
    return observed(page.items, page.nextCursor, { inventoryTruncated: truncated });
  }

  @Post('snapshots')
  @RequirePermissions('snapshots:manage')
  @HttpCode(201)
  async createSnapshot(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown) {
    const input = parse(createSnapshotRequest, body);
    const snapshot = await this.provider.redshift.createSnapshot(scope.aws, { ...input, tags: { ManagedBy: 'redshift-console', CreatedBy: req.principal!.userId } });
    await this.audit.record(req, { action: 'SNAPSHOT_CREATED', resourceRef: snapshot.arn, outcome: 'SUCCESS', details: { namespaceName: input.namespaceName } });
    return snapshotDto(snapshot);
  }

  @Delete('snapshots/:id')
  @RequirePermissions('snapshots:manage')
  @HttpCode(204)
  async deleteSnapshot(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('id') id: string): Promise<void> {
    parse(z.string().min(1).max(255).regex(/^[a-z0-9-]+$/), id);
    await this.confirmations.consume(req, scope, confirmationIdFrom(req), 'DELETE_SNAPSHOT', id);
    await this.provider.redshift.deleteSnapshot(scope.aws, id);
    await this.audit.record(req, { action: 'SNAPSHOT_DELETED', resourceRef: `snapshot:${id}`, outcome: 'SUCCESS' });
  }

  @Get('recovery-points')
  @RequirePermissions('snapshots:read')
  async recoveryPoints(@CurrentScope() scope: RegionScope, @Query('namespaceName') namespaceName?: string) {
    if (namespaceName) parse(serverlessName, namespaceName);
    const { items } = await listAll((nextToken) => this.provider.redshift.listRecoveryPoints(scope.aws, { namespaceName, nextToken }), this.config.INVENTORY_LIMIT);
    return observed(items.map((r) => ({ id: r.id, namespaceName: r.namespaceName, workgroupName: r.workgroupName, totalSizeInMegaBytes: r.totalSizeInMegaBytes, createdAt: r.createdAt ?? '' })));
  }

  @Post('restorations')
  @RequirePermissions('snapshots:restore')
  @HttpCode(202)
  async restore(@Req() req: Request, @CurrentScope() scope: RegionScope, @Body() body: unknown): Promise<OperationAccepted> {
    const input = parse(restorationRequest, body);
    const wg = await this.provider.redshift.getWorkgroup(scope.aws, input.workgroupName).catch((err) => {
      if (isNotFound(err)) throw unprocessable('The workgroup was not found.', [{ field: 'workgroupName', code: 'WORKGROUP_NOT_FOUND', message: 'Select an existing workgroup.' }]);
      throw err;
    });
    if (wg.namespaceName !== input.targetNamespaceName) {
      throw unprocessable('The workgroup is not associated with the target namespace.', [{ field: 'workgroupName', code: 'WORKGROUP_NAMESPACE_MISMATCH', message: 'Select the workgroup of the target namespace.' }]);
    }
    const active = await this.jobs.findActive(scope.account.id, scope.region, 'RESTORE_SNAPSHOT', input.targetNamespaceName);
    if (active) throw conflict('A restoration of this namespace is already in progress.', ErrorCodes.CONFLICT, active.id);
    await this.confirmations.consume(req, scope, confirmationIdFrom(req, input), 'RESTORE_NAMESPACE', input.targetNamespaceName, { sourceType: input.sourceType, sourceId: input.sourceId });
    const job = await this.prisma.$transaction(async (tx) => {
      const { confirmationId, ...jobInput } = input;
      const j = await this.jobs.enqueue(tx, req, 'RESTORE_SNAPSHOT', jobInput, { resourceName: input.targetNamespaceName });
      await this.audit.record(req, { action: 'RESTORE_REQUESTED', resourceRef: `namespace:${input.targetNamespaceName}`, outcome: 'SUCCESS', operationId: j.id, details: { sourceType: input.sourceType, sourceId: input.sourceId, confirmationId } }, tx);
      return j;
    });
    return toAccepted(job);
  }

  // Associated IAM roles live under the namespace resource but are governed by IAM permissions.
  @Put('namespaces/:name/roles')
  @RequirePermissions('iam:write', 'redshift:write')
  async updateRoles(@Req() req: Request, @CurrentScope() scope: RegionScope, @Param('name') name: string, @Body() body: unknown) {
    parse(serverlessName, name);
    const parsed = parse(updateNamespaceRolesRequest, body);
    const roles = await fetchRoles(this.provider, scope.aws, parsed.iamRoleArns);
    const report = validateIamRoles({ accountNumber: scope.account.accountNumber, roleArns: parsed.iamRoleArns, defaultRoleArn: parsed.defaultIamRoleArn, roles: roles.roles, field: 'iamRoleArns' });
    if (report.errors.length) throw issuesError('The IAM role selection is invalid.', report.errors.map((e) => ({ ...e, field: e.field === 'namespace.defaultIamRoleArn' ? 'defaultIamRoleArn' : e.field })));
    const ns = await this.provider.redshift.getNamespace(scope.aws, name);
    if (ns.status !== 'AVAILABLE') throw conflict(`Namespace ${name} is ${ns.status}.`, ErrorCodes.INVALID_STATE);
    const updated = await this.provider.redshift.updateNamespace(scope.aws, name, { iamRoles: parsed.iamRoleArns, defaultIamRoleArn: parsed.defaultIamRoleArn });
    await this.audit.record(req, {
      action: 'NAMESPACE_ROLES_UPDATED',
      resourceRef: ns.arn,
      outcome: 'SUCCESS',
      details: { added: parsed.iamRoleArns.filter((r) => !ns.iamRoles.includes(r)), removed: ns.iamRoles.filter((r) => !parsed.iamRoleArns.includes(r)), defaultIamRoleArn: parsed.defaultIamRoleArn },
    });
    return ok({ ...namespaceDto(updated), warnings: report.warnings });
  }
}
