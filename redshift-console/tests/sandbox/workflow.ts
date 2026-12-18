/**
 * Orchestrates one sandbox verification run:
 *   preflight → security checks → MVP path (provision, SELECT 1, upload + COPY, aggregates)
 *   → AC-24 extension (UNLOAD, snapshot, drop, restore) → confirmed cleanup (always)
 *   → audit reconciliation → evidence.
 * MVP and extension outcomes are reported separately. Cleanup runs in a finalizer with its own
 * reserved time budget, so a failing or timed-out test still removes what it created.
 */
import { FIXTURE_ROW_COUNT, aggregateSql, compareExportedCsv, countAndTotalSql, decoyCsv, EXPECTED_AGGREGATE, EXPECTED_COUNT_AND_TOTAL, fixtureCsv, SELECT_ONE, tableDdl } from '../shared/warehouse-fixture';
import { MutationGate, RequestLogEntry, SandboxClient } from './client';
import { cleanupRun, CleanupResult } from './cleanup';
import { RunNames, runNames, SandboxConfig, sanitizedScope } from './configuration';
import { AbortRun, consoleLinks, EvidenceReport, StageRecorder, StageResult, verdict } from './evidence';
import { AwsInspector } from './inspector';
import { Inventory } from './inventory';
import { Clock, Deadline, pollUntil, realClock } from './polling';
import { PreflightReport, runPreflight } from './preflight';
import { checkQueryIsolation, runSecurityChecks } from './security';
import {
  confirm,
  expectEqual,
  LIVE_TIMEOUTS,
  provisioningRequestBody,
  queryRows,
  runStatement,
  StepContext,
  StepFailure,
  submitOnce,
  waitForOperation,
} from './workflow-steps';

export interface WorkflowEnv {
  config: SandboxConfig;
  gate: MutationGate;
  admin: SandboxClient;
  engineer: SandboxClient;
  restricted: SandboxClient;
  inspector: AwsInspector;
  log: RequestLogEntry[];
  clock?: Clock;
  timeouts?: StepContext['timeouts'];
  /** Run the AC-24 export/snapshot/restore extension (default true). */
  extension?: boolean;
  /** Run the negative security checks (default true). */
  security?: boolean;
  /** Test hook: throw after this stage to simulate an interrupted runner (cleanup is skipped). */
  interruptAfter?: string;
}

export interface WorkflowResult {
  preflight: PreflightReport;
  security: StageResult[];
  mvp: StageResult[];
  extension: StageResult[];
  cleanup?: CleanupResult;
  audit: StageResult[];
  report: EvidenceReport;
  inventory?: Inventory;
}

export class SimulatedInterruption extends AbortRun {
  constructor(stage: string) {
    super(`runner interrupted after ${stage}`);
    this.name = 'SimulatedInterruption';
  }
}

export function stepContext(config: SandboxConfig, clock: Clock, budgetMs: number, label: string, timeouts = LIVE_TIMEOUTS, names: RunNames = runNames(config.runId)): StepContext {
  return { config, names, scope: SandboxClient.scope(config.consoleAccountId, config.region), clock, deadline: new Deadline(clock, budgetMs, label), timeouts };
}

const EXPECTED_AUDIT: Array<{ action: string; actor: 'admin' | 'engineer' }> = [
  { action: 'PROVISIONING_REQUESTED', actor: 'admin' },
  { action: 'QUERY_SUBMITTED', actor: 'engineer' },
  { action: 'UPLOAD_COMPLETED', actor: 'engineer' },
  { action: 'IMPORT_REQUESTED', actor: 'engineer' },
  { action: 'CONFIRMATION_ISSUED', actor: 'admin' },
  { action: 'WORKGROUP_DELETE_REQUESTED', actor: 'admin' },
  { action: 'NAMESPACE_DELETE_REQUESTED', actor: 'admin' },
];
const EXPECTED_AUDIT_EXTENSION: Array<{ action: string; actor: 'admin' | 'engineer' }> = [
  { action: 'EXPORT_REQUESTED', actor: 'engineer' },
  { action: 'SNAPSHOT_CREATED', actor: 'admin' },
  { action: 'RESTORE_REQUESTED', actor: 'admin' },
];

export async function runWarehouseWorkflow(env: WorkflowEnv): Promise<WorkflowResult> {
  const { config, gate, admin, engineer, restricted, inspector, log } = env;
  const clock = env.clock ?? realClock;
  const timeouts = env.timeouts ?? LIVE_TIMEOUTS;
  const ctx = stepContext(config, clock, config.runDeadlineMs, 'sandbox run', timeouts);
  const { names, scope } = ctx;
  const startedAt = new Date(clock.now()).toISOString();
  const securityRec = new StageRecorder(clock, log);
  const mvp = new StageRecorder(clock, log);
  const ext = new StageRecorder(clock, log);
  const auditRec = new StageRecorder(clock, log);
  const interrupt = (stage: string) => {
    if (env.interruptAfter === stage) throw new SimulatedInterruption(stage);
  };

  const preflight = await runPreflight({ config, gate, admin, engineer, restricted, inspector });
  const buildReport = (cleanup?: CleanupResult): EvidenceReport => {
    const stages = [...securityRec.stages, ...mvp.stages, ...ext.stages, ...auditRec.stages];
    const base = { preflight, stages, cleanup };
    return {
      suite: 'warehouse-workflow',
      runId: config.runId,
      revision: config.expectedRevision,
      scope: sanitizedScope(config),
      startedAt,
      finishedAt: new Date(clock.now()).toISOString(),
      ...base,
      links: consoleLinks(config.consoleUrl, config.consoleAccountId, config.region),
      requests: log,
      verdict: verdict(base),
    };
  };
  if (!preflight.ok) {
    return { preflight, security: [], mvp: [], extension: [], audit: [], report: buildReport() };
  }

  const inventory = Inventory.open(config.inventoryDir, config.runId);
  inventory.started({ revision: config.expectedRevision, region: config.region, account: sanitizedScope(config).account, cleanupOwner: config.cleanupOwner });
  const bucket = config.bucket;
  let engineerQueryId: string | undefined;
  let exportPrefix: string | undefined;

  try {
    if (env.security !== false) await runSecurityChecks({ ctx, admin, engineer, restricted, inspector }, securityRec);

    // ------------------------------------------------------------------ MVP
    await mvp.run('provision namespace and workgroup', async (refs) => {
      inventory.mark('INTENDED', { kind: 'NAMESPACE', name: names.namespace });
      inventory.mark('INTENDED', { kind: 'WORKGROUP', name: names.workgroup });
      const operationId = await submitOnce(admin, ctx, { path: `${scope}/provisioning`, body: provisioningRequestBody(config, names), stage: 'provision', type: 'PROVISION_REDSHIFT', resourceName: names.workgroup, idempotent: true });
      refs.operationIds.push(operationId);
      inventory.mark('OBSERVED', { kind: 'NAMESPACE', name: names.namespace, operationId });
      inventory.mark('OBSERVED', { kind: 'WORKGROUP', name: names.workgroup, operationId });
      interrupt('provision-submitted');
      const op = await waitForOperation(admin, ctx, operationId, 'provisioning');
      if (op.status !== 'SUCCEEDED') throw new StepFailure(`provisioning ended ${op.status}${op.errorCode ? ` (${op.errorCode})` : ''}`);
      const wg = (await admin.get<{ status: string; namespaceName: string; publiclyAccessible: boolean }>(`${scope}/workgroups/${names.workgroup}`)).data;
      expectEqual({ status: wg.status, namespaceName: wg.namespaceName, publiclyAccessible: wg.publiclyAccessible }, { status: 'AVAILABLE', namespaceName: names.namespace, publiclyAccessible: false }, 'workgroup via API');
      const seen = await pollUntil(() => inspector.workgroup(names.workgroup), (o) => o.status === 'AVAILABLE', { label: 'workgroup available in AWS', timeoutMs: timeouts.resourceMs, deadline: ctx.deadline, clock, initialDelayMs: timeouts.pollInitialMs, maxDelayMs: timeouts.pollMaxMs });
      if (seen.publiclyAccessible !== false) throw new StepFailure('AWS reports the workgroup as publicly accessible');
      if (seen.tags?.[names.tagKey] !== config.runId) throw new StepFailure('AWS workgroup is missing the run ownership tag');
      const ns = (await admin.get<{ iamRoles: string[] }>(`${scope}/namespaces/${names.namespace}`)).data;
      if (!ns.iamRoles.includes(config.dataRoleArn)) throw new StepFailure('the namespace does not carry the approved data role');
    });
    interrupt('provision');

    await mvp.run('execute SELECT 1', async () => {
      const outcome = await runStatement(engineer, ctx, SELECT_ONE, 'SELECT 1');
      if (outcome.status !== 'FINISHED') throw new StepFailure(`SELECT 1 ended ${outcome.status}`);
      engineerQueryId = outcome.queryId;
      expectEqual((await engineer.get<{ rows: unknown[][] }>(`${scope}/queries/${outcome.queryId}/results`)).data.rows, [[1]], 'SELECT 1 result');
    });

    await mvp.run('security: query results are isolated per user', async () => {
      if (!engineerQueryId) throw new StepFailure('no query to check');
      await checkQueryIsolation(scope, engineer, admin, engineerQueryId);
    });

    await mvp.run('upload fixture and decoy CSV', async () => {
      for (const [key, body] of [[names.fixtureKey, fixtureCsv()], [names.decoyKey, decoyCsv()]] as const) {
        inventory.mark('INTENDED', { kind: 'S3_OBJECT', bucket, name: key });
        const size = Buffer.byteLength(body);
        const init = await engineer.post<{ uploadId: string; uploadUrl: string; fields: Record<string, string> }>(`${scope}/s3/uploads`, { bucket, key, contentType: 'text/csv', sizeBytes: size }, { expect: [201] });
        await engineer.uploadPresigned(init.data.uploadUrl, init.data.fields, body, 'text/csv');
        const done = await engineer.post<{ status: string; sizeBytes: number; encryption?: string }>(`${scope}/s3/uploads/${init.data.uploadId}/complete`, undefined, { expect: [200] });
        expectEqual({ status: done.data.status, sizeBytes: done.data.sizeBytes }, { status: 'COMPLETED', sizeBytes: size }, `upload ${key.split('/').pop()}`);
        if (!done.data.encryption || done.data.encryption === 'NONE') throw new StepFailure('uploaded object is not encrypted');
        inventory.mark('OBSERVED', { kind: 'S3_OBJECT', bucket, name: key });
      }
    });

    await mvp.run('import exactly the selected CSV with COPY', async (refs) => {
      const ddl = await runStatement(engineer, ctx, tableDdl(names.schema, names.table), 'create fixture table');
      if (ddl.status !== 'FINISHED') throw new StepFailure(`CREATE TABLE ended ${ddl.status}`);
      const operationId = await submitOnce(engineer, ctx, {
        path: `${scope}/imports`,
        body: { workgroupName: names.workgroup, database: config.database, target: { schema: names.schema, table: names.table }, source: { bucket, key: names.fixtureKey }, format: 'CSV', options: { ignoreHeader: 1 }, iamRoleArn: config.dataRoleArn },
        stage: 'import',
        type: 'IMPORT_S3',
        resourceName: `${names.schema}.${names.table}`,
        idempotent: true,
      });
      refs.operationIds.push(operationId);
      const manifestKey = `.redshift-console/manifests/${operationId}.manifest`;
      inventory.mark('INTENDED', { kind: 'S3_OBJECT', bucket, name: manifestKey, operationId });
      const op = await waitForOperation(engineer, ctx, operationId, 'import');
      if (op.status !== 'SUCCEEDED') throw new StepFailure(`import ended ${op.status}${op.errorCode ? ` (${op.errorCode})` : ''}`);
      expectEqual({ rowsLoaded: op.result?.rowsLoaded, rowCountVerified: op.result?.rowCountVerified }, { rowsLoaded: FIXTURE_ROW_COUNT, rowCountVerified: true }, 'import result');
      expectEqual(await queryRows(engineer, ctx, `SELECT COUNT(*) AS n FROM ${names.schema}.${names.table}`, 'row count'), [[FIXTURE_ROW_COUNT]], 'imported row count (decoy excluded)');
      const leftover = await inspector.listObjectKeys(bucket, '.redshift-console/manifests/');
      if (leftover.includes(manifestKey)) throw new StepFailure('the temporary COPY manifest was not removed');
      inventory.mark('CLEANED', { kind: 'S3_OBJECT', bucket, name: manifestKey, operationId }, 'removed by the import');
    });

    await mvp.run('verify aggregate values', async () => {
      expectEqual(await queryRows(engineer, ctx, aggregateSql(names.schema, names.table), 'aggregate'), EXPECTED_AGGREGATE, 'aggregate (count, sum 7575.00, min, max)');
    });

    // ------------------------------------------------------------------ AC-24 extension
    if (env.extension === false) ext.skip('AC-24 extension', 'disabled for this run');
    else {
      if (mvp.failed) ext.block('MVP path');
      await ext.run('export with UNLOAD and verify every manifest part', async (refs) => {
        const operationId = await submitOnce(engineer, ctx, {
          path: `${scope}/exports`,
          body: { workgroupName: names.workgroup, database: config.database, sourceType: 'TABLE', sourceTable: { schema: names.schema, table: names.table }, destination: { bucket, prefix: names.exportPrefix.replace(/\/$/, '') }, format: 'CSV', includeHeader: true, iamRoleArn: config.dataRoleArn },
          stage: 'export',
          type: 'EXPORT_S3',
          resourceName: `${names.schema}.${names.table}`,
          idempotent: true,
        });
        refs.operationIds.push(operationId);
        const op = await waitForOperation(engineer, ctx, operationId, 'export');
        if (op.status !== 'SUCCEEDED') throw new StepFailure(`export ended ${op.status}${op.errorCode ? ` (${op.errorCode})` : ''}`);
        exportPrefix = String(op.result?.prefix ?? '');
        if (!exportPrefix.startsWith(names.exportPrefix)) throw new StepFailure('export wrote outside the run prefix');
        const keys = await inspector.listObjectKeys(bucket, exportPrefix);
        for (const key of keys) inventory.mark('OBSERVED', { kind: 'S3_OBJECT', bucket, name: key });
        const manifestKey = keys.find((k) => k.endsWith('manifest'));
        if (!manifestKey) throw new StepFailure('the UNLOAD manifest was not written');
        const entries = (JSON.parse(await inspector.getObjectText(bucket, manifestKey)) as { entries?: Array<{ url: string }> }).entries ?? [];
        if (entries.length === 0) throw new StepFailure('the UNLOAD manifest lists no parts');
        const partKeys = entries.map((e) => e.url.replace(`s3://${bucket}/`, ''));
        const missing = partKeys.filter((k) => !keys.includes(k));
        if (missing.length) throw new StepFailure(`${missing.length} manifest part(s) are missing from the bucket`);
        const parts = await Promise.all(partKeys.map((k) => inspector.getObjectText(bucket, k)));
        const cmp = compareExportedCsv(parts, { header: true });
        if (!cmp.ok) throw new StepFailure(`exported data differs from the fixture: ${cmp.problems.slice(0, 3).join('; ')}`);
      });

      await ext.run('create snapshot and wait until available', async () => {
        inventory.mark('INTENDED', { kind: 'SNAPSHOT', name: names.snapshot });
        await admin.post(`${scope}/snapshots`, { name: names.snapshot, namespaceName: names.namespace, retentionPeriodDays: 1 }, { expect: [201] });
        inventory.mark('OBSERVED', { kind: 'SNAPSHOT', name: names.snapshot });
        await pollUntil(() => inspector.snapshot(names.snapshot), (o) => o.status === 'AVAILABLE', { label: 'snapshot available', timeoutMs: timeouts.resourceMs, deadline: ctx.deadline, clock, initialDelayMs: timeouts.pollInitialMs, maxDelayMs: timeouts.pollMaxMs });
      });

      await ext.run('remove the fixture table in the disposable namespace', async () => {
        const ns = await inspector.namespace(names.namespace);
        if (ns.tags?.[names.tagKey] !== config.runId) throw new StepFailure('refusing to drop data: the namespace is not verified as run-owned');
        const drop = await runStatement(engineer, ctx, `DROP TABLE ${names.schema}.${names.table}`, 'drop fixture table');
        if (drop.status !== 'FINISHED') throw new StepFailure(`DROP TABLE ended ${drop.status}`);
        const probe = await runStatement(engineer, ctx, countAndTotalSql(names.schema, names.table), 'absence probe');
        if (probe.status !== 'FAILED') throw new StepFailure('the fixture table still exists after DROP');
      });

      await ext.run('restore the snapshot and verify the data', async (refs) => {
        const confirmationId = await confirm(admin, ctx, { action: 'RESTORE_NAMESPACE', resourceName: names.namespace, sourceType: 'SNAPSHOT', sourceId: names.snapshot });
        // Not idempotent: an uncertain submission is reconciled by operation lookup, never repeated.
        const operationId = await submitOnce(admin, ctx, {
          path: `${scope}/restorations`,
          body: { sourceType: 'SNAPSHOT', sourceId: names.snapshot, targetNamespaceName: names.namespace, workgroupName: names.workgroup, confirmationId },
          stage: 'restore',
          type: 'RESTORE_SNAPSHOT',
          resourceName: names.namespace,
          idempotent: false,
        });
        refs.operationIds.push(operationId);
        const op = await waitForOperation(admin, ctx, operationId, 'restore');
        if (op.status !== 'SUCCEEDED') throw new StepFailure(`restore ended ${op.status}${op.errorCode ? ` (${op.errorCode})` : ''}`);
        await pollUntil(() => inspector.workgroup(names.workgroup), (o) => o.status === 'AVAILABLE', { label: 'workgroup available after restore', timeoutMs: timeouts.resourceMs, deadline: ctx.deadline, clock, initialDelayMs: timeouts.pollInitialMs, maxDelayMs: timeouts.pollMaxMs });
        expectEqual(await queryRows(engineer, ctx, countAndTotalSql(names.schema, names.table), 'restored data'), EXPECTED_COUNT_AND_TOTAL, 'restored rows and total');
      });
    }
  } catch (err) {
    if (err instanceof SimulatedInterruption) {
      // A killed runner performs no cleanup and writes no RUN_FINISHED; the orphan check must recover.
      gate.lock();
      return { preflight, security: securityRec.stages, mvp: mvp.stages, extension: ext.stages, audit: [], report: buildReport(), inventory };
    }
    mvp.block(`unexpected error: ${(err as Error).name}`);
  }

  // ------------------------------------------------------------------ cleanup (always)
  const cleanupCtx = stepContext(config, clock, config.cleanupReserveMs, 'cleanup', timeouts);
  // The run prefix was verified empty in preflight, so anything under it is run-owned: record
  // keys that a failed stage may have created without reaching its OBSERVED mark.
  for (const key of await inspector.listObjectKeys(bucket, names.objectPrefix).catch(() => [] as string[])) {
    if (!inventory.resources().some((r) => r.kind === 'S3_OBJECT' && r.name === key)) inventory.mark('OBSERVED', { kind: 'S3_OBJECT', bucket, name: key }, 'discovered under the run prefix');
  }
  const cleanup = await cleanupRun({ admin, inspector, inventory, ctx: cleanupCtx });

  await auditRec.run(
    'verify audit records',
    async () => {
      const entries: Array<{ action: string; actorId?: string; outcome: string; resourceRef: string }> = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const res = await admin.get<typeof entries>(`${scope}/audit-logs?from=${encodeURIComponent(startedAt)}&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        entries.push(...res.data);
        cursor = res.meta.nextCursor as string | undefined;
        if (!cursor) break;
      }
      const ids = { admin: admin.identity.userId, engineer: engineer.identity.userId };
      const expected = [...EXPECTED_AUDIT, ...(env.extension === false ? [] : EXPECTED_AUDIT_EXTENSION)];
      const missing = expected.filter((e) => !entries.some((a) => a.action === e.action && a.actorId === ids[e.actor] && a.outcome === 'SUCCESS'));
      if (missing.length) throw new StepFailure(`missing audit records: ${missing.map((m) => `${m.action} by ${m.actor}`).join(', ')}`);
      const refs = entries.map((e) => e.resourceRef).join('\n');
      for (const name of [names.workgroup, names.namespace]) if (!refs.includes(name)) throw new StepFailure(`no audit record references ${name}`);
    },
    { required: false },
  );

  const report = buildReport(cleanup);
  inventory.finished(report.verdict);
  gate.lock();
  return { preflight, security: securityRec.stages, mvp: mvp.stages, extension: ext.stages, cleanup, audit: auditRec.stages, report, inventory };
}
