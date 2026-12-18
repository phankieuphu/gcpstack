import React from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Header from '@cloudscape-design/components/header';
import Button from '@cloudscape-design/components/button';
import Container from '@cloudscape-design/components/container';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import Box from '@cloudscape-design/components/box';
import Link from '@cloudscape-design/components/link';
import {
  ErrorPanel,
  ResourceStatusBadge,
  ResourceTable,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey } from '../../hooks/useQueryKey';

export const RedshiftOverviewPage: React.FC = () => {
  const { client, scope, auth } = useConsole();
  const navigate = useNavigate();

  const namespacesQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'namespaces', { limit: 10 }),
    queryFn: ({ signal }) =>
      client.redshift.listNamespaces(scope!, { limit: 10 }, { signal }),
    enabled: Boolean(scope),
  });

  const workgroupsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'workgroups', { limit: 10 }),
    queryFn: ({ signal }) =>
      client.redshift.listWorkgroups(scope!, { limit: 10 }, { signal }),
    enabled: Boolean(scope),
  });

  const usageLimitsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'usage-limits'),
    queryFn: ({ signal }) =>
      client.redshift.listUsageLimits(scope!, undefined, { signal }),
    enabled: Boolean(scope),
  });

  const namespaces = namespacesQuery.data?.data ?? [];
  const workgroups = workgroupsQuery.data?.data ?? [];
  const usageLimits = usageLimitsQuery.data?.data ?? [];

  return (
    <SpaceBetween size="l">
      <Header
        variant="h1"
        description="Manage Amazon Redshift Serverless namespaces, workgroups, capacity, and usage limits."
        actions={
          <SpaceBetween direction="horizontal" size="xs">
            <Button onClick={() => navigate('/redshift/query-editor')}>
              SQL query editor
            </Button>
            <Button onClick={() => navigate('/redshift/import')}>
              Import from S3
            </Button>
            <Button
              variant="primary"
              onClick={() => navigate('/redshift/create')}
            >
              Provision workspace
            </Button>
          </SpaceBetween>
        }
      >
        Redshift Serverless Dashboard
      </Header>

      {Boolean(namespacesQuery.error || workgroupsQuery.error) && (
        <ErrorPanel
          error={namespacesQuery.error ?? workgroupsQuery.error}
          onRetry={() => {
            void namespacesQuery.refetch();
            void workgroupsQuery.refetch();
          }}
        />
      )}

      <Container header={<Header variant="h2">Inventory summary</Header>}>
        <ColumnLayout columns={3} variant="text-grid">
          <div>
            <Box variant="awsui-key-label">Namespaces</Box>
            <Box variant="awsui-value-large">{namespaces.length}</Box>
          </div>
          <div>
            <Box variant="awsui-key-label">Workgroups</Box>
            <Box variant="awsui-value-large">{workgroups.length}</Box>
          </div>
          <div>
            <Box variant="awsui-key-label">Configured usage limits</Box>
            <Box variant="awsui-value-large">{usageLimits.length}</Box>
          </div>
        </ColumnLayout>
      </Container>

      <ResourceTable
        title="Workgroups"
        items={workgroups}
        trackBy="name"
        loading={workgroupsQuery.isLoading}
        refreshing={workgroupsQuery.isFetching}
        observedAt={workgroupsQuery.data?.meta.observedAt}
        onRefresh={() => void workgroupsQuery.refetch()}
        actions={
          <Button onClick={() => navigate('/redshift/workgroups')}>
            View all workgroups
          </Button>
        }
        columnDefinitions={[
          {
            id: 'name',
            header: 'Workgroup name',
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
            cell: (wg) => wg.namespaceName,
          },
          {
            id: 'status',
            header: 'Status',
            cell: (wg) => (
              <ResourceStatusBadge status={wg.status} awsStatus={wg.awsStatus} />
            ),
          },
          {
            id: 'capacity',
            header: 'Capacity',
            cell: (wg) =>
              `${wg.baseCapacity}–${wg.maxCapacity ?? wg.baseCapacity} RPUs`,
          },
          {
            id: 'access',
            header: 'Connectivity',
            cell: (wg) => (wg.publiclyAccessible ? 'Public' : 'Private'),
          },
        ]}
        emptyTitle="No workgroups provisioned"
        emptyDescription="Use the guided provisioning wizard to launch your first private Redshift Serverless workgroup."
        emptyActionLabel="Provision Redshift Serverless"
        onEmptyAction={() => navigate('/redshift/create')}
      />
    </SpaceBetween>
  );
};
