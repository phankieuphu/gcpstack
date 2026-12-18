import { describe, expect, it } from 'vitest';
import { ApiError, HttpRequest, HttpResponse, idempotencyKey, MutationBlockedError, MutationGate, SandboxClient, UncertainOutcomeError } from '../client';
import { Clock } from '../polling';

const fakeClock = (): Clock & { slept: number[] } => {
  let t = 0;
  const slept: number[] = [];
  return { slept, now: () => t, sleep: async (ms) => void (slept.push(ms), (t += ms)) };
};
const json = (status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse => ({ status, headers, text: JSON.stringify(body) });
const ME = { data: { user: { id: 'u1', email: 'a@x' }, roles: [], permissions: [], accountPermissions: {}, csrfToken: 'csrf-1' }, meta: {} };

function setup(responder: (req: HttpRequest, n: number) => HttpResponse | Promise<HttpResponse>) {
  const requests: HttpRequest[] = [];
  const gate = new MutationGate();
  const clock = fakeClock();
  const client = new SandboxClient({
    name: 'admin',
    baseUrl: 'https://api.test',
    sessionCookie: 'session-secret-value',
    runId: 'run123',
    gate,
    clock,
    transport: async (req) => {
      requests.push(req);
      return responder(req, requests.length);
    },
  });
  return { client, gate, requests, clock };
}

describe('SandboxClient', () => {
  it('refuses mutations until the preflight unlocks the gate (validation-only POSTs excepted)', async () => {
    const { client, gate, requests } = setup((req) => (req.url.endsWith('/auth/me') ? json(200, ME) : json(200, { data: { valid: true } })));
    await client.init();
    await expect(client.post('/api/v1/accounts/a/regions/r/provisioning', {})).rejects.toBeInstanceOf(MutationBlockedError);
    await expect(client.del('/api/v1/accounts/a/regions/r/s3/objects', {})).rejects.toBeInstanceOf(MutationBlockedError);
    await expect(client.uploadPresigned('https://s3.test', {}, 'x', 'text/csv')).rejects.toBeInstanceOf(MutationBlockedError);
    await client.post('/api/v1/accounts/a/regions/r/network/validate', {});
    await client.post('/api/v1/accounts/a/regions/r/provisioning/validate', {});
    expect(requests.map((r) => r.method)).toEqual(['GET', 'POST', 'POST']);
    gate.unlock('test');
    await client.post('/api/v1/accounts/a/regions/r/provisioning', {});
    expect(requests).toHaveLength(4);
  });

  it('sends the session cookie, CSRF token, request id and idempotency key', async () => {
    const { client, gate, requests } = setup((req) => (req.url.endsWith('/auth/me') ? json(200, ME) : json(202, { data: { operationId: 'op' } })));
    gate.unlock('test');
    await client.init();
    await client.post('/x', { a: 1 }, { idempotencyKey: idempotencyKey('run123', 'provision') });
    const h = requests[1].headers;
    expect(h.Cookie).toBe('rc_session=session-secret-value');
    expect(h['X-CSRF-Token']).toBe('csrf-1');
    expect(h['X-Request-ID']).toMatch(/^sbx-run123-admin-\d+$/);
    expect(h['Idempotency-Key']).toMatch(/^sbx-run123-[0-9a-f]{32}$/);
    expect(idempotencyKey('run123', 'provision')).toBe(h['Idempotency-Key']);
    expect(idempotencyKey('run123', 'import')).not.toBe(h['Idempotency-Key']);
  });

  it('retries throttled reads honouring Retry-After, within a bounded number of attempts', async () => {
    const { client, clock } = setup((_req, n) => (n < 3 ? json(429, { error: { code: 'RATE_LIMITED', retryable: true } }, { 'retry-after': '4' }) : json(200, { data: 'ok' })));
    expect((await client.get('/y')).data).toBe('ok');
    expect(clock.slept).toEqual([4000, 4000]);
    const always = setup(() => json(503, { error: { code: 'SERVICE_UNAVAILABLE' } }));
    await expect(always.client.get('/y')).rejects.toMatchObject({ status: 503 });
    expect(always.requests).toHaveLength(5);
  });

  it('never repeats a non-idempotent mutation after a lost response', async () => {
    const { client, gate, requests } = setup((req) => {
      if (req.url.endsWith('/auth/me')) return json(200, ME);
      throw new TypeError('socket hang up');
    });
    gate.unlock('test');
    await client.init();
    await expect(client.post('/restorations', {})).rejects.toBeInstanceOf(UncertainOutcomeError);
    expect(requests).toHaveLength(2);
    await expect(client.post('/imports', {}, { idempotencyKey: 'sbx-run123-k' })).rejects.toBeInstanceOf(TypeError);
    expect(requests.length).toBe(2 + 5); // idempotent: retried with the same key
    expect(new Set(requests.slice(2).map((r) => r.headers['Idempotency-Key']))).toEqual(new Set(['sbx-run123-k']));
  });

  it('does not retry client errors and exposes only sanitized error fields', async () => {
    const { client, requests } = setup(() => json(403, { error: { code: 'PERMISSION_DENIED', message: 'secret detail', retryable: false } }, { 'x-request-id': 'srv-1' }));
    const err = (await client.get('/z').catch((e) => e)) as ApiError;
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 403, code: 'PERMISSION_DENIED', requestId: 'srv-1' });
    expect(err.message).not.toContain('secret detail');
    expect(requests).toHaveLength(1);
  });

  it('logs requests without query strings or cookies', async () => {
    const { client } = setup(() => json(200, { data: [] }));
    await client.get('/api/v1/namespaces/x?confirmationId=abc');
    expect(client.log).toEqual([expect.objectContaining({ method: 'GET', path: '/api/v1/namespaces/x', status: 200 })]);
    expect(JSON.stringify(client.log)).not.toContain('session-secret-value');
  });

  it('uploads to presigned URLs without console cookies', async () => {
    const { client, gate, requests } = setup(() => ({ status: 204, headers: {}, text: '' }));
    gate.unlock('test');
    await client.uploadPresigned('https://bucket.s3.test/', { key: 'k', Policy: 'p' }, 'a,b\n', 'text/csv');
    expect(requests[0].headers).toEqual({});
    expect(requests[0].body).toBeInstanceOf(FormData);
    expect([...(requests[0].body as FormData).keys()]).toEqual(['key', 'Policy', 'file']);
  });
});
