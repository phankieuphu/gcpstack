import { scrub } from '@redshift-console/aws-provider';
import { sha256 } from '../security/crypto';
import { pollDelayMs } from '../operations/state';
import type { StepContext, StepDefinition, StepOutcome } from './types';

export interface StatementTarget {
  workgroupName: string;
  database: string;
}

export interface StatementStepOptions<I> {
  target(ctx: StepContext<I>): StatementTarget;
  sql(ctx: StepContext<I>): string | Promise<string>;
  /** Runs after FINISHED; returned values are merged into the step output. */
  onFinished?(ctx: StepContext<I>, info: { statementId: string; resultRows?: number }): Promise<Record<string, unknown> | void>;
  /** Optional diagnostics statement executed after a failure (e.g. load error details). */
  diagnosticsSql?(ctx: StepContext<I>): string;
  failureCode?: string;
}

/**
 * Executes one SQL statement through the Data API as a resumable step:
 *  1. submit (with a deterministic client token) and checkpoint the statement ID immediately;
 *  2. poll DescribeStatement with bounded backoff on subsequent runs;
 *  3. never resubmit while a statement ID is recorded — an ambiguous outcome is reconciled by
 *     reading the original statement status instead of re-running (avoids duplicate COPY loads).
 */
export function statementStep<I>(key: string, opts: StatementStepOptions<I>): StepDefinition<I> {
  return {
    key,
    async run(ctx): Promise<StepOutcome> {
      const { provider } = ctx.deps;
      const target = opts.target(ctx);
      const out = ctx.step.output as { statementId?: string; diagnosticsStatementId?: string; statementError?: string; generation?: number };

      if (out.diagnosticsStatementId) {
        const d = await provider.dataApi.describeStatement(ctx.aws, out.diagnosticsStatementId);
        if (d.status === 'SUBMITTED' || d.status === 'PICKED' || d.status === 'STARTED') return { kind: 'wait', delayMs: pollDelayMs(ctx.step.attempts, { minMs: 1000 }) };
        let diagnostics: string[] = [];
        if (d.status === 'FINISHED' && d.hasResultSet) {
          const res = await provider.dataApi.getStatementResult(ctx.aws, out.diagnosticsStatementId);
          diagnostics = res.records.slice(0, 10).map((r) => r.map((f) => (f.isNull ? '' : String(f.stringValue ?? f.longValue ?? f.doubleValue ?? ''))).join(' | '));
        }
        return { kind: 'fail', code: opts.failureCode ?? 'STATEMENT_FAILED', message: out.statementError ?? 'The statement failed.', details: { diagnostics } };
      }

      if (!out.statementId) {
        const sql = await opts.sql(ctx);
        const clientToken = sha256(`${ctx.job.id}:${key}:${out.generation ?? 0}`).slice(0, 32);
        const { statementId } = await provider.dataApi.executeStatement(ctx.aws, {
          ...target,
          sql,
          clientToken,
          statementName: `rc-${ctx.job.type.toLowerCase()}-${key.toLowerCase()}`.slice(0, 500),
        });
        await ctx.saveOutput({ statementId });
        return { kind: 'wait', delayMs: 1000, message: 'Statement submitted' };
      }

      const d = await provider.dataApi.describeStatement(ctx.aws, out.statementId);
      switch (d.status) {
        case 'FINISHED': {
          const extra = (await opts.onFinished?.(ctx, { statementId: out.statementId, resultRows: d.resultRows })) ?? {};
          return { kind: 'done', output: { statementId: out.statementId, resultRows: d.resultRows, durationMs: d.durationNs !== undefined ? Math.round(d.durationNs / 1e6) : undefined, ...extra } };
        }
        case 'FAILED': {
          const message = scrub(d.error ?? 'The statement failed.');
          if (opts.diagnosticsSql) {
            const { statementId } = await provider.dataApi.executeStatement(ctx.aws, { ...target, sql: opts.diagnosticsSql(ctx) });
            await ctx.saveOutput({ diagnosticsStatementId: statementId, statementError: message });
            return { kind: 'wait', delayMs: 1000, message: 'Collecting failure diagnostics' };
          }
          return { kind: 'fail', code: opts.failureCode ?? 'STATEMENT_FAILED', message };
        }
        case 'ABORTED':
          return { kind: 'fail', code: 'STATEMENT_ABORTED', message: 'The statement was cancelled.' };
        default:
          return { kind: 'wait', delayMs: pollDelayMs(ctx.step.attempts, { minMs: 1000, maxMs: 15_000 }) };
      }
    },
  };
}

/** Reads the single scalar value of a finished statement (e.g. COUNT(*)). */
export async function readScalar(ctx: StepContext<unknown>, statementId: string): Promise<number | undefined> {
  const res = await ctx.deps.provider.dataApi.getStatementResult(ctx.aws, statementId);
  const f = res.records[0]?.[0];
  if (!f || f.isNull) return undefined;
  const v = f.longValue ?? f.doubleValue ?? f.stringValue;
  return v === undefined ? undefined : Number(v);
}
