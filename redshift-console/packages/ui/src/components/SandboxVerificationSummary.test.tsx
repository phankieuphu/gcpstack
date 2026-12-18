import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiClientError } from '@redshift-console/api-client';
import {
  SandboxVerificationSummary,
  buildActivityUrl,
  buildAuditUrl,
  maskAwsAccountNumber,
  renderSandboxSummaryMarkdown,
  sanitizeVerificationText,
  type SandboxVerificationReport,
} from '../index';

function sampleReport(
  overrides: Partial<SandboxVerificationReport> = {},
): SandboxVerificationReport {
  return {
    runId: 'sbx-20261218-001',
    revision: '27004f4',
    startedAt: '2026-12-18T02:00:00Z',
    finishedAt: '2026-12-18T02:14:30Z',
    durationMs: 870_000,
    scope: {
      accountId: 'acc-sandbox-1',
      accountNumber: '123456789012',
      accountAlias: 'aws-sandbox',
      region: 'us-east-1',
    },
    overallOutcome: 'FAILED',
    mvpOutcome: 'PASSED',
    ac24Outcome: 'FAILED',
    consoleBaseUrl: 'https://console.sandbox.internal',
    stages: [
      {
        id: 'preflight',
        name: 'Sandbox safety preflight',
        suite: 'PREFLIGHT',
        outcome: 'PASSED',
        durationMs: 1400,
        summary: 'Verified account 123456789012 and private VPC.',
      },
      {
        id: 'provision',
        name: 'Provision private namespace & workgroup',
        suite: 'MVP',
        outcome: 'PASSED',
        durationMs: 245_000,
        operationIds: ['op-prov-01'],
        summary: 'Namespace and workgroup became AVAILABLE.',
      },
      {
        id: 'restore',
        name: 'Restore snapshot and verify sum 7575.00',
        suite: 'AC24',
        outcome: 'FAILED',
        durationMs: 95_000,
        operationIds: ['op-rest-02'],
        errorCode: 'SNAPSHOT_RESTORE_TIMEOUT',
        summary: 'Signed URL https://s3.amazonaws.com/bucket/key?X-Amz-Signature=deadbeef1234',
      },
      {
        id: 'post-check',
        name: 'Post-restore reconciliation',
        suite: 'AC24',
        outcome: 'SKIPPED',
      },
    ],
    securityChecks: [
      {
        id: 'unauth-provision',
        name: 'Reject unauthorized provisioning',
        outcome: 'PASSED',
        expected: '403 FORBIDDEN',
        observed: '403 FORBIDDEN',
        requestId: 'req-sec-1',
      },
      {
        id: 'iam-secret-arn',
        name: 'Reject IAM query with secretArn',
        outcome: 'BLOCKED',
        expected: '422 VALIDATION_FAILED',
        observed: 'Preflight blocked before live IAM query',
      },
    ],
    cleanup: {
      outcome: 'BLOCKED',
      verifiedAbsentCount: 4,
      remainingResources: [
        {
          type: 'WORKGROUP',
          name: 'sbx-wg-20261218',
          status: 'DELETING',
          ownershipEvidence: 'tag:sandbox-run=sbx-20261218-001',
        },
      ],
      inventoryRef: 's3://sbx-evidence/inventory/sbx-20261218-001.json',
      escalationOwner: 'platform-oncall@example.com',
      runbookUrl: 'https://docs.internal/runbooks/aws-sandbox-recovery',
    },
    ...overrides,
  };
}

describe('sandboxVerification utilities and Markdown summary', () => {
  it('masks AWS account numbers and redacts credentials, tokens, and signed URLs', () => {
    expect(maskAwsAccountNumber('123456789012')).toBe('********9012');
    expect(maskAwsAccountNumber('********9012')).toBe('********9012');

    const raw =
      'Key AKIAIOSFODNN7EXAMPLE Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig ' +
      'https://bucket.s3.amazonaws.com/orders.csv?X-Amz-Signature=abc123&X-Amz-Security-Token=tok999 ' +
      'aws_session_token=supersecret account=123456789012';
    const sanitized = sanitizeVerificationText(raw);

    expect(sanitized).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(sanitized).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(sanitized).not.toContain('X-Amz-Signature');
    expect(sanitized).not.toContain('supersecret');
    expect(sanitized).not.toContain('123456789012');
    expect(sanitized).toContain('[REDACTED_AWS_KEY]');
    expect(sanitized).toContain('[REDACTED_SIGNED_URL]');
    expect(sanitized).toContain('********9012');
  });

  it('builds scoped Activity and Audit deep links', () => {
    expect(
      buildActivityUrl('https://console.example.com/', {
        accountId: 'acc-1',
        region: 'us-east-1',
        operationId: 'op-123',
      }),
    ).toBe(
      'https://console.example.com/activity?accountId=acc-1&region=us-east-1&operationId=op-123',
    );

    expect(
      buildAuditUrl(undefined, {
        accountId: 'acc-1',
        region: 'us-east-1',
        outcome: 'DENIED',
        resourceRef: 'workgroup:sbx-wg',
      }),
    ).toBe(
      '/audit?accountId=acc-1&region=us-east-1&outcome=DENIED&resourceRef=workgroup%3Asbx-wg',
    );
  });

  it('renders a sanitized CI Markdown summary with all required sections and distinct outcomes', () => {
    const md = renderSandboxSummaryMarkdown(sampleReport());

    // Revision, run ID, sanitized account & region
    expect(md).toContain('`27004f4`');
    expect(md).toContain('`sbx-20261218-001`');
    expect(md).toContain('aws-sandbox (********9012) · us-east-1');
    expect(md).not.toContain('123456789012');
    expect(md).not.toContain('X-Amz-Signature');
    expect(md).toContain('[REDACTED_SIGNED_URL]');

    // Distinct PASSED, FAILED, BLOCKED, SKIPPED outcomes
    expect(md).toContain('`PASSED`');
    expect(md).toContain('`FAILED`');
    expect(md).toContain('`BLOCKED`');
    expect(md).toContain('`SKIPPED`');

    // Stage durations, operation references, security checks, remaining resources, Activity/Audit links
    expect(md).toContain('4m 5s');
    expect(md).toContain('op-prov-01');
    expect(md).toContain('Reject unauthorized provisioning');
    expect(md).toContain('Release approval is **BLOCKED**');
    expect(md).toContain('sbx-wg-20261218');
    expect(md).toContain(
      '[Activity History](https://console.sandbox.internal/activity?accountId=acc-sandbox-1&region=us-east-1)',
    );
    expect(md).toContain(
      '[Audit Logs](https://console.sandbox.internal/audit?accountId=acc-sandbox-1&region=us-east-1&from=2026-12-18T02%3A00%3A00Z&to=2026-12-18T02%3A14%3A30Z)',
    );
  });
});

describe('SandboxVerificationSummary component', () => {
  it('handles loading, empty, and error states cleanly', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();

    const { rerender } = render(<SandboxVerificationSummary loading />);
    expect(
      screen.getByText('Loading sandbox verification evidence...'),
    ).toBeInTheDocument();

    rerender(<SandboxVerificationSummary />);
    expect(
      screen.getByText('No sandbox verification summary available'),
    ).toBeInTheDocument();

    rerender(
      <SandboxVerificationSummary
        error={
          new ApiClientError({
            status: 503,
            code: 'EVIDENCE_UNAVAILABLE',
            message: 'Verification artifact store unavailable.',
            retryable: true,
          })
        }
        onRetry={onRetry}
      />,
    );
    expect(
      screen.getByText('Unable to load sandbox verification summary'),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('renders sanitized scope, distinct outcomes, cleanup block warning, and Activity/Audit links', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();

    render(
      <SandboxVerificationSummary
        report={sampleReport({ consoleBaseUrl: undefined })}
        onNavigate={onNavigate}
      />,
    );

    expect(screen.getByText('AWS Sandbox Verification Summary')).toBeInTheDocument();
    expect(screen.getByText(/aws-sandbox \(\*\*\*\*\*\*\*\*9012\) · us-east-1/)).toBeInTheDocument();
    expect(screen.queryByText(/123456789012/)).not.toBeInTheDocument();

    // Distinct outcome badges rendered across summary, stages, security checks, and cleanup
    expect(screen.getAllByText('Passed').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Failed').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Blocked').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Skipped').length).toBeGreaterThan(0);

    // Remaining resource release blocker
    expect(
      screen.getByText('Release blocked: incomplete sandbox cleanup'),
    ).toBeInTheDocument();
    expect(screen.getByText('sbx-wg-20261218')).toBeInTheDocument();

    // SPA navigation for Activity & operation links
    await user.click(screen.getByRole('link', { name: /op-prov-01/ }));
    expect(onNavigate).toHaveBeenCalledWith(
      '/activity?accountId=acc-sandbox-1&region=us-east-1&operationId=op-prov-01',
    );
  });
});
