import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadMigrations, verifyApplied } from '../src/migrator';

describe('migration loader', () => {
  it('loads the twelve versioned migrations in order, each reversible', () => {
    const migrations = loadMigrations();
    expect(migrations.map((m) => `${m.version}_${m.name}`)).toEqual([
      '001_identity',
      '002_authorization',
      '003_aws_connections',
      '004_resources',
      '005_operations',
      '006_audit',
      '007_queries',
      '008_preferences',
      '009_data_transfers',
      '010_integrations',
      '011_performance',
      '012_integration_ownership',
    ]);
    expect(migrations.every((m) => m.down !== null && m.checksum.length === 64)).toBe(true);
  });

  it('detects edited or unknown applied migrations', () => {
    const migrations = loadMigrations();
    const applied = migrations.slice(0, 2).map((m) => ({ version: m.version, name: m.name, checksum: m.checksum, appliedAt: new Date() }));
    expect(() => verifyApplied(migrations, applied)).not.toThrow();
    expect(() => verifyApplied(migrations, [{ ...applied[0], checksum: 'x' }])).toThrow(/Checksum mismatch/);
    expect(() => verifyApplied(migrations, [{ version: '999', name: 'ghost', checksum: 'x', appliedAt: new Date() }])).toThrow(/not present/);
  });

  it('rejects malformed migration directories', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rc-mig-'));
    mkdirSync(path.join(dir, '001_first'));
    expect(() => loadMigrations(dir)).toThrow(/missing up.sql/);
    writeFileSync(path.join(dir, '001_first', 'up.sql'), 'SELECT 1');
    expect(loadMigrations(dir)[0].down).toBeNull();
  });
});
