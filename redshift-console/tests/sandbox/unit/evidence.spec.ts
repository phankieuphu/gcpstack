import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertNoSecrets, EvidenceReport, StageRecorder, verdict, writeEvidence } from '../evidence';

const pre = (ok: boolean) => ({ ok, checks: [{ name: 'deployment', status: ok ? ('PASSED' as const) : ('FAILED' as const), detail: 'x' }] });
const stage = (outcome: 'PASSED' | 'FAILED' | 'BLOCKED' | 'SKIPPED') => ({ name: 's', outcome, durationMs: 1, operationIds: [], requestIds: [] });

describe('release verdict', () => {
  it('passes only with preflight, all stages passed and verified cleanup', () => {
    expect(verdict({ preflight: pre(true), stages: [stage('PASSED')], cleanup: { status: 'CLEAN', items: [] } })).toBe('PASSED');
    expect(verdict({ preflight: pre(true), stages: [stage('PASSED')], cleanup: { status: 'RESIDUAL', items: [] } })).toBe('FAILED');
    expect(verdict({ preflight: pre(true), stages: [stage('PASSED'), stage('FAILED')] })).toBe('FAILED');
    expect(verdict({ preflight: pre(true), stages: [stage('PASSED'), stage('BLOCKED')] })).toBe('BLOCKED');
    expect(verdict({ preflight: pre(true), stages: [stage('PASSED'), stage('SKIPPED')] })).toBe('SKIPPED');
    expect(verdict({ preflight: pre(true), stages: [] })).toBe('SKIPPED');
    expect(verdict({ preflight: pre(false), stages: [] })).toBe('BLOCKED');
    expect(verdict({ stages: [stage('PASSED')] })).toBe('SKIPPED');
  });
});

describe('StageRecorder', () => {
  it('blocks later stages after a required failure, but not after an optional one', async () => {
    const r = new StageRecorder();
    await r.run('optional', async () => { throw new Error('nope'); }, { required: false });
    await r.run('ok', async () => 1);
    await r.run('required', async () => { throw new Error('boom X-Amz-Signature=abc'); });
    await r.run('after', async () => 1);
    expect(r.stages.map((s) => s.outcome)).toEqual(['FAILED', 'PASSED', 'FAILED', 'BLOCKED']);
    expect(r.stages[2].detail).not.toContain('=abc');
    expect(r.stages[3].detail).toBe('blocked by required');
  });
});

describe('evidence output', () => {
  const report = (extra: Partial<EvidenceReport> = {}): EvidenceReport => ({
    suite: 'warehouse-workflow',
    runId: 'run444',
    revision: 'abc1234',
    scope: { account: '********4321', region: 'us-east-1' },
    startedAt: '2026-12-18T00:00:00.000Z',
    preflight: pre(true),
    stages: [{ ...stage('PASSED'), name: 'provision', operationIds: ['op-1'] }],
    cleanup: { status: 'CLEAN', items: [{ resource: 'WORKGROUP:rcsbx-run444-wg', outcome: 'REMOVED' }] },
    links: { activity: 'https://console.test/activity', audit: 'https://console.test/audit' },
    requests: [],
    verdict: 'PASSED',
    ...extra,
  });

  it('writes JSON and Markdown with distinct outcomes and links', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rc-ev-'));
    const files = writeEvidence(dir, report(), ['session-sentinel-000']);
    const md = readFileSync(files.markdown, 'utf8');
    expect(md).toContain('✅ PASSED');
    expect(md).toContain('`op-1`');
    expect(md).toContain('[Audit](https://console.test/audit)');
    expect(JSON.parse(readFileSync(files.json, 'utf8')).verdict).toBe('PASSED');
  });

  it('refuses to write evidence that contains a sentinel secret', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rc-ev-'));
    expect(() => writeEvidence(dir, report({ stages: [{ ...stage('FAILED'), name: 'leak', detail: 'cookie session-sentinel-000' }] }), ['session-sentinel-000'])).toThrow(/sensitive/);
  });

  it('detects credential patterns', () => {
    expect(() => assertNoSecrets('ASIAABCDEFGHIJKLMNOP', [])).toThrow(/aws-access-key/);
    expect(() => assertNoSecrets('rc_session=abc', [])).toThrow(/session-cookie/);
    expect(() => assertNoSecrets('?X-Amz-Signature=abc', [])).toThrow(/signed-url/);
    expect(() => assertNoSecrets('?X-Amz-Signature=[REDACTED]', [])).not.toThrow();
  });
});
