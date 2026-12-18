import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Req } from '@nestjs/common';
import { AwsAccountDto, AwsRegionDto, registerAccountRequest, updatePreferencesRequest, ValidateAccountResult } from '@redshift-console/api-contract';
import { AwsProvider, isAwsProviderError } from '@redshift-console/aws-provider';
import { AwsAccount, Prisma, PrismaClient } from '@redshift-console/database';
import { buildAwsContext } from '@redshift-console/domain';
import type { Request } from 'express';
import { AuthzService } from '../auth/authz.service';
import { CurrentAccountScope, CurrentPrincipal, RequireOrgPermissions, RequirePermissions } from '../auth/decorators';
import { APP_CONFIG, AppConfig } from '../config';
import { conflict, unprocessable } from '../common/errors';
import { parse } from '../common/http';
import type { Principal, Scope } from '../common/types';
import { AuditService } from '../core/audit.service';
import { AWS_PROVIDER, PRISMA } from '../core/tokens';
import { REGION_NAMES } from './support';

function accountDto(a: AwsAccount, regions: string[]): AwsAccountDto {
  return {
    id: a.id,
    accountNumber: a.accountNumber,
    alias: a.alias ?? undefined,
    roleArn: a.roleArn,
    queryRoleArn: a.queryRoleArn ?? undefined,
    status: a.status as AwsAccountDto['status'],
    defaultRegion: a.defaultRegion ?? undefined,
    regions,
    lastValidatedAt: a.lastValidatedAt?.toISOString(),
    createdAt: a.createdAt.toISOString(),
  };
}

@Controller()
export class AccountsController {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(AWS_PROVIDER) private readonly provider: AwsProvider,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
  ) {}

  @Get('accounts')
  async list(@CurrentPrincipal() principal: Principal): Promise<AwsAccountDto[]> {
    const grants = await this.authz.accountGrants(principal);
    return grants.filter((g) => g.permissions.has('accounts:read')).map((g) => accountDto(g.account, g.regions));
  }

  @Post('accounts')
  @RequireOrgPermissions('accounts:manage')
  @HttpCode(201)
  async register(@Req() req: Request, @CurrentPrincipal() principal: Principal, @Body() body: unknown): Promise<AwsAccountDto> {
    const input = parse(registerAccountRequest, body);
    const roleAccount = input.roleArn.split(':')[4];
    if (roleAccount !== input.accountNumber) {
      throw unprocessable('The role must belong to the registered account.', [{ field: 'roleArn', code: 'ROLE_ACCOUNT_MISMATCH', message: 'The role ARN account does not match accountNumber.' }]);
    }
    if (input.queryRoleArn && input.queryRoleArn.split(':')[4] !== input.accountNumber) {
      throw unprocessable('The query role must belong to the registered account.', [{ field: 'queryRoleArn', code: 'ROLE_ACCOUNT_MISMATCH', message: 'The query role ARN account does not match accountNumber.' }]);
    }
    const regions = [...new Set(input.regions ?? [input.defaultRegion ?? 'us-east-1'])];
    if (input.defaultRegion && !regions.includes(input.defaultRegion)) regions.push(input.defaultRegion);
    const existing = await this.prisma.awsAccount.findUnique({ where: { organizationId_accountNumber: { organizationId: principal.organizationId, accountNumber: input.accountNumber } } });
    if (existing) throw conflict('This AWS account is already registered.', 'RESOURCE_EXISTS');
    const account = await this.prisma.$transaction(async (tx) => {
      const a = await tx.awsAccount.create({
        data: {
          organizationId: principal.organizationId,
          accountNumber: input.accountNumber,
          alias: input.alias,
          roleArn: input.roleArn,
          queryRoleArn: input.queryRoleArn,
          externalId: input.externalId,
          defaultRegion: input.defaultRegion ?? regions[0],
          createdBy: principal.userId,
        },
      });
      await tx.accountRegion.createMany({ data: regions.map((region) => ({ accountId: a.id, region })) });
      return a;
    });
    await this.audit.record(req, { action: 'ACCOUNT_REGISTERED', resourceRef: `aws-account:${account.accountNumber}`, outcome: 'SUCCESS', accountId: account.id, details: { roleArn: account.roleArn, regions } });
    return accountDto(account, regions.sort());
  }

  @Post('accounts/:accountId/validate')
  @RequireOrgPermissions('accounts:manage')
  @RequirePermissions('accounts:read')
  @HttpCode(200)
  async validate(@Req() req: Request, @CurrentAccountScope() scope: Scope): Promise<ValidateAccountResult> {
    const account = scope.account;
    const region = account.defaultRegion ?? 'us-east-1';
    const checkedAt = new Date();
    const problems: string[] = [];
    let assumedRoleArn: string | undefined;
    for (const identity of ['management', 'query'] as const) {
      if (identity === 'query' && !account.queryRoleArn) continue;
      try {
        const ctx = buildAwsContext(account, region, { requestId: req.requestId, actor: 'validation', identity });
        const caller = await this.provider.sts.getCallerIdentity(ctx);
        const roleName = ctx.roleArn.split('/').pop();
        if (caller.account !== account.accountNumber) problems.push(`The ${identity} role resolved to a different AWS account.`);
        else if (!caller.arn.includes(`:assumed-role/${roleName}/`)) problems.push(`The ${identity} role assumption returned an unexpected identity.`);
        else if (identity === 'management') assumedRoleArn = caller.arn;
      } catch (err) {
        problems.push(isAwsProviderError(err) && err.kind === 'ACCESS_DENIED'
          ? `The ${identity} role could not be assumed. Verify its trust policy allows this application${account.externalId ? ' with the configured external ID' : ''}.`
          : `The ${identity} role could not be validated (${isAwsProviderError(err) ? err.kind : 'error'}).`);
      }
    }
    const valid = problems.length === 0;
    await this.prisma.awsAccount.update({
      where: { id: account.id },
      data: { status: valid ? 'ACTIVE' : 'ERROR', lastValidatedAt: checkedAt, lastValidationError: valid ? null : problems.join(' '), version: { increment: 1 } },
    });
    await this.audit.record(req, { action: 'ACCOUNT_VALIDATED', resourceRef: `aws-account:${account.accountNumber}`, outcome: valid ? 'SUCCESS' : 'FAILURE', details: { problems } });
    return { valid, accountId: account.id, assumedRoleArn, message: valid ? 'Role assumption succeeded.' : problems.join(' '), checkedAt: checkedAt.toISOString() };
  }

  @Get('accounts/:accountId/regions')
  @RequirePermissions('accounts:read')
  async regions(@CurrentAccountScope() scope: Scope): Promise<AwsRegionDto[]> {
    const rows = await this.prisma.accountRegion.findMany({ where: { accountId: scope.account.id, enabled: true }, orderBy: { region: 'asc' } });
    return rows.map((r) => ({ code: r.region, name: REGION_NAMES[r.region] ?? r.region, enabled: r.enabled, serverlessSupported: this.config.SERVERLESS_REGIONS.includes(r.region) }));
  }

  @Get('preferences')
  async getPreferences(@CurrentPrincipal() p: Principal): Promise<Record<string, unknown>> {
    const row = await this.prisma.userPreference.findUnique({ where: { userId_organizationId: { userId: p.userId, organizationId: p.organizationId } } });
    return { ...((row?.settings ?? {}) as Record<string, unknown>), version: row?.version ?? 0 };
  }

  @Patch('preferences')
  async updatePreferences(@CurrentPrincipal() p: Principal, @Body() body: unknown): Promise<Record<string, unknown>> {
    const input = parse(updatePreferencesRequest, body);
    if (input.defaultAccountId) {
      const grants = await this.authz.accountGrants(p);
      const grant = grants.find((g) => g.account.id === input.defaultAccountId);
      if (!grant) throw unprocessable('The default account is not authorized.', [{ field: 'defaultAccountId', code: 'ACCOUNT_NOT_AUTHORIZED', message: 'Select an account you can access.' }]);
      if (input.defaultRegion && !grant.regions.includes(input.defaultRegion)) {
        throw unprocessable('The default region is not enabled for the account.', [{ field: 'defaultRegion', code: 'REGION_NOT_ENABLED', message: 'Select an enabled region.' }]);
      }
    }
    const key = { userId_organizationId: { userId: p.userId, organizationId: p.organizationId } };
    const current = await this.prisma.userPreference.findUnique({ where: key });
    const merged: Record<string, unknown> = { ...((current?.settings ?? {}) as Record<string, unknown>) };
    for (const [k, v] of Object.entries(input)) {
      if (v === null) delete merged[k];
      else if (v !== undefined) merged[k] = v;
    }
    const row = await this.prisma.userPreference.upsert({
      where: key,
      create: { userId: p.userId, organizationId: p.organizationId, settings: merged as Prisma.InputJsonValue },
      update: { settings: merged as Prisma.InputJsonValue, version: { increment: 1 } },
    });
    return { ...merged, version: row.version };
  }
}
