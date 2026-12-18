/**
 * Starts the built API in mock mode against a fresh PostgreSQL database for browser e2e tests.
 * Requires `npm run build:backend`. TEST_DATABASE_URL may point at any PostgreSQL server.
 */
import { randomBytes } from 'node:crypto';
import { userInfo } from 'node:os';
import { createRequire } from 'node:module';
import { E2E } from './ports.mjs';

const require = createRequire(import.meta.url);
const { Pool } = require('pg');
const { migrateUp } = require('../../packages/database/dist/migrator.js');

const base = new URL(process.env.TEST_DATABASE_URL ?? `postgresql://${userInfo().username}@localhost:5432/postgres`);
const admin = new URL(base); admin.pathname = '/postgres';
const db = new URL(base); db.pathname = `/${E2E.database}`;

const adminPool = new Pool({ connectionString: admin.toString(), max: 1 });
await adminPool.query(`DROP DATABASE IF EXISTS ${E2E.database} WITH (FORCE)`);
await adminPool.query(`CREATE DATABASE ${E2E.database}`);
await adminPool.end();
const pool = new Pool({ connectionString: db.toString(), max: 1 });
await migrateUp(pool);
await pool.end();

Object.assign(process.env, {
  NODE_ENV: 'development',
  DATABASE_URL: db.toString(),
  AUTH_MODE: 'mock',
  AWS_PROVIDER_MODE: 'mock',
  COOKIE_SECURE: 'false',
  PORT: String(E2E.apiPort),
  APP_BASE_URL: E2E.webUrl,
  SESSION_SECRET: randomBytes(32).toString('hex'),
  ENCRYPTION_KEYS: `e2e:${randomBytes(32).toString('base64')}`,
  LOG_LEVEL: process.env.LOG_LEVEL ?? 'warn',
  // The load test issues thousands of requests from one session.
  RATE_LIMIT_PER_MINUTE: '1000000',
});
await import('../../apps/api/dist/main.js');
