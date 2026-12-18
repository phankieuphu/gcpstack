import React from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Header from '@cloudscape-design/components/header';
import Button from '@cloudscape-design/components/button';
import Container from '@cloudscape-design/components/container';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import Box from '@cloudscape-design/components/box';
import Alert from '@cloudscape-design/components/alert';
import Spinner from '@cloudscape-design/components/spinner';
import Link from '@cloudscape-design/components/link';
import {
  EmptyState,
  ErrorPanel,
  PermissionGuard,
  ResourceStatusBadge,
  ResourceTable,
} from '@redshift-console/ui';
import { useConsole } from '../contexts/ConsoleContext';
import { awsQueryKey } from '../hooks/useQueryKey';

export const DashboardPage: React.FC = () => {
  const { client, scope, auth, effectivePermissions } = useConsole();
  const navigate = useNavigate();

  const dashboardQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'dashboard'),
    queryFn: ({ signal }) => client.redshift.getDashboard(scope!, { signal }),
    enabled: Boolean(scope),
  });

  const summary = dashboardQuery.data?.data;

  return (
    <SpaceBetween size="l">
      <Header
        variant="h1"
        description={
          scope
            ? `Overview for region ${scope.region}`
            : 'Select an AWS account and region'
        }
        actions={
          <SpaceBetween direction="horizontal" size="xs">
            <Button
              iconName="refresh"
              loading={dashboardQuery.isFetching}
              onClick={() => void dashboardQuery.refetch()}
            >
              Refresh
            </Button>
            <Button onClick={() => navigate('/redshift/query-editor')}>
              Open SQL editor
            </Button>
            <PermissionGuard
              requiredPermission="redshift:provision"
              grantedPermissions={effectivePermissions}
              mode="hide"
            >
              <Button
                variant="primary"
                onClick={() => navigate('/redshift/create')}
              >
                Create Redshift Serverless
              </Button>
            </PermissionGuard>
          </SpaceBetween>
        }
      >
        Resource Overview
      </Header>

      {Boolean(dashboardQuery.error) && (
        <ErrorPanel
          error={dashboardQuery.error}
          onRetry={() => void dashboardQuery.refetch()}
        />
      )}

      {dashboardQuery.isLoading ? (
        <Container>
          <SpaceBetween direction="horizontal" size="xs" alignItems="center">
            <Spinner />
            <span>Loading AWS account summary...</span>
          </SpaceBetween>
        </Container>
      ) : !summary ? (
        <Container>
          <EmptyState
            title="No dashboard summary available"
            description="Provision a Redshift Serverless environment or verify your AWS connection."
            actionLabel="Start provisioning wizard"
            onAction={() => navigate('/redshift/create')}
          />
        </Container>
      ) : (
        <>
          {summary.alerts.map((alert) => (
            <Alert key={alert.id} type={alert.severity} header={alert.title}>
              {alert.message}
            </Alert>
          ))}

          <Container header={<Header variant="h2">Key metrics</Header>}>
            <ColumnLayout columns={4} variant="text-grid">
              <div>
                <Box variant="awsui-key-label">Namespaces</Box>
                <Box variant="awsui-value-large">
                  <Link
                    onFollow={(e) => {
                      e.preventDefault();
                      navigate('/redshift/namespaces');
                    }}
                    href="/redshift/namespaces"
                  >
                    {summary.namespaceCount}
                    {summary.inventoryTruncated ? '+' : ''}
                  </Link>
                </Box>
              </div>
              <div>
                <Box variant="awsui-key-label">Workgroups</Box>
                <Box variant="awsui-value-large">
                  <Link
                    onFollow={(e) => {
                      e.preventDefault();
                      navigate('/redshift/workgroups');
                    }}
                    href="/redshift/workgroups"
                  >
                    {summary.workgroupCount}
                    {summary.inventoryTruncated ? '+' : ''}
                  </Link>
                </Box>
              </div>
              <div>
                <Box variant="awsui-key-label">Total base capacity</Box>
                <Box variant="awsui-value-large">
                  {summary.totalBaseCapacityRpu} RPUs
                </Box>
              </div>
              <div>
                <Box variant="awsui-key-label">Environment health</Box>
                <Box padding={{ top: 'xs' }}>
                  <ResourceStatusBadge status={summary.healthStatus} />
                </Box>
              </div>
            </ColumnLayout>
          </Container>

          <Container header={<Header variant="h2">Estimated monthly spend</Header>}>
            {summary.estimatedMonthlyCost &&
            !summary.estimatedMonthlyCost.unavailableReason ? (
              <Box variant="awsui-value-large">
                {summary.estimatedMonthlyCost.currency}{' '}
                {summary.estimatedMonthlyCost.amount}
              </Box>
            ) : (
              <Box color="text-body-secondary">
                {summary.estimatedMonthlyCost?.unavailableReason ??
                  'Cost estimate unavailable for this region. Missing data is not shown as zero.'}
              </Box>
            )}
          </Container>

          <ResourceTable
            title="Recent operations"
            items={summary.recentOperations}
            trackBy="id"
            observedAt={dashboardQuery.data?.meta.observedAt}
            refreshing={dashboardQuery.isFetching}
            onRefresh={() => void dashboardQuery.refetch()}
            columnDefinitions={[
              {
                id: 'type',
                header: 'Operation',
                cell: (op) => (
                  <Link
                    href={`/activity?operationId=${op.id}`}
                    onFollow={(e) => {
                      e.preventDefault();
                      navigate(`/activity?operationId=${op.id}`);
                    }}
                  >
                    {op.type}
                  </Link>
                ),
              },
              {
                id: 'resource',
                header: 'Resource',
                cell: (op) => op.resourceName ?? '—',
              },
              {
                id: 'status',
                header: 'Status',
                cell: (op) => <ResourceStatusBadge status={op.status} />,
              },
              {
                id: 'createdAt',
                header: 'Submitted',
                cell: (op) => new Date(op.createdAt).toLocaleString(),
              },
            ]}
            emptyTitle="No recent operations"
            emptyDescription="Provisioning, import, export, and snapshot operations appear here."
          />
        </>
      )}
    </SpaceBetween>
  );
};
