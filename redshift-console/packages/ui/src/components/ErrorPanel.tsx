import React from 'react';
import Alert from '@cloudscape-design/components/alert';
import Button from '@cloudscape-design/components/button';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Box from '@cloudscape-design/components/box';
import { ApiClientError } from '@redshift-console/api-client';

export interface ErrorPanelProps {
  error: unknown;
  title?: string;
  onRetry?: () => void;
  onViewOperation?: (operationId: string) => void;
  dismissible?: boolean;
  onDismiss?: () => void;
}

export const ErrorPanel: React.FC<ErrorPanelProps> = ({
  error,
  title,
  onRetry,
  onViewOperation,
  dismissible,
  onDismiss,
}) => {
  if (!error) return null;

  const apiErr = error instanceof ApiClientError ? error : undefined;
  const message =
    apiErr?.message ??
    (error instanceof Error ? error.message : 'An unexpected error occurred.');

  let alertType: 'error' | 'warning' = 'error';
  let header = title ?? 'Request failed';
  let guidance: string | undefined;

  if (apiErr) {
    if (apiErr.isForbidden) {
      header = title ?? 'Permission denied';
      guidance =
        'Your current application role or AWS account access does not permit this operation. Contact an administrator to request access.';
    } else if (apiErr.isUnauthorized) {
      header = title ?? 'Session expired';
      guidance = 'Sign in again to continue managing resources.';
    } else if (apiErr.isThrottled) {
      alertType = 'warning';
      header = title ?? 'AWS API rate limit reached';
      guidance =
        'AWS throttled this request. Wait a moment and retry; the console will refresh automatically when available.';
    } else if (apiErr.isStaleConfiguration) {
      alertType = 'warning';
      header = title ?? 'Resource changed externally';
      guidance =
        'The target resource configuration changed since you loaded it. Refresh to review the latest AWS state before retrying.';
    } else if (apiErr.isTimeout) {
      alertType = 'warning';
      header = title ?? 'Upstream request timed out';
      guidance = apiErr.operationId
        ? 'The operation may still be running. Check the operation status before resubmitting.'
        : 'The upstream AWS request timed out. Refresh to verify resource state before retrying.';
    } else if (apiErr.isValidationError) {
      header = title ?? 'Validation failed';
    }
  }

  return (
    <Alert
      type={alertType}
      header={header}
      dismissible={dismissible}
      onDismiss={onDismiss}
      action={
        <SpaceBetween direction="horizontal" size="xs">
          {apiErr?.operationId && onViewOperation && (
            <Button onClick={() => onViewOperation(apiErr.operationId!)}>
              View operation
            </Button>
          )}
          {onRetry && (apiErr?.retryable ?? true) && (
            <Button onClick={onRetry}>Retry</Button>
          )}
        </SpaceBetween>
      }
    >
      <SpaceBetween size="xs">
        <div role="status" aria-live="polite">
          {message}
        </div>
        {guidance && <Box color="text-body-secondary">{guidance}</Box>}
        {apiErr && apiErr.fieldErrors.length > 0 && (
          <ul style={{ margin: '4px 0', paddingLeft: '20px' }}>
            {apiErr.fieldErrors.map((fe, idx) => (
              <li key={`${fe.field}-${idx}`}>
                <strong>{fe.field}:</strong> {fe.message}
              </li>
            ))}
          </ul>
        )}
        {apiErr?.requestId && (
          <Box fontSize="body-s" color="text-body-secondary">
            Request ID: <code>{apiErr.requestId}</code>
            {apiErr.code ? ` · Code: ${apiErr.code}` : ''}
          </Box>
        )}
      </SpaceBetween>
    </Alert>
  );
};
