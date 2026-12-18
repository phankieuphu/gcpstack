import React from 'react';
import Container from '@cloudscape-design/components/container';
import Header from '@cloudscape-design/components/header';
import SpaceBetween from '@cloudscape-design/components/space-between';
import ProgressBar from '@cloudscape-design/components/progress-bar';
import Button from '@cloudscape-design/components/button';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import type { Operation } from '@redshift-console/api-client';
import { ResourceStatusBadge } from './ResourceStatusBadge';

export interface OperationProgressProps {
  operation: Operation;
  onRetry?: (operationId: string) => void;
  onRefresh?: () => void;
  onViewAuditLogs?: (operationId: string) => void;
  onClose?: () => void;
  retrying?: boolean;
  refreshing?: boolean;
}

function formatStepDuration(startedAt?: string, finishedAt?: string): string | undefined {
  if (!startedAt || !finishedAt) return undefined;
  const ms = new Date(finishedAt).getTime() - new Date(startedAt).getTime();
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 1000) return `${ms} ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = Math.round(seconds % 60);
  return `${minutes}m ${remSeconds}s`;
}

export const OperationProgress: React.FC<OperationProgressProps> = ({
  operation,
  onRetry,
  onRefresh,
  onViewAuditLogs,
  onClose,
  retrying = false,
  refreshing = false,
}) => {
  const totalSteps = Math.max(operation.steps.length, 1);
  const completedSteps = operation.steps.filter(
    (s) => s.status === 'SUCCEEDED',
  ).length;
  const percent =
    operation.status === 'SUCCEEDED'
      ? 100
      : Math.round((completedSteps / totalSteps) * 100);

  const barStatus =
    operation.status === 'SUCCEEDED'
      ? 'success'
      : operation.status === 'FAILED' || operation.status === 'PARTIALLY_FAILED'
        ? 'error'
        : 'in-progress';

  return (
    <Container
      header={
        <Header
          variant="h3"
          description={`Operation ID: ${operation.id}`}
          actions={
            <SpaceBetween direction="horizontal" size="xs">
              {onViewAuditLogs && (
                <Button onClick={() => onViewAuditLogs(operation.id)}>
                  View audit logs
                </Button>
              )}
              {onRefresh && (
                <Button
                  iconName="refresh"
                  loading={refreshing}
                  onClick={onRefresh}
                >
                  Refresh status
                </Button>
              )}
              {operation.canRetry && onRetry && (
                <Button
                  variant="primary"
                  loading={retrying}
                  onClick={() => onRetry(operation.id)}
                >
                  Retry failed step
                </Button>
              )}
              {onClose && (
                <Button
                  iconName="close"
                  variant="icon"
                  ariaLabel="Close operation details"
                  onClick={onClose}
                />
              )}
            </SpaceBetween>
          }
        >
          <SpaceBetween direction="horizontal" size="s">
            <span>{operation.type}</span>
            <ResourceStatusBadge status={operation.status} />
          </SpaceBetween>
        </Header>
      }
    >
      <SpaceBetween size="m">
        <div role="status" aria-live="polite">
          <ProgressBar
            value={percent}
            status={barStatus}
            label="Workflow progress"
            description={
              operation.currentStep
                ? `Current step: ${operation.currentStep}`
                : undefined
            }
            additionalInfo={`${completedSteps} of ${totalSteps} steps completed`}
          />
        </div>

        {operation.status === 'PARTIALLY_FAILED' && (
          <Alert type="warning" header="Partially completed operation">
            <SpaceBetween size="xs">
              <div>
                {operation.errorMessage ??
                  'Some AWS resources were created before a later step failed. Existing or reused resources were preserved.'}
              </div>
              {operation.completedResources &&
                operation.completedResources.length > 0 && (
                  <div>
                    <Box variant="strong">Completed resources:</Box>
                    <ul style={{ margin: '4px 0', paddingLeft: 20 }}>
                      {operation.completedResources.map((res) => (
                        <li key={`${res.type}-${res.name}`}>
                          {res.type}: <strong>{res.name}</strong>
                          {res.arn ? ` (${res.arn})` : ''}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
            </SpaceBetween>
          </Alert>
        )}

        {operation.status === 'FAILED' && (operation.errorMessage || operation.errorCode) && (
          <Alert type="error" header="Operation failed">
            <SpaceBetween size="xxs">
              {operation.errorMessage && <div>{operation.errorMessage}</div>}
              {operation.errorCode && (
                <Box fontSize="body-s" color="text-body-secondary">
                  Error code: <code>{operation.errorCode}</code>
                </Box>
              )}
            </SpaceBetween>
          </Alert>
        )}

        <ColumnLayout columns={1} borders="horizontal">
          {operation.steps.map((step) => {
            const duration = formatStepDuration(step.startedAt, step.finishedAt);
            const metaParts = [
              duration ? `Duration: ${duration}` : undefined,
              step.attempts && step.attempts > 1 ? `Attempts: ${step.attempts}` : undefined,
              step.awsRequestId ? `AWS Request ID: ${step.awsRequestId}` : undefined,
            ].filter(Boolean);
            return (
              <SpaceBetween
                key={step.name}
                direction="horizontal"
                size="m"
                alignItems="center"
              >
                <div style={{ minWidth: 150 }}>
                  <ResourceStatusBadge status={step.status} />
                </div>
                <div>
                  <Box variant="strong">{step.name}</Box>
                  {step.message && (
                    <Box color="text-body-secondary" fontSize="body-s">
                      {step.message}
                    </Box>
                  )}
                  {metaParts.length > 0 && (
                    <Box color="text-body-secondary" fontSize="body-s">
                      {metaParts.join(' · ')}
                    </Box>
                  )}
                </div>
              </SpaceBetween>
            );
          })}
        </ColumnLayout>
      </SpaceBetween>
    </Container>
  );
};
