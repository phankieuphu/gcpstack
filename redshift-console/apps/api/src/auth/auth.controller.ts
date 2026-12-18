import { Controller, Get, HttpCode, Inject, Post, Query, Req, Res } from '@nestjs/common';
import type { ApplicationRole, AuthMeResponse } from '@redshift-console/api-contract';
import type { Request, Response } from 'express';
import { APP_CONFIG, AppConfig } from '../config';
import { badRequest } from '../common/errors';
import type { Principal } from '../common/types';
import { AuditService } from '../core/audit.service';
import { AuthzService } from './authz.service';
import { CurrentPrincipal, Public } from './decorators';
import { OIDC_STATE_COOKIE, OidcService } from './oidc.service';
import { SessionService } from './session.service';

export const MOCK_ISSUER = 'urn:redshift-console:mock-idp';
export const MOCK_PERSONAS: Record<string, { role: ApplicationRole; email: string; name: string }> = {
  admin: { role: 'Administrator', email: 'admin@example.test', name: 'Ada Administrator' },
  operator: { role: 'Infrastructure Operator', email: 'operator@example.test', name: 'Oscar Operator' },
  engineer: { role: 'Data Engineer', email: 'engineer@example.test', name: 'Erin Engineer' },
  analyst: { role: 'Analyst', email: 'analyst@example.test', name: 'Ana Analyst' },
  viewer: { role: 'Viewer', email: 'viewer@example.test', name: 'Victor Viewer' },
  auditor: { role: 'Auditor', email: 'auditor@example.test', name: 'Audrey Auditor' },
};

@Controller('auth')
export class AuthController {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly sessions: SessionService,
    private readonly oidc: OidcService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
  ) {}

  private redirectTarget(returnTo: string): string {
    return new URL(OidcService.safeReturnTo(returnTo), this.config.APP_BASE_URL).toString();
  }

  @Public()
  @Get('login')
  async login(@Req() req: Request, @Res() res: Response, @Query('returnTo') returnTo?: string, @Query('persona') persona?: string): Promise<void> {
    if (this.config.AUTH_MODE === 'mock') {
      // Development-only identity provider (rejected in production by configuration validation).
      const key = persona ?? 'admin';
      const p = MOCK_PERSONAS[key];
      if (!p) throw badRequest(`Unknown persona "${key}". Use one of ${Object.keys(MOCK_PERSONAS).join(', ')}.`);
      const { userId, organizationId } = await this.authz.provisionIdentity({ issuer: MOCK_ISSUER, subject: key, email: p.email, name: p.name }, { role: p.role });
      const session = await this.sessions.create(req, res, userId, organizationId);
      req.principal = await this.authz.loadPrincipal(session, this.sessions.csrfTokenFor(session.id));
      await this.audit.record(req, { action: 'LOGIN', resourceRef: `user:${userId}`, outcome: 'SUCCESS', details: { mode: 'mock', persona: key } });
      res.redirect(302, this.redirectTarget(returnTo ?? '/'));
      return;
    }
    const { redirectUrl, stateCookie } = await this.oidc.beginLogin(returnTo);
    res.cookie(OIDC_STATE_COOKIE, stateCookie, { httpOnly: true, secure: this.config.COOKIE_SECURE, sameSite: 'lax', path: '/api/v1/auth', maxAge: 10 * 60_000 });
    res.redirect(302, redirectUrl);
  }

  @Public()
  @Get('callback')
  async callback(@Req() req: Request, @Res() res: Response, @Query() query: Record<string, string>): Promise<void> {
    const stateCookie = req.cookies?.[OIDC_STATE_COOKIE] as string | undefined;
    res.clearCookie(OIDC_STATE_COOKIE, { path: '/api/v1/auth' });
    const { identity, returnTo } = await this.oidc.completeLogin({ code: query.code, state: query.state, error: query.error }, stateCookie);
    const { userId, organizationId } = await this.authz.provisionIdentity(identity);
    const session = await this.sessions.create(req, res, userId, organizationId);
    req.principal = await this.authz.loadPrincipal(session, this.sessions.csrfTokenFor(session.id));
    await this.audit.record(req, { action: 'LOGIN', resourceRef: `user:${userId}`, outcome: 'SUCCESS', details: { mode: 'oidc' } });
    res.redirect(302, this.redirectTarget(returnTo));
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response, @CurrentPrincipal() principal: Principal): Promise<void> {
    await this.audit.record(req, { action: 'LOGOUT', resourceRef: `user:${principal.userId}`, outcome: 'SUCCESS' });
    await this.sessions.revoke(principal.sessionId, res);
  }

  @Get('me')
  async me(@CurrentPrincipal() principal: Principal): Promise<AuthMeResponse> {
    const grants = await this.authz.accountGrants(principal);
    return {
      user: {
        id: principal.userId,
        email: principal.email,
        displayName: principal.displayName,
        issuer: principal.issuer,
        subject: principal.subject,
        status: 'ACTIVE',
        organizationId: principal.organizationId,
        organizationName: principal.organizationName,
      },
      roles: AuthzService.rolesOf([...new Set([...principal.orgRoles, ...grants.flatMap((g) => g.roleNames)])]),
      permissions: [...principal.orgPermissions].sort(),
      accountPermissions: Object.fromEntries(grants.map((g) => [g.account.id, [...g.permissions].sort()])),
      csrfToken: principal.csrfToken,
    };
  }
}
