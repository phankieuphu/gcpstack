import path from 'node:path';
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

/** Backend unit tests (Node environment, decorator metadata via SWC). */
export const backendAliases = {
  '@redshift-console/api-contract': path.resolve(__dirname, 'packages/api-contract/src/index.ts'),
  '@redshift-console/aws-provider': path.resolve(__dirname, 'packages/aws-provider/src/index.ts'),
  '@redshift-console/database': path.resolve(__dirname, 'packages/database/src/index.ts'),
  '@redshift-console/domain': path.resolve(__dirname, 'packages/domain/src/index.ts'),
};

export default defineConfig({
  plugins: [swc.vite({ jsc: { parser: { syntax: 'typescript', decorators: true }, transform: { legacyDecorator: true, decoratorMetadata: true }, target: 'es2022' } })],
  resolve: { alias: backendAliases },
  test: {
    name: 'backend-unit',
    environment: 'node',
    globals: false,
    include: ['packages/{api-contract,aws-provider,database,domain}/test/**/*.spec.ts', 'apps/{api,worker}/test/**/*.spec.ts', 'tests/sandbox/unit/**/*.spec.ts'],
    coverage: { provider: 'v8', include: ['packages/{api-contract,aws-provider,database,domain}/src/**', 'apps/{api,worker}/src/**'] },
  },
});
