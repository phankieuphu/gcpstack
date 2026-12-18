/**
 * Live AC-24 / MVP warehouse workflow against the authorized AWS sandbox (protected CI only).
 * Run: npm run test:sandbox -- tests/sandbox/workflow.spec.ts
 */
import { describe, expect, it } from 'vitest';
import { writeEvidence } from './evidence';
import { configResult, liveEnv, notReadyMessage, sentinels } from './live';
import { runWarehouseWorkflow } from './workflow';

describe('AWS sandbox: warehouse workflow', () => {
  it.skipIf(configResult.status === 'SKIPPED')('configuration is complete and consistent', () => {
    expect(configResult.status, notReadyMessage()).toBe('READY');
  });

  it.runIf(configResult.status === 'READY')('runs preflight, the MVP path, the AC-24 extension, cleanup and audit verification', async () => {
    if (configResult.status !== 'READY') return;
    const config = configResult.config;
    const env = liveEnv(config);
    const result = await runWarehouseWorkflow({ config, ...env });
    const files = writeEvidence(config.evidenceDir, result.report, sentinels(config));
    const failures = [...result.preflight.checks.filter((c) => c.status !== 'PASSED').map((c) => `preflight ${c.name}: ${c.detail}`), ...result.report.stages.filter((s) => s.outcome !== 'PASSED').map((s) => `${s.name}: ${s.outcome} ${s.detail ?? ''}`)];
    expect(failures, `evidence: ${files.markdown}`).toEqual([]);
    expect(result.cleanup?.status, 'cleanup must be verified').toBe('CLEAN');
    expect(result.report.verdict).toBe('PASSED');
  });
});
