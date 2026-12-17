import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalJson, FieldCipher, hmacSha256, redact, REDACTED, safeEqual, sha256 } from '../src';

const key = () => randomBytes(32).toString('base64');

describe('FieldCipher', () => {
  it('round-trips plaintext bound to associated data', () => {
    const c = new FieldCipher([{ id: 'k1', key: key() }]);
    const ct = c.encrypt('SELECT * FROM orders', 'query-1');
    expect(ct).toMatch(/^v1\.k1\./);
    expect(ct).not.toContain('SELECT');
    expect(c.decrypt(ct, 'query-1')).toBe('SELECT * FROM orders');
  });

  it('rejects ciphertext moved to another record (associated data mismatch)', () => {
    const c = new FieldCipher([{ id: 'k1', key: key() }]);
    expect(() => c.decrypt(c.encrypt('secret', 'a'), 'b')).toThrow();
  });

  it('rejects tampered ciphertext', () => {
    const c = new FieldCipher([{ id: 'k1', key: key() }]);
    const parts = c.encrypt('payload', 'x').split('.');
    parts[4] = Buffer.from('tampered').toString('base64url');
    expect(() => c.decrypt(parts.join('.'), 'x')).toThrow();
  });

  it('supports key rotation: new key encrypts, old key still decrypts', () => {
    const oldKey = key();
    const before = new FieldCipher([{ id: 'old', key: oldKey }]).encrypt('v', 'ad');
    const rotated = new FieldCipher([{ id: 'new', key: key() }, { id: 'old', key: oldKey }]);
    expect(rotated.decrypt(before, 'ad')).toBe('v');
    expect(rotated.encrypt('v', 'ad')).toMatch(/^v1\.new\./);
  });

  it('validates key material', () => {
    expect(() => new FieldCipher([])).toThrow();
    expect(() => new FieldCipher([{ id: 'k1', key: Buffer.from('short').toString('base64') }])).toThrow(/32 bytes/);
    expect(() => new FieldCipher([{ id: 'bad id', key: key() }])).toThrow();
  });
});

describe('hashing helpers', () => {
  it('canonicalJson is key-order independent and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: undefined }] })).toBe(canonicalJson({ a: [2, { d: 1 }], b: 1 }));
    expect(sha256('x')).toHaveLength(64);
  });
  it('safeEqual and hmac', () => {
    expect(safeEqual(hmacSha256('s', 'v'), hmacSha256('s', 'v'))).toBe(true);
    expect(safeEqual('a', 'ab')).toBe(false);
  });
});

describe('redact', () => {
  it('redacts sensitive keys recursively', () => {
    const out = redact({ password: 'p', nested: { secretAccessKey: 'x', sql: 'SELECT 1', ok: 'visible' }, list: [{ authorization: 'Bearer abc' }] });
    expect(out).toEqual({ password: REDACTED, nested: { secretAccessKey: REDACTED, sql: REDACTED, ok: 'visible' }, list: [{ authorization: REDACTED }] });
  });

  it('redacts credentials embedded in strings', () => {
    const s = redact('https://b.s3.amazonaws.com/k?X-Amz-Signature=abcdef&X-Amz-Credential=AKIAABCDEFGHIJKLMNOP%2F Bearer eyJ.a.b password=hunter2');
    expect(s).not.toContain('abcdef');
    expect(s).not.toContain('AKIAABCDEFGHIJKLMNOP');
    expect(s).not.toContain('eyJ.a.b');
    expect(s).not.toContain('hunter2');
  });

  it('keeps ARNs of secrets (references) but not values', () => {
    const out = redact({ secretArn: 'arn:aws:secretsmanager:us-east-1:123456789012:secret:x', secret: 'value' }) as Record<string, string>;
    expect(out.secretArn).toContain('arn:aws:secretsmanager');
    expect(out.secret).toBe(REDACTED);
  });
});
