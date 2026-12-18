/**
 * AC-23 performance measurements against the production build (vite preview) and the mock-mode API.
 *  - Seeds ≥ 1,000 inventory records (plan §6.6 test conditions).
 *  - Cold page loads of the main page under several network profiles (target: ≤ 3 s).
 *  - Interaction timings for the main workflows.
 *  - API latency under 50 concurrent connections for the main list and detail endpoints
 *    (target: p95 ≤ 2 s excluding AWS time; the mock AWS provider adds ~0 ms, so the numbers are
 *    application processing time).
 * Results are written to test-results/perf/*.json and printed as tables.
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import autocannon from 'autocannon';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

test.describe.configure({ mode: 'serial' });

const API_PORT = Number(process.env.PERF_API_PORT ?? 3319);
const OUT = path.resolve(__dirname, '../../test-results/perf');
const SEED_NAMESPACES = Number(process.env.PERF_SEED ?? 1000);
const accountNumber = `3${String(Date.now()).slice(-11)}`;

const PROFILES = [
  { name: 'localhost (no throttling)', latency: 0, down: 0, up: 0, cpu: 1 },
  { name: 'broadband (20 Mbps, 40 ms RTT)', latency: 40, down: (20 * 1024 * 1024) / 8, up: (5 * 1024 * 1024) / 8, cpu: 1 },
  { name: 'fast 4G (9 Mbps, 85 ms RTT, 2x CPU)', latency: 85, down: (9 * 1024 * 1024) / 8, up: (1.5 * 1024 * 1024) / 8, cpu: 2 },
  { name: 'slow 4G (1.6 Mbps, 150 ms RTT, 4x CPU)', latency: 150, down: (1.6 * 1024 * 1024) / 8, up: (750 * 1024) / 8, cpu: 4 },
] as const;

let context: BrowserContext;
let page: Page;
let accountId: string;
let csrf: string;
let cookieHeader: string;

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const round = (x: number) => Math.round(x);

function save(name: string, data: unknown) {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(path.join(OUT, name), JSON.stringify(data, null, 2));
}

async function throttle(p: Page, profile: (typeof PROFILES)[number]) {
  const cdp = await p.context().newCDPSession(p);
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: profile.latency,
    downloadThroughput: profile.down || -1,
    uploadThroughput: profile.up || -1,
  });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: profile.cpu });
  return cdp;
}

test.beforeAll(async ({ browser }) => {
  context = await browser.newContext();
  page = await context.newPage();
  await page.goto('/api/v1/auth/login?returnTo=/dashboard');
  await page.waitForURL(/\/dashboard$/);
  const cookies = await context.cookies();
  csrf = decodeURIComponent(cookies.find((c) => c.name === 'csrf_token')!.value);
  cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
  const headers = { 'X-CSRF-Token': csrf };
  const res = await page.request.post('/api/v1/accounts', {
    headers,
    data: { accountNumber, alias: 'perf', roleArn: `arn:aws:iam::${accountNumber}:role/ConsoleRole`, queryRoleArn: `arn:aws:iam::${accountNumber}:role/ConsoleQueryRole`, regions: ['us-east-1'], defaultRegion: 'us-east-1' },
  });
  expect(res.status()).toBe(201);
  accountId = (await res.json()).data.id;
  await page.request.post(`/api/v1/accounts/${accountId}/validate`, { headers });
  await page.request.patch('/api/v1/preferences', { headers, data: { defaultAccountId: accountId, defaultRegion: 'us-east-1' } });

  // ≥ 1,000 inventory records: namespaces in AWS (mock) plus their audit records in PostgreSQL.
  const scope = `/api/v1/accounts/${accountId}/regions/us-east-1`;
  const names = Array.from({ length: SEED_NAMESPACES }, (_, i) => `perf-ns-${String(i).padStart(4, '0')}`);
  for (let i = 0; i < names.length; i += 25) {
    await Promise.all(
      names.slice(i, i + 25).map(async (name) => {
        const r = await page.request.post(`${scope}/namespaces`, { headers, data: { name, databaseName: 'dev', adminUsername: 'perf_admin', credentialMode: 'AWS_MANAGED' } });
        expect(r.status(), await r.text()).toBe(201);
      }),
    );
  }
  const listed = await page.request.get(`${scope}/namespaces?limit=25`);
  expect((await listed.json()).data).toHaveLength(25);
});

test.afterAll(async () => {
  await context.close();
});

test('page load: cold load of the main page (/dashboard) per network profile', async ({ browser }) => {
  const storage = await context.storageState();
  const results: Array<Record<string, unknown>> = [];
  for (const profile of PROFILES) {
    const runs: Array<{ ready: number; fcp: number; lcp: number; dcl: number; load: number; transferKb: number }> = [];
    for (let i = 0; i < 5; i++) {
      const ctx = await browser.newContext({ storageState: storage });
      const p = await ctx.newPage();
      await throttle(p, profile);
      await p.addInitScript(() => {
        const w = window as unknown as { __lcp: number };
        w.__lcp = 0;
        new PerformanceObserver((list) => {
          for (const e of list.getEntries()) w.__lcp = e.startTime;
        }).observe({ type: 'largest-contentful-paint', buffered: true });
      });
      const t0 = Date.now();
      await p.goto('/dashboard');
      // "Ready" = shell rendered and the account-scoped data on the page has arrived.
      await expect(p.getByRole('heading', { name: 'Resource Overview' })).toBeVisible({ timeout: 60_000 });
      await expect(p.getByText('Total base capacity')).toBeVisible({ timeout: 60_000 });
      await expect(p.getByRole('link', { name: String(SEED_NAMESPACES + 1) })).toBeVisible({ timeout: 60_000 });
      const ready = Date.now() - t0;
      const m = await p.evaluate(() => {
        const nav = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming;
        const fcp = performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? 0;
        const bytes = performance.getEntriesByType('resource').reduce((a, r) => a + ((r as PerformanceResourceTiming).transferSize || 0), nav.transferSize || 0);
        return { fcp, lcp: (window as unknown as { __lcp: number }).__lcp, dcl: nav.domContentLoadedEventEnd, load: nav.loadEventEnd, bytes };
      });
      runs.push({ ready, fcp: m.fcp, lcp: m.lcp, dcl: m.dcl, load: m.load, transferKb: m.bytes / 1024 });
      await ctx.close();
    }
    results.push({
      profile: profile.name,
      readyMedianMs: round(median(runs.map((r) => r.ready))),
      readyMaxMs: round(Math.max(...runs.map((r) => r.ready))),
      fcpMedianMs: round(median(runs.map((r) => r.fcp))),
      lcpMedianMs: round(median(runs.map((r) => r.lcp))),
      domContentLoadedMedianMs: round(median(runs.map((r) => r.dcl))),
      transferKb: round(median(runs.map((r) => r.transferKb))),
      targetMs: 3000,
      meetsTarget: median(runs.map((r) => r.ready)) <= 3000,
    });
  }
  save('page-load.json', results);
  console.table(results);
});

test('interaction timings (broadband profile)', async ({ browser }) => {
  const storage = await context.storageState();
  const ctx = await browser.newContext({ storageState: storage });
  const p = await ctx.newPage();
  await throttle(p, PROFILES[1]);
  await p.goto('/dashboard');
  await expect(p.getByRole('heading', { name: 'Resource Overview' })).toBeVisible();
  const nav = p.getByRole('navigation', { name: /side navigation/i });
  const timed = async (name: string, action: () => Promise<void>) => {
    const t0 = Date.now();
    await action();
    return { interaction: name, ms: Date.now() - t0 };
  };
  const results = [
    await timed(`Dashboard → Namespaces list (${SEED_NAMESPACES + 1} namespaces, first page rendered)`, async () => {
      await nav.getByRole('link', { name: 'Namespaces', exact: true }).click();
      await expect(p.getByRole('link', { name: 'analytics', exact: true })).toBeVisible();
    }),
    await timed('Namespaces: search filter across full inventory', async () => {
      await p.getByRole('searchbox', { name: /Filter/i }).first().fill('perf-ns-0999');
      await expect(p.getByRole('link', { name: 'perf-ns-0999' })).toBeVisible();
    }),
    await timed('Namespace list → namespace detail', async () => {
      await p.getByRole('link', { name: 'perf-ns-0999' }).click();
      await expect(p.getByRole('heading', { level: 1 })).toContainText('perf-ns-0999');
    }),
    await timed('Open query editor (lazy Monaco chunk) until editable', async () => {
      await nav.getByRole('link', { name: 'Query editor' }).click();
      await expect(p.locator('.monaco-editor')).toBeVisible({ timeout: 30_000 });
    }),
    await timed('Run SELECT 1 until the result row renders', async () => {
      await p.getByRole('button', { name: /^Workgroup/ }).first().click();
      await p.getByRole('option', { name: /analytics-workgroup/ }).click();
      await p.getByRole('button', { name: 'Run' }).click();
      await expect(p.getByRole('table', { name: /results/i }).first().getByRole('cell', { name: '1', exact: true })).toBeVisible({ timeout: 30_000 });
    }),
    await timed('Workgroups list → workgroup detail with endpoint', async () => {
      await nav.getByRole('link', { name: 'Workgroups' }).click();
      await p.getByRole('link', { name: 'analytics-workgroup' }).click();
      await expect(p.getByText(/jdbc:redshift:\/\//)).toBeVisible();
    }),
  ];
  save('interactions.json', results);
  console.table(results);
  await ctx.close();
});

test('API latency under load: 50 concurrent connections per endpoint', async () => {
  const scope = `/api/v1/accounts/${accountId}/regions/us-east-1`;
  const endpoints: Array<[string, string]> = [
    ['GET /accounts', '/api/v1/accounts'],
    ['GET /namespaces (list, 1,001 items, sorted page)', `${scope}/namespaces?limit=25&sort=name&order=asc`],
    ['GET /namespaces (search)', `${scope}/namespaces?limit=25&search=perf-ns-09`],
    ['GET /namespaces/{name} (detail)', `${scope}/namespaces/perf-ns-0500`],
    ['GET /workgroups (list)', `${scope}/workgroups?limit=25`],
    ['GET /workgroups/{name} (detail)', `${scope}/workgroups/analytics-workgroup`],
    ['GET /dashboard', `${scope}/dashboard`],
    ['GET /operations (list)', `${scope}/operations?limit=25`],
    ['GET /audit-logs (list, > 1,000 records)', `${scope}/audit-logs?limit=50`],
    ['GET /query-history (list)', `${scope}/query-history?limit=25`],
  ];
  const results: Array<Record<string, unknown>> = [];
  for (const [name, urlPath] of endpoints) {
    const samples: number[] = [];
    const instance = autocannon({
      url: `http://localhost:${API_PORT}${urlPath}`,
      connections: 50,
      duration: Number(process.env.PERF_DURATION ?? 10),
      headers: { cookie: cookieHeader, accept: 'application/json' },
    }) as unknown as Promise<autocannon.Result> & {
      // Without a callback autocannon returns an EventEmitter that is also awaitable.
      on(event: 'response', fn: (client: unknown, status: number, bytes: number, responseTime: number) => void): void;
    };
    instance.on('response', (_client: unknown, _status: number, _bytes: number, responseTime: number) => samples.push(responseTime));
    const r = await instance;
    samples.sort((a, b) => a - b);
    const pct = (q: number) => Math.round(samples[Math.min(samples.length - 1, Math.ceil(q * samples.length) - 1)] * 10) / 10;
    results.push({
      endpoint: name,
      requests: samples.length,
      rps: round(r.requests.average),
      p50Ms: pct(0.5),
      p95Ms: pct(0.95),
      p99Ms: pct(0.99),
      maxMs: Math.round(samples[samples.length - 1]),
      non2xx: r.non2xx,
      errors: r.errors + r.timeouts,
      targetP95Ms: 2000,
    });
  }
  save('api-latency.json', results);
  console.table(results);
  for (const r of results) {
    expect(r.p95Ms as number, `${r.endpoint} p95`).toBeLessThanOrEqual(2000);
    expect(r.non2xx, `${r.endpoint} non-2xx`).toBe(0);
    expect(r.errors, `${r.endpoint} errors`).toBe(0);
  }
});
