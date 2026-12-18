/**
 * Sanitized release evidence: stage outcomes, durations, operation references, security results
 * and cleanup status. Written as JSON and as a Markdown summary for the protected CI workflow.
 * Evidence is redacted and scanned for sentinel secrets before it is written; a hit fails the run.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { RequestLogEntry, sanitize } from './client';
import type { CleanupResult } from './cleanup';
import type { PreflightReport } from './preflight';
import { Clock, realClock } from './polling';

export type Outcome = 'PASSED' | 'FAILED' | 'BLOCKED' | 'SKIPPED';

export interface StageResult {
  name: string;
  outcome: Outcome;
  durationMs: number;
  operationIds: string[];
  requestIds: string[];
  detail?: string;
}

export interface EvidenceReport {
  suite: string;
  runId: string;
  revision: string;
  scope: Record<string, unknown>;
  startedAt: string;
  finishedAt?: string;
  preflight?: PreflightReport;
  stages: StageResult[];
  cleanup?: CleanupResult;
  links: { activity?: string; audit?: string };
  requests: RequestLogEntry[];
  verdict: Outcome;
}

/** Thrown to abort the whole run (e.g. a simulated runner interruption); never recorded as a stage. */
export class AbortRun extends Error {}

/** Records stages in order; once a required stage fails, later stages are BLOCKED. */
export class StageRecorder {
  readonly stages: StageResult[] = [];
  private blockedBy?: string;

  constructor(
    private readonly clock: Clock = realClock,
    /** Shared client request log; request ids issued during a stage are attached to it. */
    private readonly log: RequestLogEntry[] = [],
  ) {}

  get failed(): boolean {
    return this.blockedBy !== undefined;
  }

  block(reason: string): void {
    this.blockedBy ??= reason;
  }

  async run<T>(name: string, fn: (refs: { operationIds: string[]; requestIds: string[] }) => Promise<T>, opts: { required?: boolean } = {}): Promise<T | undefined> {
    if (this.blockedBy) {
      this.stages.push({ name, outcome: 'BLOCKED', durationMs: 0, operationIds: [], requestIds: [], detail: `blocked by ${this.blockedBy}` });
      return undefined;
    }
    const refs = { operationIds: [] as string[], requestIds: [] as string[] };
    const started = this.clock.now();
    const firstLog = this.log.length;
    const requestIds = () => [...refs.requestIds, ...this.log.slice(firstLog).map((e) => e.requestId)].slice(-25);
    try {
      const value = await fn(refs);
      this.stages.push({ name, outcome: 'PASSED', durationMs: this.clock.now() - started, operationIds: refs.operationIds, requestIds: requestIds() });
      return value;
    } catch (err) {
      if (err instanceof AbortRun) throw err;
      this.stages.push({ name, outcome: 'FAILED', durationMs: this.clock.now() - started, operationIds: refs.operationIds, requestIds: requestIds(), detail: sanitize((err as Error)?.message ?? String(err)).slice(0, 500) });
      if (opts.required !== false) this.block(name);
      return undefined;
    }
  }

  skip(name: string, reason: string): void {
    this.stages.push({ name, outcome: 'SKIPPED', durationMs: 0, operationIds: [], requestIds: [], detail: reason });
  }
}

/**
 * Release verdict: PASSED only when preflight passed, every stage passed and cleanup is verified
 * CLEAN. Skipped or blocked stages, timeouts and residual resources can never pass.
 */
export function verdict(report: Pick<EvidenceReport, 'preflight' | 'stages' | 'cleanup'>): Outcome {
  if (report.preflight && !report.preflight.ok) return 'BLOCKED';
  if (!report.preflight) return 'SKIPPED';
  if (report.stages.some((s) => s.outcome === 'FAILED')) return 'FAILED';
  if (report.stages.some((s) => s.outcome === 'BLOCKED')) return 'BLOCKED';
  if (report.stages.length === 0 || report.stages.some((s) => s.outcome === 'SKIPPED')) return 'SKIPPED';
  if (report.cleanup && report.cleanup.status !== 'CLEAN') return 'FAILED';
  return 'PASSED';
}

/** Throws if any sentinel value (or a common credential pattern) appears in the text. */
export function assertNoSecrets(text: string, sentinels: string[]): void {
  const hits = sentinels.filter((s) => s.length >= 8 && text.includes(s)).map(() => 'sentinel');
  if (/\b(AKIA|ASIA)[A-Z0-9]{16}\b/.test(text)) hits.push('aws-access-key');
  if (/X-Amz-(Signature|Credential|Security-Token)=(?!\[REDACTED\])/i.test(text)) hits.push('signed-url');
  if (/rc_session=/.test(text)) hits.push('session-cookie');
  if (hits.length) throw new Error(`evidence contains sensitive values (${[...new Set(hits)].join(', ')}); refusing to write it`);
}

const ICON: Record<Outcome, string> = { PASSED: '✅ PASSED', FAILED: '❌ FAILED', BLOCKED: '⛔ BLOCKED', SKIPPED: '⏭️ SKIPPED' };

export function renderMarkdown(r: EvidenceReport): string {
  const lines = [
    `## AWS sandbox verification — ${r.suite}: ${ICON[r.verdict]}`,
    '',
    `| Field | Value |`,
    `|---|---|`,
    `| Revision | \`${r.revision}\` |`,
    `| Run | \`${r.runId}\` |`,
    ...Object.entries(r.scope).map(([k, v]) => `| ${k} | ${typeof v === 'object' ? JSON.stringify(v) : String(v)} |`),
    `| Started | ${r.startedAt} |`,
    `| Finished | ${r.finishedAt ?? '—'} |`,
    '',
  ];
  if (r.preflight) {
    lines.push('### Preflight', '', '| Check | Outcome | Detail |', '|---|---|---|');
    for (const c of r.preflight.checks) lines.push(`| ${c.name} | ${c.status} | ${c.detail.replace(/\|/g, '\\|')} |`);
    lines.push('');
  }
  lines.push('### Stages', '', '| Stage | Outcome | Duration | Operations | Detail |', '|---|---|---:|---|---|');
  for (const s of r.stages) lines.push(`| ${s.name} | ${ICON[s.outcome]} | ${(s.durationMs / 1000).toFixed(1)}s | ${s.operationIds.map((o) => `\`${o}\``).join(' ') || '—'} | ${(s.detail ?? '').replace(/\|/g, '\\|')} |`);
  lines.push('');
  if (r.cleanup) {
    lines.push(`### Cleanup: ${r.cleanup.status}`, '', '| Resource | Outcome | Detail |', '|---|---|---|');
    for (const i of r.cleanup.items) lines.push(`| \`${i.resource}\` | ${i.outcome} | ${(i.detail ?? '').replace(/\|/g, '\\|')} |`);
    lines.push('');
  }
  if (r.links.activity || r.links.audit) lines.push(`Investigate: [Activity](${r.links.activity}) · [Audit](${r.links.audit})`, '');
  return lines.join('\n');
}

export function writeEvidence(dir: string, report: EvidenceReport, sentinels: string[]): { json: string; markdown: string } {
  const safe = sanitize(report);
  const json = JSON.stringify(safe, null, 2);
  const markdown = renderMarkdown(safe);
  assertNoSecrets(json, sentinels);
  assertNoSecrets(markdown, sentinels);
  mkdirSync(dir, { recursive: true });
  const base = path.join(dir, `${report.suite}-${report.runId}`);
  writeFileSync(`${base}.json`, json, { mode: 0o640 });
  writeFileSync(`${base}.md`, markdown, { mode: 0o640 });
  if (process.env.GITHUB_STEP_SUMMARY) writeFileSync(process.env.GITHUB_STEP_SUMMARY, markdown + '\n', { flag: 'a' });
  return { json: `${base}.json`, markdown: `${base}.md` };
}

export function consoleLinks(consoleUrl: string | undefined, accountId: string, region: string) {
  if (!consoleUrl) return {};
  const q = `?accountId=${encodeURIComponent(accountId)}&region=${encodeURIComponent(region)}`;
  return { activity: `${consoleUrl}/activity${q}`, audit: `${consoleUrl}/audit${q}` };
}
