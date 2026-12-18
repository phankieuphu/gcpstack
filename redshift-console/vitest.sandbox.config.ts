import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';
import { backendAliases } from './vitest.backend.config';

/**
 * Live AWS sandbox verification (P0-19). Runs only from the protected, manually dispatched CI
 * workflow with approved configuration (see docs/testing/aws-sandbox-runbook.md). Without
 * SANDBOX_ENABLED=true every live test is skipped, which never counts as a passing release gate.
 */
export default defineConfig({
  plugins: [swc.vite({ jsc: { parser: { syntax: 'typescript', decorators: true }, transform: { legacyDecorator: true, decoratorMetadata: true }, target: 'es2022' } })],
  resolve: { alias: backendAliases },
  test: {
    name: 'aws-sandbox',
    environment: 'node',
    include: ['tests/sandbox/*.spec.ts'],
    fileParallelism: false,
    sequence: { concurrent: false },
    testTimeout: 4 * 60 * 60_000,
    hookTimeout: 10 * 60_000,
    retry: 0,
  },
});
