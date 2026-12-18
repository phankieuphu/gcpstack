import React, { useState } from 'react';
import Container from '@cloudscape-design/components/container';
import Header from '@cloudscape-design/components/header';
import LineChart from '@cloudscape-design/components/line-chart';
import Table from '@cloudscape-design/components/table';
import Button from '@cloudscape-design/components/button';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import SpaceBetween from '@cloudscape-design/components/space-between';
import type { MetricSeries } from '@redshift-console/api-client';

export interface MetricChartProps {
  title: string;
  series: MetricSeries[];
  loading?: boolean;
  observedAt?: string;
  height?: number;
}

interface TabularMetricRow {
  id: string;
  seriesLabel: string;
  timestamp: string;
  valueDisplay: string;
}

export const MetricChart: React.FC<MetricChartProps> = ({
  title,
  series,
  loading = false,
  observedAt,
  height = 240,
}) => {
  const [showTableView, setShowTableView] = useState(false);

  const availableSeries = series.filter((s) => s.available);
  const unavailableSeries = series.filter((s) => !s.available);

  const chartSeries = availableSeries.map((s) => ({
    title: `${s.label} (${s.resourceName})`,
    type: 'line' as const,
    data: s.points
      .filter((p): p is { timestamp: string; value: number } => p.value !== null)
      .map((p) => ({
        x: new Date(p.timestamp),
        y: p.value,
      })),
  }));

  const tabularRows: TabularMetricRow[] = availableSeries.flatMap((s) =>
    s.points.map((p, idx) => ({
      id: `${s.id}-${idx}`,
      seriesLabel: `${s.label} (${s.resourceName})`,
      timestamp: new Date(p.timestamp).toLocaleString(),
      valueDisplay: p.value === null ? 'Unavailable' : `${p.value} ${s.unit}`,
    })),
  );

  const primaryUnit = availableSeries[0]?.unit ?? '';

  return (
    <Container
      header={
        <Header
          variant="h3"
          description={
            observedAt
              ? `Last observed: ${new Date(observedAt).toLocaleString()}`
              : undefined
          }
          actions={
            availableSeries.length > 0 ? (
              <Button
                variant="normal"
                onClick={() => setShowTableView((prev) => !prev)}
                // The accessible name must contain the visible label (WCAG 2.5.3).
                ariaLabel={`${showTableView ? 'Show chart' : 'Show data table'} for ${title}`}
              >
                {showTableView ? 'Show chart' : 'Show data table'}
              </Button>
            ) : undefined
          }
        >
          {title}
        </Header>
      }
    >
      <SpaceBetween size="s">
        {unavailableSeries.length > 0 && (
          <Alert type="info" header="Metrics unavailable">
            {unavailableSeries
              .map(
                (s) =>
                  `${s.label} (${s.resourceName}): ${s.unavailableReason ?? 'No CloudWatch telemetry reported yet. Missing values are not treated as zero.'}`,
              )
              .join(' ')}
          </Alert>
        )}

        {availableSeries.length === 0 && !loading ? (
          <Box textAlign="center" padding="l" color="text-body-secondary">
            Metric data is currently unavailable for the selected time range.
          </Box>
        ) : showTableView ? (
          <Table
            variant="embedded"
            items={tabularRows}
            trackBy="id"
            columnDefinitions={[
              {
                id: 'series',
                header: 'Metric series',
                cell: (item) => item.seriesLabel,
              },
              {
                id: 'timestamp',
                header: 'Timestamp',
                cell: (item) => item.timestamp,
              },
              {
                id: 'value',
                header: 'Value',
                cell: (item) => item.valueDisplay,
              },
            ]}
          />
        ) : (
          <LineChart
            statusType={loading ? 'loading' : 'finished'}
            loadingText="Loading metrics..."
            series={chartSeries}
            xScaleType="time"
            yTitle={primaryUnit}
            height={height}
            hideFilter={availableSeries.length <= 1}
            ariaLabel={`${title} line chart`}
            i18nStrings={{
              filterLabel: `Filter ${title} series`,
              filterPlaceholder: 'Filter series',
              filterSelectedAriaLabel: 'selected',
              legendAriaLabel: `${title} legend`,
              chartAriaRoleDescription: 'line chart',
              xAxisAriaRoleDescription: 'x axis',
              yAxisAriaRoleDescription: 'y axis',
            }}
            empty={
              <Box textAlign="center" color="inherit">
                No metric data points available.
              </Box>
            }
          />
        )}
      </SpaceBetween>
    </Container>
  );
};
