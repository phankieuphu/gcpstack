import { defineConfig, devices } from '@playwright/test';
import { E2E } from './ports.mjs';

/**
 * Browser e2e: the built API runs in mock mode (fresh PostgreSQL database, deterministic mock AWS)
 * behind the Vite dev server, exactly like local development. Run with `npm run test:e2e`.
 */
export default defineConfig({
  testDir: '.',
  testMatch: '**/*.e2e.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list'], ['json', { outputFile: '../../test-results/e2e-report.json' }]],
  outputDir: '../../test-results/e2e',
  use: {
    baseURL: E2E.webUrl,
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
  },
  webServer: [
    {
      command: 'node tests/e2e/serve-api.mjs',
      cwd: '../..',
      url: `http://localhost:${E2E.apiPort}/api/v1/health/ready`,
      timeout: 60_000,
      reuseExistingServer: !!process.env.E2E_REUSE_SERVERS,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      command: `npx --workspace=@redshift-console/web vite --port ${E2E.webPort} --strictPort`,
      cwd: '../..',
      url: E2E.webUrl,
      timeout: 60_000,
      reuseExistingServer: !!process.env.E2E_REUSE_SERVERS,
      env: { VITE_API_PROXY_TARGET: `http://localhost:${E2E.apiPort}` },
    },
  ],
});
