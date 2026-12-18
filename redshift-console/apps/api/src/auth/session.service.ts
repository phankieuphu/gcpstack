import { Inject, Injectable } from '@nestjs/common';
import { PrismaClient, Session } from '@redshift-console/database';
import { hmacSha256, randomToken, sha256 } from '@redshift-console/domain';
import type { Request, Response } from 'express';
import { APP_CONFIG, AppConfig } from '../config';
import { PRISMA } from '../core/tokens';

export const SESSION_COOKIE = 'rc_session';
export const CSRF_COOKIE = 'csrf_token';

@Injectable()
export class SessionService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  csrfTokenFor(sessionId: string): string {
    return hmacSha256(this.config.SESSION_SECRET, `csrf:${sessionId}`);
  }

  async create(req: Request, res: Response, userId: string, organizationId: string): Promise<Session> {
    const token = randomToken(32);
    const now = Date.now();
    const session = await this.prisma.session.create({
      data: {
        userId,
        organizationId,
        tokenHash: sha256(token),
        expiresAt: new Date(now + this.config.SESSION_TTL_HOURS * 3600_000),
        idleExpiresAt: new Date(Math.min(now + this.config.SESSION_IDLE_MINUTES * 60_000, now + this.config.SESSION_TTL_HOURS * 3600_000)),
        ipAddress: req.ip,
        userAgent: req.header('user-agent')?.slice(0, 512),
      },
    });
    const cookieOpts = { secure: this.config.COOKIE_SECURE, sameSite: 'lax' as const, path: '/', maxAge: this.config.SESSION_TTL_HOURS * 3600_000 };
    res.cookie(SESSION_COOKIE, token, { ...cookieOpts, httpOnly: true });
    // Double-submit token readable by the SPA; validated against an HMAC of the session id.
    res.cookie(CSRF_COOKIE, this.csrfTokenFor(session.id), { ...cookieOpts, httpOnly: false });
    return session;
  }

  /** Resolves an active session and extends its idle window. */
  async resolve(token: string | undefined): Promise<Session | undefined> {
    if (!token || token.length > 200) return undefined;
    const session = await this.prisma.session.findUnique({ where: { tokenHash: sha256(token) } });
    const now = new Date();
    if (!session || session.revokedAt || session.expiresAt <= now || session.idleExpiresAt <= now) return undefined;
    // Throttle idle-window writes to once a minute.
    if (now.getTime() - session.lastSeenAt.getTime() > 60_000) {
      const idle = new Date(Math.min(now.getTime() + this.config.SESSION_IDLE_MINUTES * 60_000, session.expiresAt.getTime()));
      await this.prisma.session.update({ where: { id: session.id }, data: { lastSeenAt: now, idleExpiresAt: idle } });
    }
    return session;
  }

  async revoke(sessionId: string, res: Response): Promise<void> {
    await this.prisma.session.updateMany({ where: { id: sessionId, revokedAt: null }, data: { revokedAt: new Date() } });
    this.clearCookies(res);
  }

  clearCookies(res: Response): void {
    const opts = { secure: this.config.COOKIE_SECURE, sameSite: 'lax' as const, path: '/' };
    res.clearCookie(SESSION_COOKIE, { ...opts, httpOnly: true });
    res.clearCookie(CSRF_COOKIE, opts);
  }
}
