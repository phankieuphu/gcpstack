import React, { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';
import type { Operation } from '@redshift-console/api-client';
import {
  OperationProgress,
  ResourceStatusBadge,
  ResourceTable,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey, useTableUrlParams } from '../../hooks/useQueryKey';

export const ActivityPage: React.FC = () => {
  const { client, scope, auth, addNotification } = useConsole();
  const [searchParams, setSearchParams] = useSearchParams();
  const tableParams = useTableUrlParams('createdAt');
  const [selectedId, setSelectedId] = useState<string | undefined>(
    searchParams.get('operationId') ?? undefined,
  );

  const listQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'operations', tableParams.listParams),
    queryFn: ({ signal }) =>
      client.operations.list(scope!, tableParams.listParams, { signal }),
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
    setSelectedId(op.id);
    setSearchParams({ operationId: op.id });
  };

  return (
    <SpaceBetween size="l">
      {detailQuery.data?.data && (
        <OperationProgress
          operation={detailQuery.data.data}
          onRetry={(id) => retryMutation.mutate(id)}
          onRefresh={() => void detailQuery.refetch()}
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
        searchValue={tableParams.search}
        onSearchChange={tableParams.setSearch}
        statusFilter={tableParams.status}
        onStatusFilterChange={tableParams.setStatus}
        statusOptions={[
          { value: 'PENDING', label: 'Pending' },
          { value: 'RUNNING', label: 'Running' },
          { value: 'WAITING_FOR_AWS', label: 'Waiting for AWS' },
          { value: 'SUCCEEDED', label: 'Succeeded' },
          { value: 'PARTIALLY_FAILED', label: 'Partially failed' },
          { value: 'FAILED', label: 'Failed' },
        ]}
        hasPreviousPage={tableParams.hasPreviousPage}
        hasNextPage={Boolean(listQuery.data?.meta.nextCursor)}
        onPreviousPage={tableParams.goToPreviousPage}
        onNextPage={() => tableParams.goToNextPage(listQuery.data?.meta.nextCursor)}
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
        emptyDescription="Provisioning and data movement operations in this AWS scope will appear here."
      />
    </SpaceBetween>
  );
};
