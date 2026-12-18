/**
 * Scheduled, independent orphan check. Reconciles every inventoried run with outstanding
 * resources (interrupted runners, expired credentials, cancelled jobs) and fails on any residual
 * or escalated resource so the cleanup owner is alerted and release stays blocked.
 */
import { describe, expect, it } from 'vitest';
import { realClock } from './polling';
import { reconcileOrphans } from './cleanup';
import { configResult, liveEnv, notReadyMessage } from './live';
import { stepContext } from './workflow';

describe('AWS sandbox: orphan reconciliation', () => {
  it.skipIf(configResult.status === 'SKIPPED')('configuration is complete and consistent', () => {
    expect(configResult.status, notReadyMessage()).toBe('READY');
  });

  it.runIf(configResult.status === 'READY')('leaves no run-owned resource behind', async () => {
    if (configResult.status !== 'READY') return;
    const config = configResult.config;
    const env = liveEnv(config);
    const identity = await env.inspector.callerIdentity();
    expect(identity.account, 'orphan check must run in the approved account').toBe(config.awsAccountNumber);
    await env.admin.init();
    env.gate.unlock('orphan reconciliation');
    const results = await reconcileOrphans({
      inventoryDir: config.inventoryDir,
      depsFor: () => ({ admin: env.admin, inspector: env.inspector, ctx: stepContext(config, realClock, config.cleanupReserveMs, 'orphan check') }),
    });
    env.gate.lock();
    const residual = results.filter((r) => r.result.status !== 'CLEAN').map((r) => ({ runId: r.runId, items: r.result.items.filter((i) => i.outcome === 'FAILED' || i.outcome === 'ESCALATED') }));
    expect(residual, `escalate to ${config.cleanupOwner}`).toEqual([]);
  });
});
