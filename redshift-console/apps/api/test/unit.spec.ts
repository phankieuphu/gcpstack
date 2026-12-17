import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { csvCell, cellValue } from '../src/modules/queries.controller';
import { policyFromTemplate } from '../src/modules/infra.controller';
import { OidcService } from '../src/auth/oidc.service';

const base = { DATABASE_URL: 'postgresql://x/y', SESSION_SECRET: 'x'.repeat(32), ENCRYPTION_KEYS: `k1:${Buffer.alloc(32).toString('base64')}` };

describe('configuration', () => {
  it('rejects mock AWS / mock auth / insecure cookies in production', () => {
    expect(() => loadConfig({ ...base, NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toThrow(/AWS_PROVIDER_MODE=mock/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', AWS_PROVIDER_MODE: 'real' } as NodeJS.ProcessEnv)).toThrow(/AUTH_MODE=mock/);
    expect(() => loadConfig({ ...base, NODE_ENV: 'production', AWS_PROVIDER_MODE: 'real', AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://idp.example', OIDC_CLIENT_ID: 'c', OIDC_REDIRECT_URI: 'https://app/cb', COOKIE_SECURE: 'false' } as NodeJS.ProcessEnv)).toThrow(/COOKIE_SECURE/);
    expect(loadConfig({ ...base, NODE_ENV: 'production', AWS_PROVIDER_MODE: 'real', AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://idp.example', OIDC_CLIENT_ID: 'c', OIDC_REDIRECT_URI: 'https://app/cb' } as NodeJS.ProcessEnv).NODE_ENV).toBe('production');
  });
  it('requires a strong session secret and well-formed keys', () => {
    expect(() => loadConfig({ ...base, SESSION_SECRET: 'short' } as NodeJS.ProcessEnv)).toThrow(/SESSION_SECRET/);
    expect(() => loadConfig({ ...base, ENCRYPTION_KEYS: 'nokeyid' } as NodeJS.ProcessEnv)).toThrow(/keyId/);
    expect(loadConfig({ ...base, RPU_PRICE_OVERRIDES: 'us-east-1=0.40' } as NodeJS.ProcessEnv).rpuPriceOverrides).toEqual({ 'us-east-1': '0.40' });
  });
});

describe('query result formatting', () => {
  it('keeps large integers and decimals exact', () => {
    expect(cellValue({ longValue: 42 })).toBe(42);
    expect(cellValue({ longValue: 9007199254740993n })).toBe('9007199254740993');
    expect(cellValue({ stringValue: '12345678901234567890.12' })).toBe('12345678901234567890.12');
    expect(cellValue({ isNull: true })).toBeNull();
    expect(cellValue({ blobValue: new Uint8Array([1, 2]) })).toBe('AQI=');
  });
  it('escapes CSV and neutralizes spreadsheet formulas', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('=HYPERLINK("x")')).toBe(`"'=HYPERLINK(""x"")"`);
    expect(csvCell(-5)).toBe('-5');
    expect(csvCell(null)).toBe('');
  });
});

describe('approved IAM policy templates', () => {
  it('scopes S3 templates to explicit buckets (no wildcard resources)', () => {
    const doc = policyFromTemplate('S3_READ_ONLY', ['arn:aws:s3:::bkt-1']);
    expect(doc.Statement.flatMap((s) => (Array.isArray(s.Resource) ? s.Resource : [s.Resource]))).toEqual(['arn:aws:s3:::bkt-1', 'arn:aws:s3:::bkt-1/*']);
    expect(JSON.stringify(policyFromTemplate('S3_READ_WRITE', ['arn:aws:s3:::bkt-1/prefix/*']))).toContain('s3:PutObject');
    expect(() => policyFromTemplate('ADMIN')).toThrow();
  });
});

describe('OIDC redirect safety', () => {
  it('only allows same-origin relative return paths', () => {
    expect(OidcService.safeReturnTo('/redshift/workgroups?x=1')).toBe('/redshift/workgroups?x=1');
    expect(OidcService.safeReturnTo('//evil.example')).toBe('/');
    expect(OidcService.safeReturnTo('https://evil.example')).toBe('/');
    expect(OidcService.safeReturnTo(undefined)).toBe('/');
  });
});
