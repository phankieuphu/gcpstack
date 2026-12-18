import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';
import Modal from '@cloudscape-design/components/modal';
import Box from '@cloudscape-design/components/box';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import type { RdsIntegration } from '@redshift-console/api-client';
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

export const RdsIntegrationsPage: React.FC = () => {
  const { client, scope, auth, addNotification } = useConsole();
  const queryClient = useQueryClient();

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [sourceArn, setSourceArn] = useState('');
  const [targetNamespaceName, setTargetNamespaceName] = useState('');
  const [secretArn, setSecretArn] = useState('');
  const [externalSchemaName, setExternalSchemaName] = useState('rds_federated');
  const [deleteTarget, setDeleteTarget] = useState<RdsIntegration | null>(null);

  const integrationsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'rds-integrations'),
    queryFn: ({ signal }) =>
      client.rds.listIntegrations(scope!, undefined, { signal }),
    enabled: Boolean(scope),
  });

  const databasesQuery = usePagedResource(
    awsQueryKey(scope, auth?.user.id, 'rds-databases'),
    (params, signal) => client.rds.listDatabases(scope!, params, { signal }),
    { enabled: Boolean(scope && createOpen) },
  );

  const namespacesQuery = usePagedResource(
    awsQueryKey(scope, auth?.user.id, 'namespaces-all'),
    (params, signal) => client.redshift.listNamespaces(scope!, params, { signal }),
    { enabled: Boolean(scope && createOpen) },
  );

  const secretsQuery = usePagedResource(
    awsQueryKey(scope, auth?.user.id, 'secrets'),
    (params, signal) => client.security.listSecrets(scope!, params, { signal }),
    { enabled: Boolean(scope && createOpen) },
  );

  const createMutation = useMutation({
    mutationFn: () =>
      client.rds.createIntegration(scope!, {
        name: name.trim(),
        sourceArn,
        targetNamespaceName,
        secretArn,
        externalSchemaName: externalSchemaName.trim(),
      }),
    onSuccess: (res) => {
      setCreateOpen(false);
      setName('');
      addNotification({
        type: 'success',
        header: 'Federated integration submitted',
        content: `Operation ${res.data.operationId} is configuring the RDS federated integration.`,
      });
      void queryClient.invalidateQueries({
        queryKey: awsQueryKey(scope, auth?.user.id, 'rds-integrations'),
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (integration: RdsIntegration) => {
      const conf = await client.confirmations.create(scope!, {
        action: 'DELETE_RDS_INTEGRATION',
        resourceType: 'RDS_INTEGRATION',
        resourceName: integration.id,
      });
      return client.rds.deleteIntegration(
        scope!,
        integration.id,
        conf.data.confirmationId,
      );
    },
    onSuccess: (_, integration) => {
      setDeleteTarget(null);
      addNotification({
        type: 'success',
        header: 'Integration removed',
        content: `Removed RDS integration "${integration.name}".`,
      });
      void queryClient.invalidateQueries({
        queryKey: awsQueryKey(scope, auth?.user.id, 'rds-integrations'),
      });
    },
  });

  return (
    <SpaceBetween size="l">
      <ResourceTable
        title="RDS Federated Query Integrations"
        description="Manage federated external schemas linking Amazon RDS databases to Redshift Serverless namespaces."
        items={integrationsQuery.data?.data ?? []}
        trackBy="id"
        loading={integrationsQuery.isLoading}
        refreshing={integrationsQuery.isFetching}
        error={integrationsQuery.error}
        onRefresh={() => void integrationsQuery.refetch()}
        actions={
          <Button variant="primary" onClick={() => setCreateOpen(true)}>
            Create integration
          </Button>
        }
        columnDefinitions={[
          { id: 'name', header: 'Name', cell: (i) => i.name },
          { id: 'source', header: 'Source RDS ARN', cell: (i) => <code>{i.sourceArn}</code> },
          { id: 'ns', header: 'Target namespace', cell: (i) => i.targetNamespaceName },
          {
            id: 'status',
            header: 'Status',
            cell: (i) => (
              <ResourceStatusBadge status={i.status} awsStatus={i.awsStatus} />
            ),
          },
          {
            id: 'actions',
            header: 'Actions',
            cell: (i) => (
              <Button variant="inline-link" onClick={() => setDeleteTarget(i)}>
                Remove
              </Button>
            ),
          },
        ]}
        emptyTitle="No RDS integrations configured"
        emptyDescription="Create a federated query integration to query RDS PostgreSQL or MySQL tables from Redshift."
        emptyActionLabel="Create integration"
        onEmptyAction={() => setCreateOpen(true)}
      />

      <Modal

        closeAriaLabel="Close dialog"
        visible={createOpen}
        onDismiss={() => setCreateOpen(false)}
        header="Create RDS federated integration"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setCreateOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={createMutation.isPending}
                disabled={
                  !name.trim() ||
                  !sourceArn ||
                  !targetNamespaceName ||
                  !secretArn ||
                  !externalSchemaName.trim()
                }
                onClick={() => createMutation.mutate()}
              >
                Create integration
              </Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          {Boolean(createMutation.error) && (
            <ErrorPanel error={createMutation.error} />
          )}
          <FormField label="Integration name">
            <Input
              value={name}
              placeholder="orders-postgres-federated"
              onChange={({ detail }) => setName(detail.value)}
            />
          </FormField>
          <ResourceSelector
            label="Source RDS database"
            options={databasesQuery.items
              .filter((d) => d.federatedQuerySupported)
              .map((d) => ({
                value: d.arn,
                label: `${d.id} (${d.engine})`,
                description: d.endpoint,
              }))}
            value={sourceArn}
            onChange={setSourceArn}
            pagination={databasesQuery.pagination}
          />
          <ResourceSelector
            label="Target Redshift namespace"
            options={namespacesQuery.items.map((ns) => ({
              value: ns.name,
              label: ns.name,
            }))}
            value={targetNamespaceName}
            onChange={setTargetNamespaceName}
            pagination={namespacesQuery.pagination}
          />
          <ResourceSelector
            label="Secrets Manager credential"
            options={secretsQuery.items.map((s) => ({
              value: s.arn,
              label: s.name,
              description: s.arn,
            }))}
            value={secretArn}
            onChange={setSecretArn}
            pagination={secretsQuery.pagination}
          />
          <FormField label="External schema name">
            <Input
              value={externalSchemaName}
              onChange={({ detail }) => setExternalSchemaName(detail.value)}
            />
          </FormField>
        </SpaceBetween>
      </Modal>

      {deleteTarget && (
        <DestructiveActionDialog
          visible
          title="Remove RDS integration"
          resourceType="RDS integration"
          resourceName={deleteTarget.name}
          loading={deleteMutation.isPending}
          impactSummary={[
            `Drops the federated integration "${deleteTarget.name}" from namespace "${deleteTarget.targetNamespaceName}".`,
          ]}
          onDismiss={() => setDeleteTarget(null)}
          onConfirm={() => deleteMutation.mutate(deleteTarget)}
        />
      )}
    </SpaceBetween>
  );
};
