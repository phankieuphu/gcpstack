import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'node:path';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@redshift-console/api-client': path.resolve(__dirname, 'packages/api-client/src/index.ts'),
      '@redshift-console/ui': path.resolve(__dirname, 'packages/ui/src/index.ts'),
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./vitest.setup.ts'],
    include: [
      'packages/api-client/**/*.test.{ts,tsx}',
      'packages/ui/**/*.test.{ts,tsx}',
      'apps/web/**/*.test.{ts,tsx}',
    ],
    css: false,
  },
});
