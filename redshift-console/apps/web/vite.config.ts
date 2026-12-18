import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Cloudscape does not export fonts.css; resolve it next to the exported index-base.css.
const cloudscapeFonts = path.join(
  path.dirname(require.resolve('@cloudscape-design/global-styles/index-base.css')),
  'fonts.css',
);

const apiProxy = {
  '/api': {
    target: process.env.VITE_API_PROXY_TARGET ?? 'http://localhost:3000',
    changeOrigin: true,
  },
};

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@redshift-console/api-client': path.resolve(__dirname, '../../packages/api-client/src/index.ts'),
      '@redshift-console/ui': path.resolve(__dirname, '../../packages/ui/src/index.ts'),
      'cloudscape-fonts.css': cloudscapeFonts,
    },
  },
  server: {
    port: 5173,
    proxy: apiProxy,
  },
  // `vite preview` serves the production build (used for performance measurements).
  preview: {
    port: 4173,
    proxy: apiProxy,
  },
  build: {
    outDir: 'dist',
    sourcemap: true,
  },
});
