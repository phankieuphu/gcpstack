import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';
import Link from '@cloudscape-design/components/link';
import type { Namespace } from '@redshift-console/api-client';
import {
  DestructiveActionDialog,
  PermissionGuard,
  ResourceStatusBadge,
  ResourceTable,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey, useTableUrlParams } from '../../hooks/useQueryKey';

export const NamespacesPage: React.FC = () => {
  const { client, scope, auth, effectivePermissions, addNotification } =
    useConsole();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const tableParams = useTableUrlParams('name');
  const [selected, setSelected] = useState<Namespace[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<Namespace | null>(null);
  const [deleteError, setDeleteError] = useState<string>();

  const query = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'namespaces', tableParams.listParams),
    queryFn: ({ signal }) =>
      client.redshift.listNamespaces(scope!, tableParams.listParams, { signal }),
    enabled: Boolean(scope),
  });

  const deleteMutation = useMutation({
    mutationFn: async (opts: {
      namespace: Namespace;
      createFinalSnapshot: boolean;
      finalSnapshotName?: string;
    }) => {
      const conf = await client.confirmations.create(scope!, {
        action: 'DELETE_NAMESPACE',
        resourceType: 'NAMESPACE',
        resourceName: opts.namespace.name,
        createFinalSnapshot: opts.createFinalSnapshot,
        finalSnapshotName: opts.finalSnapshotName,
      });
      return client.redshift.deleteNamespace(
        scope!,
        opts.namespace.name,
        conf.data.confirmationId,
      );
    },
    onSuccess: (_, vars) => {
      setDeleteTarget(null);
      setDeleteError(undefined);
      setSelected([]);
      addNotification({
        type: 'success',
        header: 'Namespace deletion initiated',
        content: `Deletion of namespace "${vars.namespace.name}" was confirmed and audited.`,
      });
      void queryClient.invalidateQueries({
        queryKey: ['aws', scope?.accountId, scope?.region],
      });
    },
    onError: (err) => {
      setDeleteError(err instanceof Error ? err.message : 'Deletion failed');
    },
  });

  return (
    <SpaceBetween size="l">
      <ResourceTable
        title="Namespaces"
        description="Storage and database catalog namespaces in the selected account and region."
        items={query.data?.data ?? []}
        trackBy="name"
        loading={query.isLoading}
        refreshing={query.isFetching}
        error={query.error}
        observedAt={query.data?.meta.observedAt}
        inventoryTruncated={query.data?.meta.inventoryTruncated}
        searchValue={tableParams.search}
        onSearchChange={tableParams.setSearch}
        searchPlaceholder="Filter namespaces by name"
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
                onClick={() => {
                  setDeleteError(undefined);
                  setDeleteTarget(selected[0] ?? null);
                }}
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
                Create namespace
              </Button>
            </PermissionGuard>
          </SpaceBetween>
        }
        columnDefinitions={[
          {
            id: 'name',
            header: 'Namespace name',
            sortingField: 'name',
            cell: (ns) => (
              <Link
                href={`/redshift/namespaces/${encodeURIComponent(ns.name)}`}
                onFollow={(e) => {
                  e.preventDefault();
                  navigate(`/redshift/namespaces/${encodeURIComponent(ns.name)}`);
                }}
              >
                {ns.name}
              </Link>
            ),
          },
          {
            id: 'databaseName',
            header: 'Database',
            cell: (ns) => ns.databaseName,
          },
          {
            id: 'status',
            header: 'Status',
            sortingField: 'status',
            cell: (ns) => (
              <ResourceStatusBadge status={ns.status} awsStatus={ns.awsStatus} />
            ),
          },
          {
            id: 'encryption',
            header: 'Encryption',
            cell: (ns) => ns.encryptionMode ?? (ns.kmsKeyId ? 'CUSTOMER_MANAGED' : 'AWS_MANAGED'),
          },
          {
            id: 'roles',
            header: 'IAM roles',
            cell: (ns) => ns.iamRoles.length,
          },
          {
            id: 'createdAt',
            header: 'Created',
            sortingField: 'createdAt',
            cell: (ns) => new Date(ns.createdAt).toLocaleString(),
          },
        ]}
        emptyTitle="No namespaces found"
        emptyDescription="Create a Redshift Serverless namespace using the guided provisioning wizard."
        emptyActionLabel="Create namespace"
        onEmptyAction={() => navigate('/redshift/create')}
      />

      {deleteTarget && (
        <DestructiveActionDialog
          visible
          title="Delete Redshift Serverless namespace"
          resourceType="namespace"
          resourceName={deleteTarget.name}
          allowFinalSnapshot
          loading={deleteMutation.isPending}
          errorMessage={deleteError}
          impactSummary={[
            `All schemas and tables in database "${deleteTarget.databaseName}" will be permanently removed.`,
            'Dependent workgroups must be deleted before the namespace can be removed.',
            'Audit records and operation history are retained.',
          ]}
          onDismiss={() => setDeleteTarget(null)}
          onConfirm={(opts) =>
            deleteMutation.mutate({
              namespace: deleteTarget,
              ...opts,
            })
          }
        />
      )}
    </SpaceBetween>
  );
};
