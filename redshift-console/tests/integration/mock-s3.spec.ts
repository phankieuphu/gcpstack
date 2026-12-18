/**
 * Mock-mode S3 presigned POST endpoint (local browser uploads). It must enforce the signed policy
 * like S3 does and must not exist when the real AWS provider is configured.
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API, Client, createHarness, Harness } from './harness';

let h: Harness;
let engineer: Client;
let scope: string;
let bucket: string;

beforeAll(async () => {
  h = await createHarness();
  const admin = await h.login('admin');
  engineer = await h.login('engineer');
  const acct = await h.registerAccount(admin);
  scope = acct.scope;
  bucket = `rc-mock-${acct.accountNumber}-us-east-1`;
});
afterAll(() => h.close());

async function initiate(key: string, body: string) {
  const res = await engineer.post(`${scope}/s3/uploads`, { bucket, key, contentType: 'text/csv', sizeBytes: Buffer.byteLength(body) }).expect(201);
  return res.body.data as { uploadId: string; fields: Record<string, string> };
}

function submit(fields: Record<string, string>, body: string, target = bucket) {
  // No session cookie or CSRF token: like S3, the signed policy authenticates the upload.
  let req = request(h.app.getHttpServer()).post(`${API}/mock-s3/${target}`);
  for (const [k, v] of Object.entries(fields)) req = req.field(k, v);
  return req.attach('file', Buffer.from(body), { filename: 'upload.csv', contentType: 'text/csv' });
}

describe('mock S3 presigned POST endpoint', () => {
  it('accepts a signed form upload that the completion check then verifies', async () => {
    const csv = 'id,customer\n1,a\n';
    const init = await initiate('mock-s3/ok.csv', csv);
    await submit(init.fields, csv).expect(204);
    expect(h.provider.getObject(bucket, 'mock-s3/ok.csv')).toBe(csv);
    const done = await engineer.post(`${scope}/s3/uploads/${init.uploadId}/complete`).expect(200);
    expect(done.body.data).toMatchObject({ status: 'COMPLETED', key: 'mock-s3/ok.csv', sizeBytes: Buffer.byteLength(csv) });
  });

  it('enforces the signed policy: signature, key, bucket, size and file presence', async () => {
    const csv = 'id\n1\n';
    const init = await initiate('mock-s3/policy.csv', csv);
    expect((await submit({ ...init.fields, 'X-Amz-Signature': '0'.repeat(64) }, csv).expect(403)).body.error.code).toBe('SignatureDoesNotMatch');
    expect((await submit({ ...init.fields, key: 'mock-s3/other.csv' }, csv).expect(403)).body.error.code).toBe('AccessDenied');
    await submit(init.fields, csv, 'some-other-bucket').expect(403);
    expect((await submit(init.fields, `${csv}extra-bytes-beyond-the-signed-size`).expect(400)).body.error.code).toBe('EntityTooLarge');
    let noFile = request(h.app.getHttpServer()).post(`${API}/mock-s3/${bucket}`);
    for (const [k, v] of Object.entries(init.fields)) noFile = noFile.field(k, v);
    await noFile.expect(400);
    expect(h.provider.getObject(bucket, 'mock-s3/policy.csv')).toBeUndefined();
    expect(h.provider.getObject(bucket, 'mock-s3/other.csv')).toBeUndefined();
  });
});

describe('real AWS mode', () => {
  it('does not register the mock S3 endpoint', async () => {
    const real = await createHarness({ AWS_PROVIDER_MODE: 'real' });
    try {
      await request(real.app.getHttpServer()).post(`${API}/mock-s3/${bucket}`).field('key', 'x').attach('file', Buffer.from('x'), 'x.csv').expect(404);
    } finally {
      await real.close();
    }
  });
});
