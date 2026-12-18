import React, { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';
import Modal from '@cloudscape-design/components/modal';
import Box from '@cloudscape-design/components/box';
import Alert from '@cloudscape-design/components/alert';
import type { RdsConnectionTestResult, RdsDatabase } from '@redshift-console/api-client';
import {
  ErrorPanel,
  ResourceSelector,
  ResourceStatusBadge,
  ResourceTable,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey } from '../../hooks/useQueryKey';
import { usePagedResource } from '../../hooks/usePagedResource';

export const RdsDatabasesPage: React.FC = () => {
  const { client, scope, auth } = useConsole();
  const [testTarget, setTestTarget] = useState<RdsDatabase | null>(null);
  const [workgroupName, setWorkgroupName] = useState('');
  const [secretArn, setSecretArn] = useState('');
  const [testResult, setTestResult] = useState<RdsConnectionTestResult>();

  const rdsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'rds-databases'),
    queryFn: ({ signal }) =>
      client.rds.listDatabases(scope!, undefined, { signal }),
    enabled: Boolean(scope),
  });

  const workgroupsQuery = usePagedResource(
    awsQueryKey(scope, auth?.user.id, 'workgroups-selector'),
    (params, signal) => client.redshift.listWorkgroups(scope!, params, { signal }),
    { enabled: Boolean(scope && testTarget) },
  );

  const secretsQuery = usePagedResource(
    awsQueryKey(scope, auth?.user.id, 'secrets'),
    (params, signal) => client.security.listSecrets(scope!, params, { signal }),
    { enabled: Boolean(scope && testTarget) },
  );

  const testMutation = useMutation({
    mutationFn: () =>
      client.rds.testConnection(scope!, {
        databaseId: testTarget!.id,
        secretArn,
        workgroupName,
      }),
    onSuccess: (res) => setTestResult(res.data),
  });

  return (
    <SpaceBetween size="l">
      <ResourceTable
        title="Amazon RDS Databases"
        description="Discover RDS PostgreSQL and MySQL databases eligible for Redshift federated queries."
        items={rdsQuery.data?.data ?? []}
        trackBy="id"
        loading={rdsQuery.isLoading}
        refreshing={rdsQuery.isFetching}
        error={rdsQuery.error}
        onRefresh={() => void rdsQuery.refetch()}
        columnDefinitions={[
          { id: 'id', header: 'DB identifier', cell: (d) => d.id },
          {
            id: 'engine',
            header: 'Engine',
            cell: (d) => `${d.engine} ${d.engineVersion}`,
          },
          {
            id: 'status',
            header: 'Status',
            cell: (d) => <ResourceStatusBadge status={d.status} />,
          },
          {
            id: 'endpoint',
            header: 'Endpoint',
            cell: (d) => <code>{`${d.endpoint}:${d.port}`}</code>,
          },
          {
            id: 'federated',
            header: 'Federated query',
            cell: (d) => (
              <ResourceStatusBadge
                status={d.federatedQuerySupported ? 'PASS' : 'WARN'}
                label={d.federatedQuerySupported ? 'Supported' : 'Unsupported'}
              />
            ),
          },
          {
            id: 'actions',
            header: 'Connectivity',
            cell: (d) => (
              <Button
                variant="inline-link"
                disabled={!d.federatedQuerySupported}
                onClick={() => {
                  setTestResult(undefined);
                  setTestTarget(d);
                }}
              >
                Check prerequisites
              </Button>
            ),
          },
        ]}
        emptyTitle="No RDS databases discovered"
        emptyDescription="RDS PostgreSQL and MySQL instances in the selected account and region appear here."
      />

      <Modal

        closeAriaLabel="Close dialog"
        visible={Boolean(testTarget)}
        onDismiss={() => setTestTarget(null)}
        header={`Check federated-query prerequisites for ${testTarget?.id ?? ''}`}
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setTestTarget(null)}>
                Close
              </Button>
              <Button
                variant="primary"
                loading={testMutation.isPending}
                disabled={!workgroupName || !secretArn}
                onClick={() => testMutation.mutate()}
              >
                Check prerequisites
              </Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          {Boolean(testMutation.error) && (
            <ErrorPanel error={testMutation.error} />
          )}
          {testResult && (
            <Alert
              type={testResult.prerequisitesMet ? 'info' : 'error'}
              header={
                testResult.prerequisitesMet
                  ? 'Prerequisites satisfied — credentials not verified'
                  : `Prerequisite check failed (${testResult.category ?? 'ERROR'})`
              }
            >
              {testResult.message}
            </Alert>
          )}
          <ResourceSelector
            label="Redshift workgroup"
            options={workgroupsQuery.items.map((wg) => ({
              value: wg.name,
              label: wg.name,
            }))}
            value={workgroupName}
            onChange={setWorkgroupName}
            pagination={workgroupsQuery.pagination}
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
        </SpaceBetween>
      </Modal>
    </SpaceBetween>
  );
};
