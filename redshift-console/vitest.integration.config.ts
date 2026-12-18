import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';
import { backendAliases } from './vitest.backend.config';

/** Integration tests: ephemeral PostgreSQL database + deterministic mock AWS provider. */
export default defineConfig({
  plugins: [swc.vite({ jsc: { parser: { syntax: 'typescript', decorators: true }, transform: { legacyDecorator: true, decoratorMetadata: true }, target: 'es2022' } })],
  resolve: { alias: backendAliases },
  test: {
    name: 'backend-integration',
    environment: 'node',
    include: ['tests/integration/**/*.spec.ts', 'tests/sandbox/offline/**/*.spec.ts'],
    globalSetup: ['tests/integration/global-setup.ts'],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
