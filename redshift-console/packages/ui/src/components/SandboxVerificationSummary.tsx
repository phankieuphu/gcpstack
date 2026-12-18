import React from 'react';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import Container from '@cloudscape-design/components/container';
import Header from '@cloudscape-design/components/header';
import Link from '@cloudscape-design/components/link';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Spinner from '@cloudscape-design/components/spinner';
import Table from '@cloudscape-design/components/table';
import { EmptyState } from './EmptyState';
import { ErrorPanel } from './ErrorPanel';
import { ResourceStatusBadge } from './ResourceStatusBadge';
import {
  buildActivityUrl,
  buildAuditUrl,
  formatVerificationDuration,
  isReleaseBlockedByCleanup,
  maskAwsAccountNumber,
  sanitizeVerificationText,
  type RemainingSandboxResource,
  type SandboxVerificationReport,
  type SandboxVerificationStage,
  type SecurityValidationOutcome,
} from './sandboxVerification';

export interface SandboxVerificationSummaryProps {
  report?: SandboxVerificationReport;
  loading?: boolean;
  error?: unknown;
  onRetry?: () => void;
  /** Optional SPA navigation handler for internal Activity and Audit links. */
  onNavigate?: (href: string) => void;
}

export const SandboxVerificationSummary: React.FC<SandboxVerificationSummaryProps> = ({
  report,
  loading = false,
  error,
  onRetry,
  onNavigate,
}) => {
  if (error) {
    return (
      <ErrorPanel
        error={error}
        title="Unable to load sandbox verification summary"
        onRetry={onRetry}
      />
    );
  }

  if (loading) {
    return (
      <Container>
        <div role="status" aria-live="polite">
          <SpaceBetween direction="horizontal" size="xs" alignItems="center">
            <Spinner />
            <span>Loading sandbox verification evidence...</span>
          </SpaceBetween>
        </div>
      </Container>
    );
  }

  if (!report) {
    return (
      <Container>
        <EmptyState
          title="No sandbox verification summary available"
          description="Trigger the protected AWS sandbox verification workflow to generate sanitized release evidence."
        />
      </Container>
    );
  }

  const maskedAccount = maskAwsAccountNumber(report.scope.accountNumber);
  const scopeDisplay = report.scope.accountAlias
    ? `${sanitizeVerificationText(report.scope.accountAlias)} (${maskedAccount}) · ${report.scope.region}`
    : `${maskedAccount} · ${report.scope.region}`;

  const activityHref = buildActivityUrl(report.consoleBaseUrl, {
    accountId: report.scope.accountId,
    region: report.scope.region,
  });
  const auditHref = buildAuditUrl(report.consoleBaseUrl, {
    accountId: report.scope.accountId,
    region: report.scope.region,
    from: report.startedAt,
    to: report.finishedAt,
  });
  const cleanupBlocked = isReleaseBlockedByCleanup(report.cleanup);

  const followLink = (href: string) => (e: CustomEvent) => {
    if (onNavigate && !href.startsWith('http://') && !href.startsWith('https://')) {
      e.preventDefault();
      onNavigate(href);
    }
  };

  return (
    <SpaceBetween size="l">
      <Container
        header={
          <Header
            variant="h2"
            description={`Run ID: ${sanitizeVerificationText(report.runId)} · Revision: ${sanitizeVerificationText(report.revision)}`}
            actions={
              <SpaceBetween direction="horizontal" size="xs">
                <Button
                  href={activityHref}
                  onFollow={followLink(activityHref)}
                >
                  Open Activity history
                </Button>
                <Button
                  href={auditHref}
                  onFollow={followLink(auditHref)}
                >
                  Open Audit logs
                </Button>
              </SpaceBetween>
            }
          >
            <SpaceBetween direction="horizontal" size="s" alignItems="center">
              <span>AWS Sandbox Verification Summary</span>
              <ResourceStatusBadge status={report.overallOutcome} />
            </SpaceBetween>
          </Header>
        }
      >
        <SpaceBetween size="m">
          <div role="status" aria-live="polite">
            <ColumnLayout columns={4} variant="text-grid">
              <div>
                <Box variant="awsui-key-label">MVP workflow</Box>
                <Box padding={{ top: 'xxs' }}>
                  <ResourceStatusBadge status={report.mvpOutcome} />
                </Box>
              </div>
              <div>
                <Box variant="awsui-key-label">AC-24 extension</Box>
                <Box padding={{ top: 'xxs' }}>
                  <ResourceStatusBadge status={report.ac24Outcome} />
                </Box>
              </div>
              <div>
                <Box variant="awsui-key-label">Sanitized AWS scope</Box>
                <Box>{scopeDisplay}</Box>
              </div>
              <div>
                <Box variant="awsui-key-label">Execution duration</Box>
                <Box>{formatVerificationDuration(report.durationMs)}</Box>
              </div>
            </ColumnLayout>
          </div>

          {cleanupBlocked && (
            <Alert
              type="error"
              header="Release blocked: incomplete sandbox cleanup"
              action={
                report.cleanup.runbookUrl ? (
                  <Button
                    href={report.cleanup.runbookUrl}
                    target="_blank"
                    iconName="external"
                  >
                    Open recovery runbook
                  </Button>
                ) : undefined
              }
            >
              <SpaceBetween size="xxs">
                <div>
                  Cleanup status is <strong>{report.cleanup.outcome}</strong> with{' '}
                  <strong>{report.cleanup.remainingResources.length}</strong> remaining resource(s).
                  All test-created AWS resources must be verified removed before release approval.
                </div>
                {report.cleanup.escalationOwner && (
                  <Box fontSize="body-s">
                    Escalation owner: <strong>{sanitizeVerificationText(report.cleanup.escalationOwner)}</strong>
                  </Box>
                )}
              </SpaceBetween>
            </Alert>
          )}
        </SpaceBetween>
      </Container>

      <Table<SandboxVerificationStage>
        variant="container"
        items={report.stages}
        trackBy="id"
        header={
          <Header
            variant="h3"
            counter={report.stages.length > 0 ? `(${report.stages.length})` : undefined}
          >
            Workflow stages
          </Header>
        }
        empty={
          <EmptyState
            title="No workflow stages recorded"
            description="Stage execution results will appear once the verification run begins."
          />
        }
        columnDefinitions={[
          {
            id: 'name',
            header: 'Stage',
            cell: (stage) => sanitizeVerificationText(stage.name),
          },
          {
            id: 'suite',
            header: 'Suite',
            cell: (stage) => stage.suite,
          },
          {
            id: 'outcome',
            header: 'Outcome',
            cell: (stage) => <ResourceStatusBadge status={stage.outcome} />,
          },
          {
            id: 'duration',
            header: 'Duration',
            cell: (stage) => formatVerificationDuration(stage.durationMs),
          },
          {
            id: 'operations',
            header: 'Operation references',
            cell: (stage) =>
              stage.operationIds && stage.operationIds.length > 0 ? (
                <SpaceBetween direction="horizontal" size="xs">
                  {stage.operationIds.map((opId) => {
                    const href = buildActivityUrl(report.consoleBaseUrl, {
                      accountId: report.scope.accountId,
                      region: report.scope.region,
                      operationId: opId,
                    });
                    return (
                      <Link key={opId} href={href} onFollow={followLink(href)}>
                        <code>{sanitizeVerificationText(opId)}</code>
                      </Link>
                    );
                  })}
                </SpaceBetween>
              ) : (
                '—'
              ),
          },
          {
            id: 'summary',
            header: 'Notes',
            cell: (stage) =>
              stage.summary || stage.errorCode ? (
                <span>
                  {stage.summary ? sanitizeVerificationText(stage.summary) : ''}
                  {stage.errorCode ? (
                    <>
                      {stage.summary ? ' ' : ''}
                      <code>{sanitizeVerificationText(stage.errorCode)}</code>
                    </>
                  ) : null}
                </span>
              ) : (
                '—'
              ),
          },
        ]}
      />

      <Table<SecurityValidationOutcome>
        variant="container"
        items={report.securityChecks}
        trackBy="id"
        header={
          <Header
            variant="h3"
            counter={
              report.securityChecks.length > 0
                ? `(${report.securityChecks.length})`
                : undefined
            }
          >
            Security validation outcomes
          </Header>
        }
        empty={
          <EmptyState
            title="No security checks recorded"
            description="Authorization, isolation, credential redaction, and confirmation checks appear here."
          />
        }
        columnDefinitions={[
          {
            id: 'name',
            header: 'Security check',
            cell: (c) => sanitizeVerificationText(c.name),
          },
          {
            id: 'outcome',
            header: 'Outcome',
            cell: (c) => <ResourceStatusBadge status={c.outcome} />,
          },
          {
            id: 'expected',
            header: 'Expected',
            cell: (c) => (c.expected ? sanitizeVerificationText(c.expected) : '—'),
          },
          {
            id: 'observed',
            header: 'Observed',
            cell: (c) => (c.observed ? sanitizeVerificationText(c.observed) : '—'),
          },
          {
            id: 'requestId',
            header: 'Request ID',
            cell: (c) =>
              c.requestId ? <code>{sanitizeVerificationText(c.requestId)}</code> : '—',
          },
        ]}
      />

      <Container
        header={
          <Header
            variant="h3"
            description={
              report.cleanup.inventoryRef
                ? `Inventory reference: ${sanitizeVerificationText(report.cleanup.inventoryRef)}`
                : undefined
            }
          >
            <SpaceBetween direction="horizontal" size="s" alignItems="center">
              <span>Cleanup and remaining resources</span>
              <ResourceStatusBadge status={report.cleanup.outcome} />
            </SpaceBetween>
          </Header>
        }
      >
        <SpaceBetween size="m">
          <ColumnLayout columns={3} variant="text-grid">
            <div>
              <Box variant="awsui-key-label">Verified removed</Box>
              <Box variant="awsui-value-large">{report.cleanup.verifiedAbsentCount}</Box>
            </div>
            <div>
              <Box variant="awsui-key-label">Remaining resources</Box>
              <Box variant="awsui-value-large">
                {report.cleanup.remainingResources.length}
              </Box>
            </div>
            <div>
              <Box variant="awsui-key-label">Escalation owner</Box>
              <Box>
                {report.cleanup.escalationOwner
                  ? sanitizeVerificationText(report.cleanup.escalationOwner)
                  : '—'}
              </Box>
            </div>
          </ColumnLayout>

          {report.cleanup.remainingResources.length > 0 && (
            <Table<RemainingSandboxResource>
              variant="embedded"
              items={report.cleanup.remainingResources}
              trackBy={(r) => `${r.type}:${r.name}`}
              columnDefinitions={[
                { id: 'type', header: 'Type', cell: (r) => r.type },
                {
                  id: 'name',
                  header: 'Resource',
                  cell: (r) => <code>{sanitizeVerificationText(r.name)}</code>,
                },
                {
                  id: 'status',
                  header: 'Status',
                  cell: (r) => <ResourceStatusBadge status={r.status} />,
                },
                {
                  id: 'evidence',
                  header: 'Ownership evidence',
                  cell: (r) =>
                    r.ownershipEvidence
                      ? sanitizeVerificationText(r.ownershipEvidence)
                      : '—',
                },
              ]}
            />
          )}
        </SpaceBetween>
      </Container>
    </SpaceBetween>
  );
};
