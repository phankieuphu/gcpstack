import React from 'react';
import { useQuery } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import {
  PermissionGuard,
  ResourceStatusBadge,
  ResourceTable,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey, useTableUrlParams } from '../../hooks/useQueryKey';

export const AuditLogsPage: React.FC = () => {
  const { client, scope, auth, effectivePermissions } = useConsole();
  const tableParams = useTableUrlParams('createdAt');

  const auditQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'audit-logs', tableParams.listParams),
    queryFn: ({ signal }) =>
      client.audit.listLogs(scope!, tableParams.listParams, { signal }),
    enabled: Boolean(scope),
  });

  return (
    <SpaceBetween size="l">
      <PermissionGuard
        requiredPermission={['audit:read', 'admin:*']}
        grantedPermissions={effectivePermissions}
        actionDescription="inspect security and operational audit records"
      >
        <ResourceTable
          title="Audit Logs"
          description="Append-only record of authenticated mutations, destructive confirmations, and authorization outcomes."
          items={auditQuery.data?.data ?? []}
          trackBy="id"
          loading={auditQuery.isLoading}
          refreshing={auditQuery.isFetching}
          error={auditQuery.error}
          searchValue={tableParams.search}
          onSearchChange={tableParams.setSearch}
          searchPlaceholder="Filter by action, actor, or resource"
          statusFilter={tableParams.status}
          onStatusFilterChange={tableParams.setStatus}
          statusOptions={[
            { value: 'SUCCESS', label: 'Success' },
            { value: 'DENIED', label: 'Denied' },
            { value: 'FAILURE', label: 'Failure' },
          ]}
          hasPreviousPage={tableParams.hasPreviousPage}
          hasNextPage={Boolean(auditQuery.data?.meta.nextCursor)}
          onPreviousPage={tableParams.goToPreviousPage}
          onNextPage={() => tableParams.goToNextPage(auditQuery.data?.meta.nextCursor)}
          onRefresh={() => void auditQuery.refetch()}
          columnDefinitions={[
            {
              id: 'createdAt',
              header: 'Timestamp (UTC)',
              cell: (e) => new Date(e.createdAt).toISOString(),
            },
            {
              id: 'actor',
              header: 'Actor',
              cell: (e) => e.actorEmail ?? e.actorId,
            },
            { id: 'action', header: 'Action', cell: (e) => <code>{e.action}</code> },
            {
              id: 'resource',
              header: 'Resource reference',
              cell: (e) => <code>{e.resourceRef}</code>,
            },
            {
              id: 'outcome',
              header: 'Outcome',
              cell: (e) => <ResourceStatusBadge status={e.outcome} />,
            },
            {
              id: 'requestId',
              header: 'Request ID',
              cell: (e) => (e.requestId ? <code>{e.requestId}</code> : '—'),
            },
          ]}
          emptyTitle="No audit events found"
          emptyDescription="No audit events match your current filters."
        />
      </PermissionGuard>
    </SpaceBetween>
  );
};
