import React, { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Header from '@cloudscape-design/components/header';
import Button from '@cloudscape-design/components/button';
import Container from '@cloudscape-design/components/container';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import Box from '@cloudscape-design/components/box';
import Alert from '@cloudscape-design/components/alert';
import Select from '@cloudscape-design/components/select';
import Table from '@cloudscape-design/components/table';
import { ErrorPanel, MetricChart } from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey } from '../../hooks/useQueryKey';

const PERIOD_OPTIONS = [
  { value: '300', label: '5-minute granularity' },
  { value: '900', label: '15-minute granularity' },
  { value: '3600', label: '1-hour granularity' },
];

export const MonitoringPage: React.FC = () => {
  const { client, scope, auth } = useConsole();
  const [periodSeconds, setPeriodSeconds] = useState(300);

  const metricsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'metrics', { periodSeconds }),
    queryFn: ({ signal }) =>
      client.monitoring.getMetrics(scope!, { periodSeconds }, { signal }),
    enabled: Boolean(scope),
  });

  const costQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'cost-estimates'),
    queryFn: ({ signal }) =>
      client.monitoring.getCostEstimates(scope!, { signal }),
    enabled: Boolean(scope),
  });

  const series = metricsQuery.data?.data.series ?? [];
  const cost = costQuery.data?.data;

  return (
    <SpaceBetween size="l">
      <Header
        variant="h1"
        description="Inspect Redshift Serverless RPU compute consumption, query throughput, and regional cost estimates."
        actions={
          <SpaceBetween direction="horizontal" size="xs">
            <Select
              inlineLabelText="Metric period"
              selectedOption={
                PERIOD_OPTIONS.find((p) => p.value === String(periodSeconds)) ??
                PERIOD_OPTIONS[0]
              }
              options={PERIOD_OPTIONS}
              onChange={({ detail }) =>
                setPeriodSeconds(Number(detail.selectedOption.value))
              }
            />
            <Button
              iconName="refresh"
              loading={metricsQuery.isFetching || costQuery.isFetching}
              onClick={() => {
                void metricsQuery.refetch();
                void costQuery.refetch();
              }}
            >
              Refresh
            </Button>
          </SpaceBetween>
        }
      >
        Monitoring & Cost Estimates
      </Header>

      {Boolean(metricsQuery.error || costQuery.error) && (
        <ErrorPanel
          error={metricsQuery.error ?? costQuery.error}
          onRetry={() => {
            void metricsQuery.refetch();
            void costQuery.refetch();
          }}
        />
      )}

      <MetricChart
        title="Serverless RPU & Query Utilization"
        series={series}
        loading={metricsQuery.isLoading}
        observedAt={metricsQuery.data?.meta.observedAt}
      />

      <Container
        header={
          <Header
            variant="h2"
            description={
              cost?.calculatedAt
                ? `Calculated at ${new Date(cost.calculatedAt).toLocaleString()}`
                : undefined
            }
          >
            Estimated Serverless Costs
          </Header>
        }
      >
        {!cost || !cost.available ? (
          <Alert type="info" header="Cost estimate unavailable">
            {cost?.unavailableReason ??
              'Cost estimates are not currently available for this account or region. Missing telemetry is never substituted with zero.'}
          </Alert>
        ) : (
          <SpaceBetween size="m">
            <ColumnLayout columns={2} variant="text-grid">
              <div>
                <Box variant="awsui-key-label">Estimated month-to-date</Box>
                <Box variant="awsui-value-large">
                  {cost.currency} {cost.estimatedMonthToDateAmount ?? 'Unavailable'}
                </Box>
              </div>
              <div>
                <Box variant="awsui-key-label">Projected monthly spend</Box>
                <Box variant="awsui-value-large">
                  {cost.currency} {cost.projectedMonthlyAmount ?? 'Unavailable'}
                </Box>
              </div>
            </ColumnLayout>

            {cost.assumptions.length > 0 && (
              <Box fontSize="body-s" color="text-body-secondary">
                Assumptions: {cost.assumptions.join(' · ')}
              </Box>
            )}

            <Table
              variant="embedded"
              items={cost.breakdown}
              trackBy="resourceName"
              columnDefinitions={[
                { id: 'res', header: 'Resource', cell: (b) => b.resourceName },
                { id: 'cat', header: 'Category', cell: (b) => b.category },
                { id: 'rpu', header: 'RPU-hours', cell: (b) => b.rpuHours ?? '—' },
                {
                  id: 'amt',
                  header: 'Estimated amount',
                  cell: (b) => `${cost.currency} ${b.amount}`,
                },
              ]}
            />
          </SpaceBetween>
        )}
      </Container>
    </SpaceBetween>
  );
};
