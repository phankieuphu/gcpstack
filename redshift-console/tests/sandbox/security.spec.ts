/**
 * Live negative security checks against the authorized AWS sandbox. Creates no AWS resources:
 * every request is expected to be denied, and the absence of side effects is verified.
 */
import { describe, expect, it } from 'vitest';
import { realClock } from './polling';
import { sanitizedScope } from './configuration';
import { consoleLinks, StageRecorder, verdict, writeEvidence } from './evidence';
import { configResult, liveEnv, notReadyMessage, sentinels } from './live';
import { runPreflight } from './preflight';
import { runSecurityChecks } from './security';
import { stepContext } from './workflow';

describe('AWS sandbox: security', () => {
  it.skipIf(configResult.status === 'SKIPPED')('configuration is complete and consistent', () => {
    expect(configResult.status, notReadyMessage()).toBe('READY');
  });

  it.runIf(configResult.status === 'READY')('denies unauthorized operations without side effects', async () => {
    if (configResult.status !== 'READY') return;
    const config = configResult.config;
    const env = liveEnv(config);
    const startedAt = new Date().toISOString();
    const preflight = await runPreflight({ config, ...env });
    const recorder = new StageRecorder(undefined, env.log);
    if (preflight.ok) await runSecurityChecks({ ctx: stepContext(config, realClock, 15 * 60_000, 'security'), ...env }, recorder);
    env.gate.lock();
    const base = { preflight, stages: recorder.stages };
    const report = { suite: 'security', runId: config.runId, revision: config.expectedRevision, scope: sanitizedScope(config), startedAt, finishedAt: new Date().toISOString(), ...base, links: consoleLinks(config.consoleUrl, config.consoleAccountId, config.region), requests: env.log, verdict: verdict(base) };
    writeEvidence(config.evidenceDir, report, sentinels(config));
    expect(preflight.checks.filter((c) => c.status !== 'PASSED')).toEqual([]);
    expect(recorder.stages.filter((s) => s.outcome !== 'PASSED')).toEqual([]);
  });
});
