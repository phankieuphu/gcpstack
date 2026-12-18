import { defineConfig, devices } from '@playwright/test';

/**
 * Performance measurements (AC-23) against the production build: `vite preview` serves the built
 * bundle and proxies /api to the API running in mock mode. Run with `npm run test:perf`
 * (builds first). Results: test-results/perf/*.json.
 */
const apiPort = Number(process.env.PERF_API_PORT ?? 3319);
const webPort = Number(process.env.PERF_WEB_PORT ?? 4174);

export default defineConfig({
  testDir: '.',
  testMatch: '**/*.perf.ts',
  workers: 1,
  timeout: 600_000,
  reporter: [['list']],
  outputDir: '../../test-results/perf/artifacts',
  use: { baseURL: `http://localhost:${webPort}`, ...devices['Desktop Chrome'] },
  webServer: [
    {
      command: 'node tests/e2e/serve-api.mjs',
      cwd: '../..',
      env: { E2E_API_PORT: String(apiPort), E2E_WEB_PORT: String(webPort), E2E_DATABASE: 'rc_perf', LOG_LEVEL: 'info' }, // production-like access logging
      url: `http://localhost:${apiPort}/api/v1/health/ready`,
      timeout: 60_000,
      reuseExistingServer: !!process.env.PERF_REUSE_SERVERS,
      stdout: 'ignore',
    },
    {
      command: `npx --workspace=@redshift-console/web vite preview --port ${webPort} --strictPort`,
      cwd: '../..',
      env: { VITE_API_PROXY_TARGET: `http://localhost:${apiPort}` },
      url: `http://localhost:${webPort}`,
      timeout: 60_000,
      reuseExistingServer: !!process.env.PERF_REUSE_SERVERS,
    },
  ],
});
