#!/usr/bin/env node
/**
 * Migration validation (CI): compares the migrated database (DATABASE_URL) with prisma/schema.prisma.
 * The SQL migrations are authoritative and intentionally contain constructs Prisma does not model
 * (foreign keys are not declared as Prisma relations; CHECK constraints, partial indexes and triggers
 * are invisible to Prisma). Any other difference means the Prisma client is out of sync.
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required');
  process.exit(1);
}
const out = execFileSync('npx', ['prisma', 'migrate', 'diff', '--from-url', url, '--to-schema-datamodel', 'prisma/schema.prisma', '--script'], {
  cwd: root,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
});
const ignored = [/^-- (DropForeignKey|DropTable)$/, /^ALTER TABLE "\w+" DROP CONSTRAINT "\w+_fkey";$/, /^DROP TABLE "schema_migrations";$/, /^-- This is an empty migration\.$/];
const drift = out
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l && !ignored.some((re) => re.test(l)));
if (drift.length) {
  console.error('Prisma schema drift detected:\n' + drift.join('\n'));
  process.exit(1);
}
console.log('Prisma schema matches the migrated database.');
