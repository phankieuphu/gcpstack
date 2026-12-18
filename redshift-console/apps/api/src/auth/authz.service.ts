import { Inject, Injectable } from '@nestjs/common';
import { ApplicationRole, APPLICATION_ROLES, ErrorCodes } from '@redshift-console/api-contract';
import { AwsAccount, PrismaClient } from '@redshift-console/database';
import { buildAwsContext, ensureOrganization } from '@redshift-console/domain';
import { APP_CONFIG, AppConfig } from '../config';
import { AppError, notFound } from '../common/errors';
import type { Principal, RegionScope, Scope } from '../common/types';
import { PRISMA } from '../core/tokens';

export interface AccountGrant {
  account: AwsAccount;
  roleNames: string[];
  permissions: Set<string>;
  regions: string[];
}

/**
 * Application-level authorization (layer 1 of 3; AWS IAM and Redshift grants are enforced by
 * AWS independently).
 *  - Organization roles (user_roles) apply to every AWS account in the organization.
 *  - Account access (account_access) grants an additional role for one account.
 *  - An account is visible when the user has any organization role or an account grant.
 */
@Injectable()
export class AuthzService {
  private organizationId?: string;

  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async defaultOrganizationId(): Promise<string> {
    this.organizationId ??= await ensureOrganization(this.prisma, this.config.ORGANIZATION_NAME);
    return this.organizationId;
  }

  async rolePermissions(roleIds: string[]): Promise<Set<string>> {
    if (!roleIds.length) return new Set();
    const rows = await this.prisma.$queryRaw<Array<{ code: string }>>`
      SELECT DISTINCT p.code FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
       WHERE rp.role_id = ANY(${roleIds}::uuid[])`;
    return new Set(rows.map((r) => r.code));
  }

  /** Upserts the identity, membership and (for bootstrap admins / mock personas) role grants. */
  async provisionIdentity(identity: { issuer: string; subject: string; email?: string; name?: string }, grant?: { role: ApplicationRole }): Promise<{ userId: string; organizationId: string }> {
    const organizationId = await this.defaultOrganizationId();
    const user = await this.prisma.user.upsert({
      where: { issuer_subject: { issuer: identity.issuer, subject: identity.subject } },
      create: { issuer: identity.issuer, subject: identity.subject, email: identity.email, displayName: identity.name, lastLoginAt: new Date() },
      update: { email: identity.email, displayName: identity.name, lastLoginAt: new Date() },
    });
    if (user.status !== 'ACTIVE') throw new AppError(403, ErrorCodes.AUTHENTICATION_FAILED, 'This user account is disabled.');
    const membership = await this.prisma.membership.upsert({
      where: { organizationId_userId: { organizationId, userId: user.id } },
      create: { organizationId, userId: user.id },
      update: {},
    });
    if (membership.status !== 'ACTIVE') throw new AppError(403, ErrorCodes.AUTHENTICATION_FAILED, 'Your organization membership is suspended.');
    const bootstrap = identity.email && this.config.BOOTSTRAP_ADMIN_EMAILS.map((e) => e.toLowerCase()).includes(identity.email.toLowerCase());
    const roleName = grant?.role ?? (bootstrap ? 'Administrator' : undefined);
    if (roleName) {
      const role = await this.prisma.role.findUniqueOrThrow({ where: { organizationId_name: { organizationId, name: roleName } } });
      await this.prisma.userRole.upsert({
        where: { membershipId_roleId: { membershipId: membership.id, roleId: role.id } },
        create: { organizationId, membershipId: membership.id, roleId: role.id },
        update: {},
      });
    }
    return { userId: user.id, organizationId };
  }

  async loadPrincipal(session: { id: string; userId: string; organizationId: string }, csrfToken: string): Promise<Principal | undefined> {
    const [user, membership, org] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: session.userId } }),
      this.prisma.membership.findUnique({ where: { organizationId_userId: { organizationId: session.organizationId, userId: session.userId } } }),
      this.prisma.organization.findUnique({ where: { id: session.organizationId } }),
    ]);
    if (!user || user.status !== 'ACTIVE' || !membership || membership.status !== 'ACTIVE' || !org) return undefined;
    const userRoles = await this.prisma.userRole.findMany({ where: { membershipId: membership.id } });
    const roles = await this.prisma.role.findMany({ where: { id: { in: userRoles.map((r) => r.roleId) } } });
    return {
      sessionId: session.id,
      userId: user.id,
      organizationId: org.id,
      organizationName: org.name,
      membershipId: membership.id,
      email: user.email ?? '',
      displayName: user.displayName ?? undefined,
      issuer: user.issuer,
      subject: user.subject,
      orgRoles: roles.map((r) => r.name),
      orgPermissions: await this.rolePermissions(roles.map((r) => r.id)),
      csrfToken,
    };
  }

  /** All accounts visible to the principal with effective permissions per account. */
  async accountGrants(principal: Principal): Promise<AccountGrant[]> {
    const accounts = await this.prisma.awsAccount.findMany({ where: { organizationId: principal.organizationId }, orderBy: { createdAt: 'asc' } });
    const access = await this.prisma.accountAccess.findMany({ where: { membershipId: principal.membershipId } });
    const regions = await this.prisma.accountRegion.findMany({ where: { accountId: { in: accounts.map((a) => a.id) }, enabled: true } });
    const roleIds = [...new Set(access.map((a) => a.roleId))];
    const roles = await this.prisma.role.findMany({ where: { id: { in: roleIds } } });
    const permsByRole = new Map<string, Set<string>>();
    for (const id of roleIds) permsByRole.set(id, await this.rolePermissions([id]));
    const out: AccountGrant[] = [];
    for (const account of accounts) {
      const grant = access.find((a) => a.accountId === account.id);
      if (!grant && principal.orgRoles.length === 0) continue;
      const permissions = new Set([...principal.orgPermissions, ...(grant ? permsByRole.get(grant.roleId) ?? [] : [])]);
      const roleNames = [...principal.orgRoles, ...(grant ? [roles.find((r) => r.id === grant.roleId)?.name ?? ''] : [])].filter(Boolean);
      out.push({ account, roleNames, permissions, regions: regions.filter((r) => r.accountId === account.id).map((r) => r.region).sort() });
    }
    return out;
  }

  /**
   * Resolves the account (and optional region) scope. Accounts or regions outside the caller's
   * authorization are indistinguishable from missing ones (404).
   */
  async resolveScope(principal: Principal, accountId: string, region: string | undefined, requestId: string): Promise<Scope | RegionScope> {
    if (!/^[0-9a-f-]{36}$/i.test(accountId)) throw notFound();
    const grant = (await this.accountGrants(principal)).find((g) => g.account.id === accountId);
    if (!grant) throw notFound();
    if (region === undefined) return { account: grant.account, permissions: grant.permissions };
    if (!grant.regions.includes(region)) throw notFound('The region is not enabled for this account or is outside your authorized scope.');
    if (grant.account.status === 'DISABLED') throw new AppError(409, ErrorCodes.INVALID_STATE, 'This AWS account connection is disabled.');
    if (grant.account.status !== 'ACTIVE') {
      throw new AppError(409, ErrorCodes.INVALID_STATE, 'This AWS account connection has not been validated. Validate the role connection first.');
    }
    return {
      account: grant.account,
      region,
      permissions: grant.permissions,
      aws: buildAwsContext(grant.account, region, { requestId, actor: principal.userId.slice(0, 8) }),
    };
  }

  static rolesOf(names: string[]): ApplicationRole[] {
    return names.filter((n): n is ApplicationRole => (APPLICATION_ROLES as readonly string[]).includes(n));
  }
}
