import React from 'react';
import Table, { type TableProps } from '@cloudscape-design/components/table';
import Header from '@cloudscape-design/components/header';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';
import Box from '@cloudscape-design/components/box';
import type { QueryCellValue, QueryResultPage } from '@redshift-console/api-client';
import { EmptyState } from './EmptyState';

export interface QueryResultsTableProps {
  result?: QueryResultPage;
  loading?: boolean;
  csvDownloadUrl?: string;
  hasNextPage?: boolean;
  hasPreviousPage?: boolean;
  onNextPage?: () => void;
  onPreviousPage?: () => void;
}

interface IndexedRow {
  __rowIndex: number;
  cells: QueryCellValue[];
}

export function formatQueryCell(value: QueryCellValue): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return String(value);
}

export const QueryResultsTable: React.FC<QueryResultsTableProps> = ({
  result,
  loading = false,
  csvDownloadUrl,
  hasNextPage = false,
  hasPreviousPage = false,
  onNextPage,
  onPreviousPage,
}) => {
  const columns: TableProps.ColumnDefinition<IndexedRow>[] = (
    result?.columns ?? []
  ).map((col, colIdx) => ({
    id: `${col.name}-${colIdx}`,
    header: (
      <span>
        {col.name}{' '}
        <Box variant="small" color="text-body-secondary" display="inline">
          ({col.type})
        </Box>
      </span>
    ),
    cell: (row) => {
      const val = row.cells[colIdx];
      if (val === null || val === undefined) {
        return (
          <Box color="text-body-secondary" fontSize="body-s" display="inline">
            NULL
          </Box>
        );
      }
      return (
        <span style={{ fontFamily: 'ui-monospace, SFMono-Regular, monospace' }}>
          {formatQueryCell(val)}
        </span>
      );
    },
  }));

  const rows: IndexedRow[] = (result?.rows ?? []).map((cells, idx) => ({
    __rowIndex: idx,
    cells,
  }));

  return (
    <Table
      variant="embedded"
      loading={loading}
      loadingText="Fetching query results..."
      items={rows}
      columnDefinitions={columns}
      trackBy="__rowIndex"
      header={
        <Header
          variant="h3"
          counter={result ? `(${result.rowCount} rows)` : undefined}
          description={
            result ? `Execution time: ${result.durationMs} ms` : undefined
          }
          actions={
            csvDownloadUrl && result ? (
              <Button
                iconName="download"
                href={csvDownloadUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                Download CSV
              </Button>
            ) : undefined
          }
        >
          Results
        </Header>
      }
      pagination={
        hasNextPage || hasPreviousPage ? (
          <SpaceBetween direction="horizontal" size="xs">
            <Button
              iconName="angle-left"
              disabled={!hasPreviousPage || loading}
              onClick={onPreviousPage}
            >
              Previous page
            </Button>
            <Button
              iconName="angle-right"
              iconAlign="right"
              disabled={!hasNextPage || loading}
              onClick={onNextPage}
            >
              Next page
            </Button>
          </SpaceBetween>
        ) : undefined
      }
      empty={
        <EmptyState
          title="No results to display"
          description="Run a SQL query to inspect rows here. Large integers and exact decimals are preserved without precision loss."
        />
      }
    />
  );
};
