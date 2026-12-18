import { Inject, Injectable } from '@nestjs/common';
import { ErrorCodes } from '@redshift-console/api-contract';
import { FieldCipher, randomToken, safeEqual } from '@redshift-console/domain';
import { createHash } from 'node:crypto';
import { createRemoteJWKSet, JWTPayload, JWTVerifyGetKey, jwtVerify } from 'jose';
import { APP_CONFIG, AppConfig } from '../config';
import { AppError } from '../common/errors';
import { CIPHER } from '../core/tokens';

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  end_session_endpoint?: string;
}

export interface OidcIdentity {
  issuer: string;
  subject: string;
  email?: string;
  name?: string;
}

interface LoginState {
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
  exp: number;
}

export const OIDC_STATE_COOKIE = 'rc_oidc';

/**
 * OpenID Connect authorization-code flow with PKCE (S256). The code is exchanged on the backend;
 * issuer, audience, signature, expiry, state and nonce are validated. Login state is kept in an
 * encrypted, short-lived, HTTP-only cookie.
 */
@Injectable()
export class OidcService {
  private discovery?: Promise<Discovery>;
  private jwks?: JWTVerifyGetKey;
  /** Overridable for tests. */
  fetchImpl: typeof fetch = (...args) => fetch(...args);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CIPHER) private readonly cipher: FieldCipher,
  ) {}

  private async getDiscovery(): Promise<Discovery> {
    if (!this.discovery) {
      const url = `${this.config.OIDC_ISSUER!.replace(/\/$/, '')}/.well-known/openid-configuration`;
      this.discovery = this.fetchImpl(url, { signal: AbortSignal.timeout(5000) }).then(async (r) => {
        if (!r.ok) throw new Error(`OIDC discovery failed with HTTP ${r.status}`);
        const d = (await r.json()) as Discovery;
        if (d.issuer !== this.config.OIDC_ISSUER && d.issuer !== this.config.OIDC_ISSUER!.replace(/\/$/, '')) throw new Error('OIDC issuer mismatch in discovery document');
        return d;
      });
      this.discovery.catch(() => (this.discovery = undefined));
    }
    return this.discovery;
  }

  static safeReturnTo(value: unknown): string {
    // Only same-origin relative paths are allowed (prevents open redirects).
    return typeof value === 'string' && /^\/(?!\/)[\w\-./?=&%#]*$/.test(value) ? value : '/';
  }

  async beginLogin(returnTo: unknown): Promise<{ redirectUrl: string; stateCookie: string }> {
    const d = await this.getDiscovery();
    const state: LoginState = { state: randomToken(24), nonce: randomToken(24), verifier: randomToken(48), returnTo: OidcService.safeReturnTo(returnTo), exp: Date.now() + 10 * 60_000 };
    const challenge = createHash('sha256').update(state.verifier).digest('base64url');
    const url = new URL(d.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.config.OIDC_CLIENT_ID!,
      redirect_uri: this.config.OIDC_REDIRECT_URI!,
      scope: this.config.OIDC_SCOPES,
      state: state.state,
      nonce: state.nonce,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }).toString();
    return { redirectUrl: url.toString(), stateCookie: this.cipher.encrypt(JSON.stringify(state), 'oidc-state') };
  }

  async completeLogin(params: { code?: string; state?: string; error?: string }, stateCookie: string | undefined): Promise<{ identity: OidcIdentity; returnTo: string }> {
    const fail = (message: string) => new AppError(401, ErrorCodes.AUTHENTICATION_FAILED, message);
    if (params.error) throw fail('The identity provider rejected the sign-in.');
    if (!params.code || !params.state || !stateCookie) throw fail('The sign-in response is incomplete.');
    let saved: LoginState;
    try {
      saved = JSON.parse(this.cipher.decrypt(stateCookie, 'oidc-state')) as LoginState;
    } catch {
      throw fail('The sign-in state is invalid.');
    }
    if (saved.exp < Date.now() || !safeEqual(saved.state, params.state)) throw fail('The sign-in state is invalid or expired.');

    const d = await this.getDiscovery();
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code: params.code,
      redirect_uri: this.config.OIDC_REDIRECT_URI!,
      client_id: this.config.OIDC_CLIENT_ID!,
      code_verifier: saved.verifier,
    });
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    if (this.config.OIDC_CLIENT_SECRET) {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(this.config.OIDC_CLIENT_ID!)}:${encodeURIComponent(this.config.OIDC_CLIENT_SECRET)}`).toString('base64')}`;
    }
    const res = await this.fetchImpl(d.token_endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw fail('The authorization code could not be exchanged.');
    const tokens = (await res.json()) as { id_token?: string };
    if (!tokens.id_token) throw fail('The identity provider did not return an ID token.');

    this.jwks ??= createRemoteJWKSet(new URL(d.jwks_uri));
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(tokens.id_token, this.jwks, { issuer: d.issuer, audience: this.config.OIDC_CLIENT_ID!, clockTolerance: 60 }));
    } catch {
      throw fail('The ID token could not be verified.');
    }
    if (typeof payload.nonce !== 'string' || !safeEqual(payload.nonce, saved.nonce)) throw fail('The ID token nonce does not match.');
    if (!payload.sub) throw fail('The ID token has no subject.');
    return {
      identity: {
        issuer: d.issuer,
        subject: payload.sub,
        email: typeof payload.email === 'string' && payload.email_verified !== false ? payload.email : undefined,
        name: typeof payload.name === 'string' ? payload.name : undefined,
      },
      returnTo: saved.returnTo,
    };
  }

  /** Test hook: preset discovery and key set. */
  configureForTest(discovery: Discovery, jwks: JWTVerifyGetKey): void {
    this.discovery = Promise.resolve(discovery);
    this.jwks = jwks;
  }
}
