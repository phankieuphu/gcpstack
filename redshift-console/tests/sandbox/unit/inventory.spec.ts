import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { appendTornLine, Inventory } from '../inventory';

const dir = () => mkdtempSync(path.join(tmpdir(), 'rc-inv-'));

describe('durable run inventory', () => {
  it('tracks the latest state per resource and keeps operation ids', () => {
    const d = dir();
    const inv = Inventory.open(d, 'run111');
    inv.started({ revision: 'abc1234', region: 'us-east-1', account: '****4321', cleanupOwner: 'ops' });
    inv.mark('INTENDED', { kind: 'NAMESPACE', name: 'rcsbx-run111-ns' });
    inv.mark('OBSERVED', { kind: 'NAMESPACE', name: 'rcsbx-run111-ns', operationId: 'op-1' });
    inv.mark('INTENDED', { kind: 'S3_OBJECT', bucket: 'b', name: 'sandbox-verification/run111/input/orders.csv' });
    inv.mark('OBSERVED', { kind: 'WORKGROUP', name: 'rcsbx-run111-wg', operationId: 'op-1' });
    inv.mark('CLEANED', { kind: 'NAMESPACE', name: 'rcsbx-run111-ns' });
    const reopened = Inventory.open(d, 'run111');
    expect(reopened.resources().map((r) => [r.kind, r.state, r.operationId])).toEqual([
      ['S3_OBJECT', 'INTENDED', undefined],
      ['WORKGROUP', 'OBSERVED', 'op-1'],
      ['NAMESPACE', 'CLEANED', 'op-1'],
    ]);
    expect(reopened.outstanding().map((r) => r.kind)).toEqual(['S3_OBJECT', 'WORKGROUP']);
    expect(reopened.isFinished()).toBe(false);
    reopened.finished('PASSED');
    expect(Inventory.open(d, 'run111').isFinished()).toBe(true);
    expect(Inventory.runIds(d)).toEqual(['run111']);
  });

  it('survives a torn final line from a killed writer', () => {
    const d = dir();
    const inv = Inventory.open(d, 'run222');
    inv.mark('OBSERVED', { kind: 'WORKGROUP', name: 'rcsbx-run222-wg' });
    appendTornLine(inv.file);
    inv.mark('OBSERVED', { kind: 'NAMESPACE', name: 'rcsbx-run222-ns' });
    expect(Inventory.open(d, 'run222').outstanding().map((r) => r.kind)).toEqual(['WORKGROUP', 'NAMESPACE']);
  });

  it('is owner-only and redacts sensitive fields', () => {
    const d = dir();
    const inv = Inventory.open(d, 'run333');
    inv.mark('CLEANUP_FAILED', { kind: 'SNAPSHOT', name: 's' }, 'https://x/?X-Amz-Signature=deadbeef&X-Amz-Credential=AKIAABCDEFGHIJKLMNOP');
    expect(statSync(inv.file).mode & 0o777).toBe(0o600);
    const text = readFileSync(inv.file, 'utf8');
    expect(text).not.toContain('deadbeef');
    expect(text).not.toContain('AKIAABCDEFGHIJKLMNOP');
  });

  it('rejects run ids that could escape the directory', () => {
    expect(() => Inventory.open(dir(), '../../x')).toThrow(/invalid run id/);
  });
});
