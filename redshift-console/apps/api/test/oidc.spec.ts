import { FieldCipher } from '@redshift-console/domain';
import { createHash, randomBytes } from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { OidcService } from '../src/auth/oidc.service';

const ISSUER = 'https://idp.example.test';
const config = loadConfig({
  DATABASE_URL: 'postgresql://x/y',
  SESSION_SECRET: 'x'.repeat(32),
  ENCRYPTION_KEYS: `k1:${randomBytes(32).toString('base64')}`,
  AUTH_MODE: 'oidc',
  OIDC_ISSUER: ISSUER,
  OIDC_CLIENT_ID: 'console',
  OIDC_CLIENT_SECRET: 'client-secret',
  OIDC_REDIRECT_URI: 'https://console.example.test/api/v1/auth/callback',
} as NodeJS.ProcessEnv);

let keys: Awaited<ReturnType<typeof generateKeyPair>>;
let jwks: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  keys = await generateKeyPair('RS256');
  jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(keys.publicKey)), kid: 'k1', alg: 'RS256' }] });
});

function service(idToken: (nonce: string) => Promise<string>, capture?: (body: URLSearchParams, headers: Record<string, string>) => void) {
  const svc = new OidcService(config, new FieldCipher(config.encryptionKeys));
  svc.configureForTest({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks` }, jwks);
  let nonce = '';
  svc.fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = init.body as URLSearchParams;
    capture?.(body, init.headers as Record<string, string>);
    return new Response(JSON.stringify({ id_token: await idToken(nonce), access_token: 'opaque' }), { status: 200 });
  }) as unknown as typeof fetch;
  return { svc, setNonce: (n: string) => (nonce = n) };
}

const sign = (claims: Record<string, unknown>, opts: { audience?: string; issuer?: string; key?: CryptoKey | Uint8Array } = {}) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(opts.issuer ?? ISSUER)
    .setAudience(opts.audience ?? 'console')
    .setSubject('user-123')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign((opts.key ?? keys.privateKey) as CryptoKey);

async function begin(svc: OidcService) {
  const { redirectUrl, stateCookie } = await svc.beginLogin('/redshift');
  const url = new URL(redirectUrl);
  return { url, stateCookie, state: url.searchParams.get('state')!, nonce: url.searchParams.get('nonce')! };
}

describe('OIDC authorization code flow with PKCE', () => {
  it('redirects with S256 PKCE, state and nonce and exchanges the code on the backend', async () => {
    let tokenRequest: URLSearchParams | undefined;
    let auth = '';
    const { svc, setNonce } = service((nonce) => sign({ nonce, email: 'ada@example.test', name: 'Ada' }), (b, h) => {
      tokenRequest = b;
      auth = h.authorization;
    });
    const { url, stateCookie, state, nonce } = await begin(svc);
    expect(url.origin + url.pathname).toBe(`${ISSUER}/authorize`);
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(stateCookie).not.toContain(state); // encrypted cookie
    setNonce(nonce);
    const { identity, returnTo } = await svc.completeLogin({ code: 'abc', state }, stateCookie);
    expect(identity).toEqual({ issuer: ISSUER, subject: 'user-123', email: 'ada@example.test', name: 'Ada' });
    expect(returnTo).toBe('/redshift');
    const verifier = tokenRequest!.get('code_verifier')!;
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(url.searchParams.get('code_challenge'));
    expect(auth).toMatch(/^Basic /);
  });

  it('rejects state mismatches, nonce mismatches, wrong audience/issuer and forged signatures', async () => {
    const other = await generateKeyPair('RS256');
    const cases: Array<[string, (nonce: string) => Promise<string>, boolean]> = [
      ['state', (n) => sign({ nonce: n }), true],
      ['nonce', () => sign({ nonce: 'different' }), false],
      ['audience', (n) => sign({ nonce: n }, { audience: 'someone-else' }), false],
      ['issuer', (n) => sign({ nonce: n }, { issuer: 'https://evil.example' }), false],
      ['signature', (n) => sign({ nonce: n }, { key: other.privateKey }), false],
    ];
    for (const [name, token, tamperState] of cases) {
      const { svc, setNonce } = service(token);
      const { stateCookie, state, nonce } = await begin(svc);
      setNonce(nonce);
      await expect(svc.completeLogin({ code: 'abc', state: tamperState ? 'forged' : state }, stateCookie), name).rejects.toMatchObject({ status: 401, code: 'AUTHENTICATION_FAILED' });
    }
  });

  it('rejects missing or tampered state cookies and IdP errors', async () => {
    const { svc } = service((n) => sign({ nonce: n }));
    const { state } = await begin(svc);
    await expect(svc.completeLogin({ code: 'abc', state }, undefined)).rejects.toMatchObject({ status: 401 });
    await expect(svc.completeLogin({ code: 'abc', state }, 'v1.k1.x.y.z')).rejects.toMatchObject({ status: 401 });
    await expect(svc.completeLogin({ error: 'access_denied' }, 'x')).rejects.toMatchObject({ status: 401 });
  });
});
