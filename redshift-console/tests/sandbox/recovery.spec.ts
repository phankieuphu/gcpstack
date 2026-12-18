/**
 * Live recovery: interrupts a run right after provisioning is submitted (no finalizer runs, as
 * with a killed runner), then proves that the independent orphan reconciliation removes every
 * resource using only the durable inventory, verified by independent AWS reads.
 */
import { describe, expect, it } from 'vitest';
import { realClock } from './polling';
import { reconcileOrphans } from './cleanup';
import { newRunId, runNames } from './configuration';
import { configResult, liveEnv, notReadyMessage } from './live';
import { runWarehouseWorkflow, stepContext } from './workflow';

describe('AWS sandbox: interrupted run recovery', () => {
  it.skipIf(configResult.status === 'SKIPPED')('configuration is complete and consistent', () => {
    expect(configResult.status, notReadyMessage()).toBe('READY');
  });

  it.runIf(configResult.status === 'READY')('reconciles and removes resources left by an interrupted runner', async () => {
    if (configResult.status !== 'READY') return;
    const config = { ...configResult.config, runId: newRunId() };
    const env = liveEnv(config);
    const interrupted = await runWarehouseWorkflow({ config, ...env, security: false, extension: false, interruptAfter: 'provision-submitted' });
    expect(interrupted.preflight.ok, JSON.stringify(interrupted.preflight.checks)).toBe(true);
    expect(interrupted.inventory?.isFinished()).toBe(false);
    expect(interrupted.inventory?.outstanding().length).toBeGreaterThan(0);

    // A fresh process: new gate and clients, state only from the durable inventory.
    const recovery = liveEnv(config);
    await Promise.all([recovery.admin.init(), recovery.engineer.init()]);
    recovery.gate.unlock('orphan reconciliation');
    const results = await reconcileOrphans({
      inventoryDir: config.inventoryDir,
      depsFor: () => ({ admin: recovery.admin, inspector: recovery.inspector, ctx: stepContext(config, realClock, config.cleanupReserveMs, 'recovery') }),
    });
    recovery.gate.lock();
    const mine = results.find((r) => r.runId === config.runId);
    expect(mine?.result.status, JSON.stringify(mine?.result.items)).toBe('CLEAN');
    const names = runNames(config.runId);
    expect((await recovery.inspector.workgroup(names.workgroup)).exists).toBe(false);
    expect((await recovery.inspector.namespace(names.namespace)).exists).toBe(false);
  });
});
