export type VerificationOutcome = 'PASSED' | 'FAILED' | 'BLOCKED' | 'SKIPPED';

export type VerificationSuite = 'PREFLIGHT' | 'SECURITY' | 'MVP' | 'AC24' | 'CLEANUP';

export interface SandboxScopeSummary {
  /** Console internal account UUID used for deep links to Activity and Audit pages. */
  accountId?: string;
  /** 12-digit AWS account ID or pre-masked identifier; always sanitized before display. */
  accountNumber: string;
  accountAlias?: string;
  region: string;
}

export interface SandboxVerificationStage {
  id: string;
  name: string;
  suite: VerificationSuite;
  outcome: VerificationOutcome;
  durationMs?: number;
  operationIds?: string[];
  summary?: string;
  errorCode?: string;
}

export interface SecurityValidationOutcome {
  id: string;
  name: string;
  outcome: VerificationOutcome;
  expected?: string;
  observed?: string;
  requestId?: string;
}

export interface RemainingSandboxResource {
  type: 'NAMESPACE' | 'WORKGROUP' | 'SNAPSHOT' | 'S3_OBJECT' | 'OTHER';
  name: string;
  status: string;
  ownershipEvidence?: string;
}

export interface SandboxCleanupSummary {
  outcome: VerificationOutcome;
  verifiedAbsentCount: number;
  remainingResources: RemainingSandboxResource[];
  inventoryRef?: string;
  escalationOwner?: string;
  runbookUrl?: string;
}

export interface SandboxVerificationReport {
  runId: string;
  revision: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  scope: SandboxScopeSummary;
  overallOutcome: VerificationOutcome;
  mvpOutcome: VerificationOutcome;
  ac24Outcome: VerificationOutcome;
  stages: SandboxVerificationStage[];
  securityChecks: SecurityValidationOutcome[];
  cleanup: SandboxCleanupSummary;
  consoleBaseUrl?: string;
}

export interface ActivityLinkParams {
  accountId?: string;
  region?: string;
  operationId?: string;
  status?: string;
  type?: string;
}

export interface AuditLinkParams {
  accountId?: string;
  region?: string;
  action?: string;
  outcome?: 'SUCCESS' | 'DENIED' | 'FAILURE';
  resourceRef?: string;
  actorId?: string;
  from?: string;
  to?: string;
}

const SENSITIVE_PATTERNS: Array<[RegExp, string]> = [
  // AWS access key IDs (AKIA..., ASIA...)
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  // Presigned S3 / AWS SigV4 URLs with query credentials
  [/https?:\/\/[^\s)>"']*[?&](?:X-Amz-Signature|X-Amz-Security-Token|X-Amz-Credential)=[^\s)>"']*/gi, '[REDACTED_SIGNED_URL]'],
  // Bearer / session authorization tokens
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, 'Bearer [REDACTED]'],
  // Key-value secret assignments (token, secret, password, signature, cookie)
  [/\b(aws_secret_access_key|aws_session_token|session_token|x-amz-security-token|x-amz-signature|csrf_token|secretString|password|secret)\s*([=:])\s*[^\s,;'"&]+/gi, '$1$2[REDACTED]'],
];

/**
 * Masks a 12-digit AWS account number to show only the last 4 digits (e.g. ********9012).
 * Already-masked strings and short labels are preserved safely.
 */
export function maskAwsAccountNumber(accountNumber: string): string {
  const trimmed = accountNumber.trim();
  if (/^\d{12}$/.test(trimmed)) {
    return `********${trimmed.slice(-4)}`;
  }
  return trimmed.replace(/\b(\d{8})(\d{4})\b/g, '********$2');
}

/**
 * Sanitizes free-form text before rendering in UI or CI job summaries so that
 * credentials, session tokens, signed URLs, and raw 12-digit account IDs never leak.
 */
export function sanitizeVerificationText(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SENSITIVE_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  out = out.replace(/\b(\d{8})(\d{4})\b/g, '********$2');
  return out;
}

export function formatVerificationDuration(durationMs?: number): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
    return '—';
  }
  if (durationMs < 1000) {
    return `${Math.round(durationMs)} ms`;
  }
  const totalSeconds = durationMs / 1000;
  if (totalSeconds < 60) {
    return `${totalSeconds.toFixed(1)} s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds % 60);
  return `${minutes}m ${seconds}s`;
}

function buildConsoleUrl(
  baseUrl: string | undefined,
  path: string,
  params: Record<string, string | undefined>,
): string {
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v) query.set(k, v);
  }
  const qs = query.toString();
  const normalizedBase = baseUrl ? baseUrl.replace(/\/$/, '') : '';
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${normalizedBase}${normalizedPath}${qs ? `?${qs}` : ''}`;
}

export function buildActivityUrl(
  baseUrl: string | undefined,
  params: ActivityLinkParams = {},
): string {
  return buildConsoleUrl(baseUrl, '/activity', {
    accountId: params.accountId,
    region: params.region,
    operationId: params.operationId,
    status: params.status,
    type: params.type,
  });
}

export function buildAuditUrl(
  baseUrl: string | undefined,
  params: AuditLinkParams = {},
): string {
  return buildConsoleUrl(baseUrl, '/audit', {
    accountId: params.accountId,
    region: params.region,
    action: params.action,
    outcome: params.outcome,
    resourceRef: params.resourceRef,
    actorId: params.actorId,
    from: params.from,
    to: params.to,
  });
}

export function isReleaseBlockedByCleanup(cleanup: SandboxCleanupSummary): boolean {
  return cleanup.outcome !== 'PASSED' || cleanup.remainingResources.length > 0;
}

function escapeMarkdownCell(value: string): string {
  return sanitizeVerificationText(value)
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ');
}

function formatOutcomeBadge(outcome: VerificationOutcome): string {
  return `\`${outcome}\``;
}

/**
 * Renders a sanitized GitHub Actions Job Summary (`$GITHUB_STEP_SUMMARY`) Markdown document
 * for a protected AWS sandbox verification run.
 */
export function renderSandboxSummaryMarkdown(report: SandboxVerificationReport): string {
  const maskedAccount = maskAwsAccountNumber(report.scope.accountNumber);
  const scopeLabel = report.scope.accountAlias
    ? `${sanitizeVerificationText(report.scope.accountAlias)} (${maskedAccount}) · ${report.scope.region}`
    : `${maskedAccount} · ${report.scope.region}`;

  const activityUrl = buildActivityUrl(report.consoleBaseUrl, {
    accountId: report.scope.accountId,
    region: report.scope.region,
  });
  const auditUrl = buildAuditUrl(report.consoleBaseUrl, {
    accountId: report.scope.accountId,
    region: report.scope.region,
    from: report.startedAt,
    to: report.finishedAt,
  });

  const lines: string[] = [
    '# AWS Sandbox Verification Summary',
    '',
    '| Field | Value |',
    '|---|---|',
    `| Overall outcome | ${formatOutcomeBadge(report.overallOutcome)} |`,
    `| MVP workflow outcome | ${formatOutcomeBadge(report.mvpOutcome)} |`,
    `| AC-24 extension outcome | ${formatOutcomeBadge(report.ac24Outcome)} |`,
    `| Cleanup status | ${formatOutcomeBadge(report.cleanup.outcome)} |`,
    `| Application revision | \`${escapeMarkdownCell(report.revision)}\` |`,
    `| Test run ID | \`${escapeMarkdownCell(report.runId)}\` |`,
    `| Sanitized AWS scope | ${escapeMarkdownCell(scopeLabel)} |`,
    `| Total duration | ${formatVerificationDuration(report.durationMs)} |`,
    `| Console investigation | [Activity History](${activityUrl}) · [Audit Logs](${auditUrl}) |`,
    '',
    '## Workflow stages',
    '',
  ];

  if (report.stages.length === 0) {
    lines.push('_No workflow stages were recorded._', '');
  } else {
    lines.push(
      '| Stage | Suite | Outcome | Duration | Operation references | Summary |',
      '|---|---|---|---:|---|---|',
    );
    for (const stage of report.stages) {
      const opRefs =
        stage.operationIds && stage.operationIds.length > 0
          ? stage.operationIds
              .map((opId) => {
                const url = buildActivityUrl(report.consoleBaseUrl, {
                  accountId: report.scope.accountId,
                  region: report.scope.region,
                  operationId: opId,
                });
                return `[\`${escapeMarkdownCell(opId)}\`](${url})`;
              })
              .join(', ')
          : '—';
      const detail = stage.errorCode
        ? `${stage.summary ? `${stage.summary} ` : ''}(\`${stage.errorCode}\`)`
        : stage.summary ?? '—';
      lines.push(
        `| ${escapeMarkdownCell(stage.name)} | ${stage.suite} | ${formatOutcomeBadge(stage.outcome)} | ${formatVerificationDuration(stage.durationMs)} | ${opRefs} | ${escapeMarkdownCell(detail)} |`,
      );
    }
    lines.push('');
  }

  lines.push('## Security validation outcomes', '');
  if (report.securityChecks.length === 0) {
    lines.push('_No security validation checks were recorded._', '');
  } else {
    lines.push(
      '| Check | Outcome | Expected | Observed | Request ID |',
      '|---|---|---|---|---|',
    );
    for (const check of report.securityChecks) {
      lines.push(
        `| ${escapeMarkdownCell(check.name)} | ${formatOutcomeBadge(check.outcome)} | ${escapeMarkdownCell(check.expected ?? '—')} | ${escapeMarkdownCell(check.observed ?? '—')} | ${check.requestId ? `\`${escapeMarkdownCell(check.requestId)}\`` : '—'} |`,
      );
    }
    lines.push('');
  }

  lines.push('## Cleanup and remaining resources', '');
  const cleanupBlocked = isReleaseBlockedByCleanup(report.cleanup);
  if (cleanupBlocked) {
    lines.push(
      '> [!CAUTION]',
      `> Release approval is **BLOCKED**: cleanup outcome is \`${report.cleanup.outcome}\` with ${report.cleanup.remainingResources.length} remaining resource(s).`,
      '',
    );
  }
  lines.push(
    `- **Cleanup outcome:** ${formatOutcomeBadge(report.cleanup.outcome)}`,
    `- **Verified removed resources:** ${report.cleanup.verifiedAbsentCount}`,
    `- **Remaining resources:** ${report.cleanup.remainingResources.length}`,
  );
  if (report.cleanup.inventoryRef) {
    lines.push(`- **Inventory reference:** \`${escapeMarkdownCell(report.cleanup.inventoryRef)}\``);
  }
  if (report.cleanup.escalationOwner) {
    lines.push(`- **Escalation owner:** ${escapeMarkdownCell(report.cleanup.escalationOwner)}`);
  }
  if (report.cleanup.runbookUrl) {
    lines.push(`- **Recovery runbook:** [AWS Sandbox Recovery Runbook](${report.cleanup.runbookUrl})`);
  }
  lines.push('');

  if (report.cleanup.remainingResources.length > 0) {
    lines.push(
      '| Type | Resource | Status | Ownership evidence |',
      '|---|---|---|---|',
    );
    for (const res of report.cleanup.remainingResources) {
      lines.push(
        `| ${res.type} | \`${escapeMarkdownCell(res.name)}\` | ${escapeMarkdownCell(res.status)} | ${escapeMarkdownCell(res.ownershipEvidence ?? '—')} |`,
      );
    }
    lines.push('');
  }

  return lines.join('\n');
}
