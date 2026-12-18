import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Header from '@cloudscape-design/components/header';
import Button from '@cloudscape-design/components/button';
import Modal from '@cloudscape-design/components/modal';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import Tabs from '@cloudscape-design/components/tabs';
import type { RecoveryPoint, Snapshot } from '@redshift-console/api-client';
import {
  DestructiveActionDialog,
  ErrorPanel,
  ResourceSelector,
  ResourceStatusBadge,
  ResourceTable,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey } from '../../hooks/useQueryKey';
import { usePagedResource } from '../../hooks/usePagedResource';

export const SnapshotsPage: React.FC = () => {
  const { client, scope, auth, addNotification } = useConsole();
  const queryClient = useQueryClient();

  const [createOpen, setCreateOpen] = useState(false);
  const [snapshotName, setSnapshotName] = useState('');
  const [namespaceName, setNamespaceName] = useState('');
  const [retentionDays, setRetentionDays] = useState('30');
  const [deleteTarget, setDeleteTarget] = useState<Snapshot | null>(null);
  const [restoreSource, setRestoreSource] = useState<{
    sourceType: 'SNAPSHOT' | 'RECOVERY_POINT';
    sourceId: string;
  } | null>(null);
  const [restoreTargetNamespace, setRestoreTargetNamespace] = useState('');
  const [restoreWorkgroupName, setRestoreWorkgroupName] = useState('');
  const [restoreConfirmText, setRestoreConfirmText] = useState('');

  const namespacesQuery = usePagedResource(
    awsQueryKey(scope, auth?.user.id, 'namespaces-all'),
    (params, signal) => client.redshift.listNamespaces(scope!, params, { signal }),
    { enabled: Boolean(scope) },
  );

  const snapshotsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'snapshots'),
    queryFn: ({ signal }) =>
      client.redshift.listSnapshots(scope!, undefined, { signal }),
    enabled: Boolean(scope),
  });

  const recoveryPointsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'recovery-points'),
    queryFn: ({ signal }) =>
      client.redshift.listRecoveryPoints(scope!, undefined, { signal }),
    enabled: Boolean(scope),
  });

  const createMutation = useMutation({
    mutationFn: () =>
      client.redshift.createSnapshot(scope!, {
        name: snapshotName.trim(),
        namespaceName,
        retentionPeriodDays: retentionDays ? Number(retentionDays) : undefined,
      }),
    onSuccess: (res) => {
      setCreateOpen(false);
      setSnapshotName('');
      addNotification({
        type: 'success',
        header: 'Snapshot creation started',
        content: `Snapshot "${res.data.name}" is being created (status ${res.data.awsStatus}).`,
      });
      void queryClient.invalidateQueries({
        queryKey: awsQueryKey(scope, auth?.user.id, 'snapshots'),
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (snap: Snapshot) => {
      const conf = await client.confirmations.create(scope!, {
        action: 'DELETE_SNAPSHOT',
        resourceType: 'SNAPSHOT',
        resourceName: snap.name,
      });
      return client.redshift.deleteSnapshot(scope!, snap.id, conf.data.confirmationId);
    },
    onSuccess: (_, snap) => {
      setDeleteTarget(null);
      addNotification({
        type: 'success',
        header: 'Snapshot deleted',
        content: `Snapshot "${snap.name}" was permanently removed.`,
      });
      void queryClient.invalidateQueries({
        queryKey: awsQueryKey(scope, auth?.user.id, 'snapshots'),
      });
    },
  });

  const restoreMutation = useMutation({
    mutationFn: async () => {
      const targetNamespaceName = restoreTargetNamespace.trim();
      // Restoring replaces the namespace's data, so the backend requires a reviewed,
      // single-use RESTORE_NAMESPACE confirmation bound to the source and target.
      const conf = await client.confirmations.create(scope!, {
        action: 'RESTORE_NAMESPACE',
        resourceType: 'NAMESPACE',
        resourceName: targetNamespaceName,
        confirmationText: restoreConfirmText,
        sourceType: restoreSource!.sourceType,
        sourceId: restoreSource!.sourceId,
      });
      return client.redshift.startRestoration(
        scope!,
        {
          sourceType: restoreSource!.sourceType,
          sourceId: restoreSource!.sourceId,
          targetNamespaceName,
          workgroupName: restoreWorkgroupName.trim(),
        },
        conf.data.confirmationId,
      );
    },
    onSuccess: (res) => {
      setRestoreSource(null);
      setRestoreTargetNamespace('');
      setRestoreWorkgroupName('');
      setRestoreConfirmText('');
      addNotification({
        type: 'success',
        header: 'Restoration job started',
        content: `Operation ${res.data.operationId} is restoring data into "${restoreTargetNamespace}".`,
      });
    },
  });

  return (
    <SpaceBetween size="l">
      <Header
        variant="h1"
        description="Manage manual snapshots, automatic recovery points, and namespace restorations."
        actions={
          <Button variant="primary" onClick={() => setCreateOpen(true)}>
            Create snapshot
          </Button>
        }
      >
        Snapshots & Recovery Points
      </Header>

      <Tabs
        tabs={[
          {
            id: 'snapshots',
            label: 'Snapshots',
            content: (
              <ResourceTable
                title="Manual snapshots"
                items={snapshotsQuery.data?.data ?? []}
                trackBy="id"
                loading={snapshotsQuery.isLoading}
                refreshing={snapshotsQuery.isFetching}
                error={snapshotsQuery.error}
                onRefresh={() => void snapshotsQuery.refetch()}
                columnDefinitions={[
                  { id: 'name', header: 'Snapshot name', cell: (s) => s.name },
                  { id: 'ns', header: 'Namespace', cell: (s) => s.namespaceName },
                  {
                    id: 'status',
                    header: 'Status',
                    cell: (s) => (
                      <ResourceStatusBadge status={s.status} awsStatus={s.awsStatus} />
                    ),
                  },
                  {
                    id: 'size',
                    header: 'Size (MB)',
                    cell: (s) => s.totalBackupSizeInMegaBytes ?? '—',
                  },
                  {
                    id: 'createdAt',
                    header: 'Created',
                    cell: (s) => new Date(s.createdAt).toLocaleString(),
                  },
                  {
                    id: 'actions',
                    header: 'Actions',
                    cell: (s) => (
                      <SpaceBetween direction="horizontal" size="xs">
                        <Button
                          variant="inline-link"
                          onClick={() =>
                            setRestoreSource({
                              sourceType: 'SNAPSHOT',
                              sourceId: s.id,
                            })
                          }
                        >
                          Restore
                        </Button>
                        <Button
                          variant="inline-link"
                          onClick={() => setDeleteTarget(s)}
                        >
                          Delete
                        </Button>
                      </SpaceBetween>
                    ),
                  },
                ]}
                emptyTitle="No snapshots created"
                emptyDescription="Create a snapshot before destructive maintenance or to clone a namespace."
                emptyActionLabel="Create snapshot"
                onEmptyAction={() => setCreateOpen(true)}
              />
            ),
          },
          {
            id: 'recovery-points',
            label: 'Recovery points',
            content: (
              <ResourceTable<RecoveryPoint>
                title="Automatic recovery points"
                items={recoveryPointsQuery.data?.data ?? []}
                trackBy="id"
                loading={recoveryPointsQuery.isLoading}
                refreshing={recoveryPointsQuery.isFetching}
                error={recoveryPointsQuery.error}
                onRefresh={() => void recoveryPointsQuery.refetch()}
                columnDefinitions={[
                  { id: 'id', header: 'Recovery point ID', cell: (r) => r.id },
                  { id: 'ns', header: 'Namespace', cell: (r) => r.namespaceName },
                  {
                    id: 'size',
                    header: 'Size (MB)',
                    cell: (r) => r.totalSizeInMegaBytes ?? '—',
                  },
                  {
                    id: 'createdAt',
                    header: 'Captured',
                    cell: (r) => new Date(r.createdAt).toLocaleString(),
                  },
                  {
                    id: 'actions',
                    header: 'Actions',
                    cell: (r) => (
                      <Button
                        variant="inline-link"
                        onClick={() =>
                          setRestoreSource({
                            sourceType: 'RECOVERY_POINT',
                            sourceId: r.id,
                          })
                        }
                      >
                        Restore
                      </Button>
                    ),
                  },
                ]}
                emptyTitle="No recovery points available"
                emptyDescription="Redshift Serverless captures recovery points automatically every 30 minutes."
              />
            ),
          },
        ]}
      />

      <Modal

        closeAriaLabel="Close dialog"
        visible={createOpen}
        onDismiss={() => setCreateOpen(false)}
        header="Create snapshot"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setCreateOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={createMutation.isPending}
                disabled={!snapshotName.trim() || !namespaceName}
                onClick={() => createMutation.mutate()}
              >
                Create snapshot
              </Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          {Boolean(createMutation.error) && (
            <ErrorPanel error={createMutation.error} />
          )}
          <FormField label="Snapshot name">
            <Input
              value={snapshotName}
              placeholder="analytics-backup-2026"
              onChange={({ detail }) => setSnapshotName(detail.value)}
            />
          </FormField>
          <ResourceSelector
            label="Source namespace"
            options={namespacesQuery.items.map((n) => ({
              value: n.name,
              label: n.name,
            }))}
            value={namespaceName}
            onChange={setNamespaceName}
            pagination={namespacesQuery.pagination}
          />
          <FormField label="Retention period (days)">
            <Input
              type="number"
              value={retentionDays}
              onChange={({ detail }) => setRetentionDays(detail.value)}
            />
          </FormField>
        </SpaceBetween>
      </Modal>

      <Modal

        closeAriaLabel="Close dialog"
        visible={Boolean(restoreSource)}
        onDismiss={() => setRestoreSource(null)}
        header="Restore to namespace"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setRestoreSource(null)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={restoreMutation.isPending}
                disabled={
                  !restoreTargetNamespace.trim() ||
                  !restoreWorkgroupName.trim() ||
                  restoreConfirmText !== restoreTargetNamespace.trim()
                }
                onClick={() => restoreMutation.mutate()}
              >
                Start restoration
              </Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          {Boolean(restoreMutation.error) && (
            <ErrorPanel error={restoreMutation.error} />
          )}
          <FormField label="Target namespace name">
            <Input
              value={restoreTargetNamespace}
              placeholder="analytics-restored"
              onChange={({ detail }) => setRestoreTargetNamespace(detail.value)}
            />
          </FormField>
          <FormField
            label="Target workgroup name"
            description="An existing workgroup attached to the target namespace."
          >
            <Input
              value={restoreWorkgroupName}
              placeholder="analytics-workgroup"
              onChange={({ detail }) => setRestoreWorkgroupName(detail.value)}
            />
          </FormField>
          <Alert type="warning" header="Existing data will be replaced">
            All current data in the target namespace is replaced by the selected restore point.
            Changes made after that point are lost.
          </Alert>
          <FormField
            label={`Type the target namespace name to confirm`}
            constraintText="The name must match exactly."
          >
            <Input
              value={restoreConfirmText}
              ariaLabel="Confirm target namespace name"
              onChange={({ detail }) => setRestoreConfirmText(detail.value)}
            />
          </FormField>
        </SpaceBetween>
      </Modal>

      {deleteTarget && (
        <DestructiveActionDialog
          visible
          title="Delete snapshot"
          resourceType="snapshot"
          resourceName={deleteTarget.name}
          loading={deleteMutation.isPending}
          impactSummary={[
            `Permanently removes snapshot "${deleteTarget.name}".`,
          ]}
          onDismiss={() => setDeleteTarget(null)}
          onConfirm={() => deleteMutation.mutate(deleteTarget)}
        />
      )}
    </SpaceBetween>
  );
};
