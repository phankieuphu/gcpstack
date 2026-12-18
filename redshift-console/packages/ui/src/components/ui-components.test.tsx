import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiClientError } from '@redshift-console/api-client';
import {
  DestructiveActionDialog,
  ErrorPanel,
  MetricChart,
  OperationProgress,
  PermissionGuard,
  QueryResultsTable,
  ResourceStatusBadge,
  ResourceTable,
  TagEditor,
  formatQueryCell,
} from '../index';

describe('Reusable UI components', () => {
  it('DestructiveActionDialog requires exact resource-name match before confirming', async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();

    render(
      <DestructiveActionDialog
        visible
        title="Delete namespace"
        resourceType="namespace"
        resourceName="analytics"
        allowFinalSnapshot
        impactSummary={['Deletes all schemas and tables.']}
        onDismiss={() => {}}
        onConfirm={onConfirm}
      />,
    );

    const confirmBtn = screen.getByRole('button', { name: 'Delete permanently' });
    expect(confirmBtn).toBeDisabled();

    const input = screen.getByLabelText('Confirm deletion of analytics');
    await user.type(input, 'analytic');
    expect(confirmBtn).toBeDisabled();
    expect(
      screen.getByText('Input must match "analytics" exactly.'),
    ).toBeInTheDocument();

    await user.type(input, 's');
    expect(confirmBtn).toBeEnabled();

    await user.click(confirmBtn);
    expect(onConfirm).toHaveBeenCalledWith({
      createFinalSnapshot: true,
      finalSnapshotName: 'analytics-final-snapshot',
    });
  });

  it('ErrorPanel renders 403 permission denied, 422 fieldErrors, and 429 throttling guidance', () => {
    const { rerender } = render(
      <ErrorPanel
        error={
          new ApiClientError({
            status: 403,
            code: 'FORBIDDEN',
            message: 'Missing redshift:provision permission',
            requestId: 'req-403',
          })
        }
      />,
    );
    expect(screen.getByText('Permission denied')).toBeInTheDocument();
    expect(screen.getByText(/req-403/)).toBeInTheDocument();

    rerender(
      <ErrorPanel
        error={
          new ApiClientError({
            status: 422,
            code: 'VALIDATION_FAILED',
            message: 'Invalid network settings',
            fieldErrors: [
              {
                field: 'network.subnetIds',
                code: 'SUBNET_VPC_MISMATCH',
                message: 'Select subnets in the chosen VPC.',
              },
            ],
          })
        }
      />,
    );
    expect(screen.getByText('Validation failed')).toBeInTheDocument();
    expect(screen.getByText(/network\.subnetIds/)).toBeInTheDocument();
    expect(
      screen.getByText(/Select subnets in the chosen VPC\./),
    ).toBeInTheDocument();

    rerender(
      <ErrorPanel
        error={
          new ApiClientError({
            status: 429,
            code: 'THROTTLED',
            message: 'Rate exceeded',
            retryable: true,
          })
        }
        onRetry={() => {}}
      />,
    );
    expect(screen.getByText('AWS API rate limit reached')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('PermissionGuard explains missing permissions or renders children when granted', () => {
    const { rerender } = render(
      <PermissionGuard
        requiredPermission="redshift:provision"
        grantedPermissions={['redshift:read']}
        actionDescription="provision a workgroup"
      >
        <button type="button">Provision</button>
      </PermissionGuard>,
    );

    expect(screen.queryByRole('button', { name: 'Provision' })).not.toBeInTheDocument();
    expect(screen.getByText(/Insufficient permissions/)).toBeInTheDocument();
    expect(screen.getByText(/redshift:provision/)).toBeInTheDocument();

    rerender(
      <PermissionGuard
        requiredPermission="redshift:provision"
        grantedPermissions={['redshift:provision']}
      >
        <button type="button">Provision</button>
      </PermissionGuard>,
    );
    expect(screen.getByRole('button', { name: 'Provision' })).toBeInTheDocument();
  });

  it('QueryResultsTable preserves large numeric strings, renders NULL, and exposes CSV download', () => {
    expect(formatQueryCell('9007199254740993123')).toBe('9007199254740993123');
    expect(formatQueryCell(null)).toBe('NULL');

    render(
      <QueryResultsTable
        csvDownloadUrl="/api/v1/accounts/acc-1/regions/us-east-1/queries/q-1/results.csv"
        result={{
          columns: [
            { name: 'id', type: 'BIGINT' },
            { name: 'amount', type: 'DECIMAL' },
            { name: 'notes', type: 'VARCHAR' },
          ],
          rows: [['9007199254740993123', '123456.7890', null]],
          rowCount: 1,
          durationMs: 125,
        }}
      />,
    );

    expect(screen.getByText('9007199254740993123')).toBeInTheDocument();
    expect(screen.getByText('123456.7890')).toBeInTheDocument();
    expect(screen.getByText('NULL')).toBeInTheDocument();
    expect(screen.getByText(/Execution time: 125 ms/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Download CSV/i })).toHaveAttribute(
      'href',
      '/api/v1/accounts/acc-1/regions/us-east-1/queries/q-1/results.csv',
    );
  });

  it('MetricChart handles unavailable metrics explicitly and toggles accessible tabular view', async () => {
    const user = userEvent.setup();
    render(
      <MetricChart
        title="RPU Utilization"
        series={[
          {
            id: 'rpu',
            label: 'Compute Capacity',
            unit: 'RPU',
            resourceName: 'analytics-wg',
            available: true,
            points: [
              { timestamp: '2026-12-01T10:00:00Z', value: 32 },
              { timestamp: '2026-12-01T10:05:00Z', value: null },
            ],
          },
          {
            id: 'storage',
            label: 'Storage Used',
            unit: 'GB',
            resourceName: 'analytics',
            available: false,
            unavailableReason: 'CloudWatch metric delayed',
            points: [],
          },
        ]}
      />,
    );

    expect(screen.getByText('Metrics unavailable')).toBeInTheDocument();
    expect(screen.getByText(/CloudWatch metric delayed/)).toBeInTheDocument();

    const toggleBtn = screen.getByRole('button', {
      name: /Show data table for RPU Utilization/i,
    });
    await user.click(toggleBtn);

    expect(screen.getByText('32 RPU')).toBeInTheDocument();
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
  });

  it('OperationProgress renders partial failures, step telemetry, audit navigation, and retry action', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const onViewAuditLogs = vi.fn();

    render(
      <OperationProgress
        operation={{
          id: 'op-42',
          type: 'PROVISION_REDSHIFT',
          status: 'PARTIALLY_FAILED',
          currentStep: 'CREATE_WORKGROUP',
          canRetry: true,
          canCancel: false,
          errorMessage: 'Subnet lacked available IP addresses.',
          completedResources: [{ type: 'NAMESPACE', name: 'analytics' }],
          steps: [
            {
              name: 'CREATE_NAMESPACE',
              status: 'SUCCEEDED',
              startedAt: '2026-12-01T10:00:00.000Z',
              finishedAt: '2026-12-01T10:00:02.500Z',
              awsRequestId: 'aws-req-01',
            },
            {
              name: 'CREATE_WORKGROUP',
              status: 'FAILED',
              attempts: 3,
            },
          ],
          createdAt: '2026-12-01T10:00:00Z',
        }}
        onRetry={onRetry}
        onViewAuditLogs={onViewAuditLogs}
      />,
    );

    expect(screen.getByText('Partially completed operation')).toBeInTheDocument();
    expect(screen.getByText('analytics')).toBeInTheDocument();
    expect(screen.getByText(/Duration: 2\.5 s/)).toBeInTheDocument();
    expect(screen.getByText(/AWS Request ID: aws-req-01/)).toBeInTheDocument();
    expect(screen.getByText(/Attempts: 3/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'View audit logs' }));
    expect(onViewAuditLogs).toHaveBeenCalledWith('op-42');
    await user.click(screen.getByRole('button', { name: 'Retry failed step' }));
    expect(onRetry).toHaveBeenCalledWith('op-42');
  });

  it('ResourceStatusBadge renders distinct verification outcomes and TagEditor flags reserved aws: prefix', () => {
    render(
      <div>
        <ResourceStatusBadge status="WAITING_FOR_AWS" />
        <ResourceStatusBadge status="PASSED" />
        <ResourceStatusBadge status="FAILED" />
        <ResourceStatusBadge status="BLOCKED" />
        <ResourceStatusBadge status="SKIPPED" />
        <TagEditor
          tags={[{ key: 'aws:cloudformation', value: 'bad' }]}
          onChange={() => {}}
        />
      </div>,
    );

    expect(screen.getByText('Waiting for AWS')).toBeInTheDocument();
    expect(screen.getByText('Passed')).toBeInTheDocument();
    expect(screen.getByText('Failed')).toBeInTheDocument();
    expect(screen.getByText('Blocked')).toBeInTheDocument();
    expect(screen.getByText('Skipped')).toBeInTheDocument();
    expect(
      screen.getByText('Keys cannot start with the reserved prefix "aws:"'),
    ).toBeInTheDocument();
  });

  it('ResourceTable supports search filtering, cursor pagination, and empty state actions', async () => {
    const user = userEvent.setup();
    const onSearchChange = vi.fn();
    const onNextPage = vi.fn();
    const onEmptyAction = vi.fn();

    const { rerender } = render(
      <ResourceTable
        title="Workgroups"
        items={[
          { name: 'analytics-wg', status: 'AVAILABLE' },
          { name: 'reporting-wg', status: 'AVAILABLE' },
        ]}
        trackBy="name"
        columnDefinitions={[
          { id: 'name', header: 'Name', cell: (item) => item.name },
          { id: 'status', header: 'Status', cell: (item) => item.status },
        ]}
        searchValue=""
        onSearchChange={onSearchChange}
        hasNextPage
        hasPreviousPage={false}
        onNextPage={onNextPage}
      />,
    );

    expect(screen.getByText('analytics-wg')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Filter Workgroups'), 'ana');
    expect(onSearchChange).toHaveBeenCalled();

    const nextBtn = screen.getByRole('button', { name: 'Next page' });
    expect(nextBtn).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Previous page' })).toBeDisabled();
    await user.click(nextBtn);
    expect(onNextPage).toHaveBeenCalledTimes(1);

    rerender(
      <ResourceTable
        title="Workgroups"
        items={[]}
        trackBy="name"
        columnDefinitions={[
          { id: 'name', header: 'Name', cell: (item: { name: string }) => item.name },
        ]}
        emptyTitle="No workgroups yet"
        emptyDescription="Provision a Serverless workgroup to begin."
        emptyActionLabel="Create workgroup"
        onEmptyAction={onEmptyAction}
      />,
    );

    expect(screen.getByText('No workgroups yet')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Create workgroup' }));
    expect(onEmptyAction).toHaveBeenCalledTimes(1);
  });
});
