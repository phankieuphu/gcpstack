import React from 'react';
import StatusIndicator, {
  type StatusIndicatorProps,
} from '@cloudscape-design/components/status-indicator';
import Popover from '@cloudscape-design/components/popover';

export interface ResourceStatusBadgeProps {
  status: string;
  awsStatus?: string;
  label?: string;
}

const STATUS_MAP: Record<string, { type: StatusIndicatorProps.Type; text: string }> = {
  AVAILABLE: { type: 'success', text: 'Available' },
  ACTIVE: { type: 'success', text: 'Active' },
  SUCCEEDED: { type: 'success', text: 'Succeeded' },
  FINISHED: { type: 'success', text: 'Finished' },
  SUCCESS: { type: 'success', text: 'Success' },
  HEALTHY: { type: 'success', text: 'Healthy' },
  PASS: { type: 'success', text: 'Passed' },
  PASSED: { type: 'success', text: 'Passed' },
  CREATING: { type: 'in-progress', text: 'Creating' },
  MODIFYING: { type: 'in-progress', text: 'Modifying' },
  DELETING: { type: 'in-progress', text: 'Deleting' },
  RUNNING: { type: 'in-progress', text: 'Running' },
  STARTED: { type: 'in-progress', text: 'Running' },
  WAITING_FOR_AWS: { type: 'in-progress', text: 'Waiting for AWS' },
  VALIDATING: { type: 'in-progress', text: 'Validating' },
  PENDING: { type: 'pending', text: 'Pending' },
  SUBMITTED: { type: 'pending', text: 'Submitted' },
  PICKED: { type: 'pending', text: 'Queued' },
  RETRY_WAIT: { type: 'pending', text: 'Retrying' },
  UNVERIFIED: { type: 'warning', text: 'Unverified' },
  PARTIALLY_FAILED: { type: 'warning', text: 'Partially failed' },
  DEGRADED: { type: 'warning', text: 'Degraded' },
  ATTENTION_REQUIRED: { type: 'warning', text: 'Attention required' },
  WARN: { type: 'warning', text: 'Warning' },
  BLOCKED: { type: 'warning', text: 'Blocked' },
  FAILED: { type: 'error', text: 'Failed' },
  ERROR: { type: 'error', text: 'Error' },
  DENIED: { type: 'error', text: 'Denied' },
  FAILURE: { type: 'error', text: 'Failure' },
  FAIL: { type: 'error', text: 'Failed' },
  CANCELLED: { type: 'stopped', text: 'Cancelled' },
  ABORTED: { type: 'stopped', text: 'Aborted' },
  DELETED: { type: 'stopped', text: 'Deleted' },
  INACTIVE: { type: 'stopped', text: 'Inactive' },
  DISABLED: { type: 'stopped', text: 'Disabled' },
  SKIPPED: { type: 'stopped', text: 'Skipped' },
  UNKNOWN: { type: 'info', text: 'Unknown' },
};

export const ResourceStatusBadge: React.FC<ResourceStatusBadgeProps> = ({
  status,
  awsStatus,
  label,
}) => {
  const normalized = status.toUpperCase();
  const mapped = STATUS_MAP[normalized] ?? { type: 'info' as const, text: status };
  const displayLabel = label ?? mapped.text;

  const indicator = (
    <StatusIndicator type={mapped.type}>{displayLabel}</StatusIndicator>
  );

  if (awsStatus && awsStatus.toUpperCase() !== normalized) {
    return (
      <Popover
        dismissButton={false}
        position="top"
        size="small"
        triggerType="text"
        content={`AWS reported status: ${awsStatus}`}
      >
        {indicator}
      </Popover>
    );
  }

  return indicator;
};
