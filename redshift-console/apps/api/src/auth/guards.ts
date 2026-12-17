import { CanActivate, ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ErrorCodes } from '@redshift-console/api-contract';
import { safeEqual } from '@redshift-console/domain';
import type { Request } from 'express';
import { APP_CONFIG, AppConfig } from '../config';
import { AppError, forbidden, unauthorized } from '../common/errors';
import { AuditService } from '../core/audit.service';
import { AuthzService } from './authz.service';
import { ORG_PERMISSIONS_KEY, PERMISSIONS_KEY, PUBLIC_KEY } from './decorators';
import { SESSION_COOKIE, SessionService } from './session.service';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Single guard enforcing, in order: session authentication, CSRF for state-changing requests,
 * rate limiting, account/region scope resolution and permission checks. Denials are audited.
 */
@Injectable()
export class AccessGuard implements CanActivate {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets)) return true;

    const session = await this.sessions.resolve(req.cookies?.[SESSION_COOKIE]);
    if (!session) throw unauthorized();
    const principal = await this.authz.loadPrincipal(session, this.sessions.csrfTokenFor(session.id));
    if (!principal) throw unauthorized('Your session is no longer valid.');
    req.principal = principal;

    if (MUTATING.has(req.method)) {
      const header = req.header('x-csrf-token');
      if (!header || !safeEqual(header, principal.csrfToken)) throw new AppError(403, ErrorCodes.CSRF_TOKEN_INVALID, 'The CSRF token is missing or invalid.');
    }
    this.rateLimit(principal.userId);

    const required = this.reflector.getAllAndOverride<string[]>(PERMISSIONS_KEY, targets) ?? [];
    const orgRequired = this.reflector.getAllAndOverride<string[]>(ORG_PERMISSIONS_KEY, targets) ?? [];

    const missingOrg = orgRequired.filter((p) => !principal.orgPermissions.has(p));
    if (missingOrg.length) {
      await this.deny(req, missingOrg);
      throw forbidden(`This action requires the ${missingOrg.join(', ')} permission.`);
    }

    const { accountId, region } = req.params as Record<string, string | undefined>;
    if (accountId) {
      req.scope = await this.authz.resolveScope(principal, accountId, region, req.requestId);
      const missing = required.filter((p) => !req.scope!.permissions.has(p));
      if (missing.length) {
        await this.deny(req, missing);
        throw forbidden(`This action requires the ${missing.join(', ')} permission.`);
      }
    } else if (required.length) {
      const missing = required.filter((p) => !principal.orgPermissions.has(p));
      if (missing.length) {
        await this.deny(req, missing);
        throw forbidden(`This action requires the ${missing.join(', ')} permission.`);
      }
    }
    return true;
  }

  private async deny(req: Request, missing: string[]): Promise<void> {
    await this.audit.record(req, {
      action: 'AUTHORIZATION_DENIED',
      resourceRef: `route:${req.method} ${req.route?.path ?? req.path}`,
      outcome: 'DENIED',
      accountId: req.scope?.account.id,
      details: { missingPermissions: missing },
    });
  }

  private rateLimit(key: string): void {
    const now = Date.now();
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      this.buckets.set(key, { count: 1, resetAt: now + 60_000 });
      if (this.buckets.size > 10_000) for (const [k, b] of this.buckets) if (b.resetAt <= now) this.buckets.delete(k);
      return;
    }
    bucket.count++;
    if (bucket.count > this.config.RATE_LIMIT_PER_MINUTE) {
      throw new AppError(429, ErrorCodes.RATE_LIMITED, 'Too many requests. Retry shortly.', { retryable: true, headers: { 'Retry-After': String(Math.ceil((bucket.resetAt - now) / 1000)) } });
    }
  }
}
