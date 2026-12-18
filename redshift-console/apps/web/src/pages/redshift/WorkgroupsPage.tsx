import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';
import Link from '@cloudscape-design/components/link';
import type { Workgroup } from '@redshift-console/api-client';
import {
  DestructiveActionDialog,
  PermissionGuard,
  ResourceStatusBadge,
  ResourceTable,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey, useTableUrlParams } from '../../hooks/useQueryKey';

export const WorkgroupsPage: React.FC = () => {
  const { client, scope, auth, effectivePermissions, addNotification } =
    useConsole();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const tableParams = useTableUrlParams('name');
  const [selected, setSelected] = useState<Workgroup[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<Workgroup | null>(null);

  const query = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'workgroups', tableParams.listParams),
    queryFn: ({ signal }) =>
      client.redshift.listWorkgroups(scope!, tableParams.listParams, { signal }),
    enabled: Boolean(scope),
  });

  const deleteMutation = useMutation({
    mutationFn: async (wg: Workgroup) => {
      const conf = await client.confirmations.create(scope!, {
        action: 'DELETE_WORKGROUP',
        resourceType: 'WORKGROUP',
        resourceName: wg.name,
      });
      return client.redshift.deleteWorkgroup(scope!, wg.name, conf.data.confirmationId);
    },
    onSuccess: (_, wg) => {
      setDeleteTarget(null);
      setSelected([]);
      addNotification({
        type: 'success',
        header: 'Workgroup deletion started',
        content: `Workgroup "${wg.name}" has been queued for deletion.`,
      });
      void queryClient.invalidateQueries({
        queryKey: ['aws', scope?.accountId, scope?.region],
      });
    },
  });

  return (
    <SpaceBetween size="l">
      <ResourceTable
        title="Workgroups"
        description="Compute workgroups with RPU scaling and VPC network configuration."
        items={query.data?.data ?? []}
        trackBy="name"
        loading={query.isLoading}
        refreshing={query.isFetching}
        error={query.error}
        observedAt={query.data?.meta.observedAt}
        inventoryTruncated={query.data?.meta.inventoryTruncated}
        searchValue={tableParams.search}
        onSearchChange={tableParams.setSearch}
        searchPlaceholder="Filter workgroups by name"
        statusFilter={tableParams.status}
        onStatusFilterChange={tableParams.setStatus}
        statusOptions={[
          { value: 'AVAILABLE', label: 'Available' },
          { value: 'CREATING', label: 'Creating' },
          { value: 'MODIFYING', label: 'Modifying' },
          { value: 'DELETING', label: 'Deleting' },
        ]}
        sortField={tableParams.sort}
        sortDescending={tableParams.sortDescending}
        onSortChange={tableParams.setSort}
        hasPreviousPage={tableParams.hasPreviousPage}
        hasNextPage={Boolean(query.data?.meta.nextCursor)}
        onPreviousPage={tableParams.goToPreviousPage}
        onNextPage={() => tableParams.goToNextPage(query.data?.meta.nextCursor)}
        onRefresh={() => void query.refetch()}
        selectionType="single"
        selectedItems={selected}
        onSelectionChange={setSelected}
        actions={
          <SpaceBetween direction="horizontal" size="xs">
            <PermissionGuard
              requiredPermission="redshift:delete"
              grantedPermissions={effectivePermissions}
              mode="hide"
            >
              <Button
                disabled={selected.length !== 1}
                onClick={() => setDeleteTarget(selected[0] ?? null)}
              >
                Delete
              </Button>
            </PermissionGuard>
            <PermissionGuard
              requiredPermission="redshift:provision"
              grantedPermissions={effectivePermissions}
              mode="hide"
            >
              <Button
                variant="primary"
                onClick={() => navigate('/redshift/create')}
              >
                Create workgroup
              </Button>
            </PermissionGuard>
          </SpaceBetween>
        }
        columnDefinitions={[
          {
            id: 'name',
            header: 'Workgroup name',
            sortingField: 'name',
            cell: (wg) => (
              <Link
                href={`/redshift/workgroups/${encodeURIComponent(wg.name)}`}
                onFollow={(e) => {
                  e.preventDefault();
                  navigate(`/redshift/workgroups/${encodeURIComponent(wg.name)}`);
                }}
              >
                {wg.name}
              </Link>
            ),
          },
          {
            id: 'namespace',
            header: 'Namespace',
            cell: (wg) => (
              <Link
                href={`/redshift/namespaces/${encodeURIComponent(wg.namespaceName)}`}
                onFollow={(e) => {
                  e.preventDefault();
                  navigate(
                    `/redshift/namespaces/${encodeURIComponent(wg.namespaceName)}`,
                  );
                }}
              >
                {wg.namespaceName}
              </Link>
            ),
          },
          {
            id: 'status',
            header: 'Status',
            sortingField: 'status',
            cell: (wg) => (
              <ResourceStatusBadge status={wg.status} awsStatus={wg.awsStatus} />
            ),
          },
          {
            id: 'baseCapacity',
            header: 'Base / Max RPUs',
            sortingField: 'baseCapacity',
            cell: (wg) =>
              `${wg.baseCapacity} / ${wg.maxCapacity ?? wg.baseCapacity}`,
          },
          {
            id: 'public',
            header: 'Connectivity',
            cell: (wg) => (wg.publiclyAccessible ? 'Public' : 'Private'),
          },
          {
            id: 'createdAt',
            header: 'Created',
            sortingField: 'createdAt',
            cell: (wg) => new Date(wg.createdAt).toLocaleString(),
          },
        ]}
        emptyTitle="No workgroups found"
        emptyDescription="Provision a new Redshift Serverless workgroup to execute SQL queries."
        emptyActionLabel="Create workgroup"
        onEmptyAction={() => navigate('/redshift/create')}
      />

      {deleteTarget && (
        <DestructiveActionDialog
          visible
          title="Delete workgroup"
          resourceType="workgroup"
          resourceName={deleteTarget.name}
          loading={deleteMutation.isPending}
          errorMessage={
            deleteMutation.error instanceof Error
              ? deleteMutation.error.message
              : undefined
          }
          impactSummary={[
            `Terminates active queries and removes the endpoint for "${deleteTarget.name}".`,
            `Underlying namespace "${deleteTarget.namespaceName}" data is preserved.`,
          ]}
          onDismiss={() => setDeleteTarget(null)}
          onConfirm={() => deleteMutation.mutate(deleteTarget)}
        />
      )}
    </SpaceBetween>
  );
};
