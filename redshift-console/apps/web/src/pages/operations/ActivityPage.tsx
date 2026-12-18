import React, { useCallback, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';
import Container from '@cloudscape-design/components/container';
import Select from '@cloudscape-design/components/select';
import Spinner from '@cloudscape-design/components/spinner';
import type { Operation, OperationListParams } from '@redshift-console/api-client';
import {
  ErrorPanel,
  OperationProgress,
  ResourceStatusBadge,
  ResourceTable,
  buildAuditUrl,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey } from '../../hooks/useQueryKey';

const OPERATION_TYPE_OPTIONS = [
  { value: '', label: 'All operation types' },
  { value: 'PROVISION_REDSHIFT', label: 'Provision Redshift' },
  { value: 'IMPORT_S3', label: 'S3 import (COPY)' },
  { value: 'EXPORT_S3', label: 'S3 export (UNLOAD)' },
  { value: 'RESTORE_SNAPSHOT', label: 'Restore snapshot' },
  { value: 'DELETE_WORKGROUP', label: 'Delete workgroup' },
  { value: 'DELETE_NAMESPACE', label: 'Delete namespace' },
  { value: 'DATABASE_ADMIN', label: 'Database admin' },
  { value: 'CREATE_RDS_INTEGRATION', label: 'Create RDS integration' },
  { value: 'DELETE_RDS_INTEGRATION', label: 'Delete RDS integration' },
];

const OPERATION_STATUS_OPTIONS = [
  { value: 'PENDING', label: 'Pending' },
  { value: 'VALIDATING', label: 'Validating' },
  { value: 'RUNNING', label: 'Running' },
  { value: 'RETRY_WAIT', label: 'Retrying' },
  { value: 'WAITING_FOR_AWS', label: 'Waiting for AWS' },
  { value: 'SUCCEEDED', label: 'Succeeded' },
  { value: 'PARTIALLY_FAILED', label: 'Partially failed' },
  { value: 'FAILED', label: 'Failed' },
  { value: 'CANCELLED', label: 'Cancelled' },
];

export const ActivityPage: React.FC = () => {
  const { client, scope, auth, addNotification } = useConsole();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [cursorHistory, setCursorHistory] = useState<Array<string | undefined>>([]);

  const selectedId = searchParams.get('operationId') ?? undefined;
  const status = searchParams.get('status') ?? '';
  const type = searchParams.get('type') ?? '';
  const cursor = searchParams.get('cursor') ?? undefined;

  const listParams: OperationListParams = useMemo(
    () => ({
      limit: 25,
      cursor,
      status: status || undefined,
      type: type || undefined,
    }),
    [cursor, status, type],
  );

  const updateParams = useCallback(
    (updates: Record<string, string | undefined>, resetPagination = true) => {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        for (const [key, value] of Object.entries(updates)) {
          if (value) next.set(key, value);
          else next.delete(key);
        }
        if (resetPagination) {
          next.delete('cursor');
        }
        return next;
      });
      if (resetPagination) {
        setCursorHistory([]);
      }
    },
    [setSearchParams],
  );

  const listQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'operations', listParams),
    queryFn: ({ signal }) =>
      client.operations.list(scope!, listParams, { signal }),
    enabled: Boolean(scope),
  });

  const detailQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'operation', selectedId),
    queryFn: ({ signal }) => client.operations.get(scope!, selectedId!, { signal }),
    enabled: Boolean(scope && selectedId),
    refetchInterval: (q) => {
      const s = q.state.data?.data.status;
      return s && ['SUCCEEDED', 'FAILED', 'PARTIALLY_FAILED', 'CANCELLED'].includes(s)
        ? false
        : 4000;
    },
  });

  const retryMutation = useMutation({
    mutationFn: (id: string) => client.operations.retry(scope!, id),
    onSuccess: (res) => {
      addNotification({
        type: 'info',
        header: 'Operation retry queued',
        content: `Retrying operation ${res.data.operationId}.`,
      });
      void detailQuery.refetch();
      void listQuery.refetch();
    },
  });

  const handleSelectOp = (op: Operation) => {
    updateParams({ operationId: op.id }, false);
  };

  const handleClearSelection = () => {
    updateParams({ operationId: undefined }, false);
  };

  const handleGoToNextPage = () => {
    const nextCursor = listQuery.data?.meta.nextCursor;
    if (!nextCursor) return;
    setCursorHistory((prev) => [...prev, cursor]);
    updateParams({ cursor: nextCursor }, false);
  };

  const handleGoToPreviousPage = () => {
    setCursorHistory((prev) => {
      if (prev.length === 0) return prev;
      const previousCursor = prev[prev.length - 1];
      updateParams({ cursor: previousCursor }, false);
      return prev.slice(0, -1);
    });
  };

  const hasActiveFilters = Boolean(status || type);

  const openScopedAudit = (operationId?: string) => {
    navigate(
      buildAuditUrl(undefined, {
        accountId: scope?.accountId,
        region: scope?.region,
        resourceRef: operationId ? `operation:${operationId}` : undefined,
      }),
    );
  };

  return (
    <SpaceBetween size="l">
      {selectedId && detailQuery.isLoading && (
        <Container>
          <div role="status" aria-live="polite">
            <SpaceBetween direction="horizontal" size="xs" alignItems="center">
              <Spinner />
              <span>Loading operation {selectedId}...</span>
            </SpaceBetween>
          </div>
        </Container>
      )}

      {selectedId && Boolean(detailQuery.error) && (
        <ErrorPanel
          error={detailQuery.error}
          title={`Unable to load operation ${selectedId}`}
          onRetry={() => void detailQuery.refetch()}
          dismissible
          onDismiss={handleClearSelection}
        />
      )}

      {Boolean(retryMutation.error) && (
        <ErrorPanel
          error={retryMutation.error}
          title="Unable to retry operation"
          dismissible
          onDismiss={() => retryMutation.reset()}
        />
      )}

      {selectedId && detailQuery.data?.data && (
        <OperationProgress
          operation={detailQuery.data.data}
          onRetry={(id) => retryMutation.mutate(id)}
          onRefresh={() => void detailQuery.refetch()}
          onViewAuditLogs={(id) => openScopedAudit(id)}
          onClose={handleClearSelection}
          retrying={retryMutation.isPending}
          refreshing={detailQuery.isFetching}
        />
      )}

      <ResourceTable
        title="Activity History"
        description="Track asynchronous provisioning, COPY imports, UNLOAD exports, and snapshot operations."
        items={listQuery.data?.data ?? []}
        trackBy="id"
        loading={listQuery.isLoading}
        refreshing={listQuery.isFetching}
        error={listQuery.error}
        observedAt={listQuery.data?.meta.observedAt}
        statusFilter={status}
        onStatusFilterChange={(val) => updateParams({ status: val || undefined })}
        statusOptions={OPERATION_STATUS_OPTIONS}
        extraFilters={
          <SpaceBetween direction="horizontal" size="s">
            <div style={{ minWidth: 210 }}>
              <Select
                ariaLabel="Filter by operation type"
                selectedOption={
                  OPERATION_TYPE_OPTIONS.find((o) => o.value === type) ??
                  OPERATION_TYPE_OPTIONS[0]
                }
                options={OPERATION_TYPE_OPTIONS}
                onChange={({ detail }) =>
                  updateParams({ type: detail.selectedOption.value || undefined })
                }
              />
            </div>
            {hasActiveFilters && (
              <Button
                onClick={() => updateParams({ status: undefined, type: undefined })}
              >
                Clear filters
              </Button>
            )}
          </SpaceBetween>
        }
        actions={
          <Button onClick={() => openScopedAudit()}>View audit logs</Button>
        }
        hasPreviousPage={cursorHistory.length > 0}
        hasNextPage={Boolean(listQuery.data?.meta.nextCursor)}
        onPreviousPage={handleGoToPreviousPage}
        onNextPage={handleGoToNextPage}
        onRefresh={() => void listQuery.refetch()}
        columnDefinitions={[
          {
            id: 'type',
            header: 'Operation',
            cell: (op) => (
              <Button variant="inline-link" onClick={() => handleSelectOp(op)}>
                {op.type}
              </Button>
            ),
          },
          {
            id: 'id',
            header: 'Operation ID',
            cell: (op) => <code title={op.id}>{op.id}</code>,
          },
          { id: 'resource', header: 'Resource', cell: (op) => op.resourceName ?? '—' },
          {
            id: 'status',
            header: 'Status',
            cell: (op) => <ResourceStatusBadge status={op.status} />,
          },
          {
            id: 'step',
            header: 'Current step',
            cell: (op) => op.currentStep ?? '—',
          },
          {
            id: 'createdAt',
            header: 'Submitted',
            cell: (op) => new Date(op.createdAt).toLocaleString(),
          },
        ]}
        emptyTitle="No activity recorded"
        emptyDescription={
          hasActiveFilters
            ? 'No operations match your active status or operation type filters.'
            : 'Provisioning and data movement operations in this AWS scope will appear here.'
        }
        emptyActionLabel={hasActiveFilters ? 'Clear filters' : undefined}
        onEmptyAction={
          hasActiveFilters
            ? () => updateParams({ status: undefined, type: undefined })
            : undefined
        }
      />
    </SpaceBetween>
  );
};
