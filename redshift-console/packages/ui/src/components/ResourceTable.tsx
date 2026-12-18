import React from 'react';
import Alert from '@cloudscape-design/components/alert';
import Table, { type TableProps } from '@cloudscape-design/components/table';
import Header from '@cloudscape-design/components/header';
import TextFilter from '@cloudscape-design/components/text-filter';
import Select from '@cloudscape-design/components/select';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';
import StatusIndicator from '@cloudscape-design/components/status-indicator';
import { EmptyState } from './EmptyState';
import { ErrorPanel } from './ErrorPanel';

export interface ResourceTableProps<T> {
  title: string;
  description?: string;
  items: T[];
  columnDefinitions: ReadonlyArray<TableProps.ColumnDefinition<T>>;
  trackBy: TableProps.TrackBy<T>;
  loading?: boolean;
  refreshing?: boolean;
  error?: unknown;
  observedAt?: string;
  /** Set from `meta.inventoryTruncated`: the server only scanned part of the AWS inventory. */
  inventoryTruncated?: boolean;
  searchValue?: string;
  onSearchChange?: (value: string) => void;
  searchPlaceholder?: string;
  statusFilter?: string;
  statusOptions?: Array<{ value: string; label: string }>;
  onStatusFilterChange?: (status: string) => void;
  statusFilterAriaLabel?: string;
  allStatusesLabel?: string;
  sortField?: string;
  sortDescending?: boolean;
  onSortChange?: (field: string, descending: boolean) => void;
  hasNextPage?: boolean;
  hasPreviousPage?: boolean;
  onNextPage?: () => void;
  onPreviousPage?: () => void;
  onRefresh?: () => void;
  extraFilters?: React.ReactNode;
  actions?: React.ReactNode;
  selectionType?: 'single' | 'multi';
  selectedItems?: T[];
  onSelectionChange?: (items: T[]) => void;
  emptyTitle?: string;
  emptyDescription?: string;
  emptyActionLabel?: string;
  onEmptyAction?: () => void;
  variant?: TableProps.Variant;
}

export function ResourceTable<T>({
  title,
  description,
  items,
  columnDefinitions,
  trackBy,
  loading = false,
  refreshing = false,
  error,
  observedAt,
  inventoryTruncated,
  searchValue = '',
  onSearchChange,
  searchPlaceholder = 'Find resources',
  statusFilter = '',
  statusOptions,
  onStatusFilterChange,
  statusFilterAriaLabel = 'Filter by status',
  allStatusesLabel = 'All statuses',
  sortField,
  sortDescending = false,
  onSortChange,
  hasNextPage = false,
  hasPreviousPage = false,
  onNextPage,
  onPreviousPage,
  onRefresh,
  extraFilters,
  actions,
  selectionType,
  selectedItems,
  onSelectionChange,
  emptyTitle = 'No resources found',
  emptyDescription = 'No matching resources exist in the selected AWS account and region.',
  emptyActionLabel,
  onEmptyAction,
  variant = 'container',
}: ResourceTableProps<T>) {
  const sortingColumn = sortField
    ? columnDefinitions.find((c) => c.sortingField === sortField)
    : undefined;

  return (
    <SpaceBetween size="s">
      {Boolean(error) && <ErrorPanel error={error} onRetry={onRefresh} />}
      {inventoryTruncated && (
        <Alert type="info" header="Partial inventory">
          This region has more {title.toLowerCase()} than the console scans per request. Search,
          sorting and counts cover only the first part of the inventory; narrow the search to find
          other resources.
        </Alert>
      )}
      <Table
        variant={variant}
        items={items}
        columnDefinitions={columnDefinitions}
        trackBy={trackBy}
        loading={loading}
        loadingText={`Loading ${title.toLowerCase()}...`}
        selectionType={selectionType}
        ariaLabels={
          selectionType
            ? {
                selectionGroupLabel: `${title} selection`,
                allItemsSelectionLabel: () => `Select all ${title.toLowerCase()}`,
                itemSelectionLabel: (_selection, item) =>
                  `Select ${itemLabel(item, trackBy)}`,
              }
            : undefined
        }
        selectedItems={selectedItems}
        onSelectionChange={
          onSelectionChange
            ? ({ detail }) => onSelectionChange(detail.selectedItems)
            : undefined
        }
        sortingColumn={sortingColumn}
        sortingDescending={sortDescending}
        onSortingChange={
          onSortChange
            ? ({ detail }) => {
                if (detail.sortingColumn.sortingField) {
                  onSortChange(
                    detail.sortingColumn.sortingField,
                    detail.isDescending ?? false,
                  );
                }
              }
            : undefined
        }
        header={
          <Header
            variant="h2"
            counter={items.length > 0 ? `(${items.length})` : undefined}
            description={
              <span>
                {description && <span>{description}</span>}
                {refreshing && !loading && (
                  <span style={{ marginLeft: description ? 12 : 0 }}>
                    <StatusIndicator type="in-progress">Refreshing</StatusIndicator>
                  </span>
                )}
                {observedAt && (
                  <span
                    style={{
                      marginLeft: description || (refreshing && !loading) ? 12 : 0,
                      fontSize: '0.85em',
                    }}
                  >
                    Observed {new Date(observedAt).toLocaleTimeString()}
                  </span>
                )}
              </span>
            }
            actions={
              <SpaceBetween direction="horizontal" size="xs">
                {onRefresh && (
                  <Button
                    iconName="refresh"
                    ariaLabel={`Refresh ${title}`}
                    onClick={onRefresh}
                    loading={refreshing && !loading}
                  />
                )}
                {actions}
              </SpaceBetween>
            }
          >
            {title}
          </Header>
        }
        filter={
          onSearchChange || (statusOptions && onStatusFilterChange) || extraFilters ? (
            <SpaceBetween direction="horizontal" size="s">
              {onSearchChange && (
                <div style={{ minWidth: 280 }}>
                  <TextFilter
                    filteringText={searchValue}
                    filteringPlaceholder={searchPlaceholder}
                    filteringAriaLabel={`Filter ${title}`}
                    filteringClearAriaLabel="Clear filter"
                    onChange={({ detail }) => onSearchChange(detail.filteringText)}
                  />
                </div>
              )}
              {statusOptions && onStatusFilterChange && (
                <div style={{ minWidth: 180 }}>
                  <Select
                    ariaLabel={statusFilterAriaLabel}
                    selectedOption={
                      statusOptions.find((o) => o.value === statusFilter) ?? {
                        value: '',
                        label: allStatusesLabel,
                      }
                    }
                    options={[
                      { value: '', label: allStatusesLabel },
                      ...statusOptions,
                    ]}
                    onChange={({ detail }) =>
                      onStatusFilterChange(detail.selectedOption.value ?? '')
                    }
                  />
                </div>
              )}
              {extraFilters}
            </SpaceBetween>
          ) : undefined
        }
        pagination={
          hasNextPage || hasPreviousPage ? (
            <SpaceBetween direction="horizontal" size="xs">
              <Button
                iconName="angle-left"
                disabled={!hasPreviousPage || loading}
                onClick={onPreviousPage}
                ariaLabel="Previous page"
              >
                Previous
              </Button>
              <Button
                iconAlign="right"
                iconName="angle-right"
                disabled={!hasNextPage || loading}
                onClick={onNextPage}
                ariaLabel="Next page"
              >
                Next
              </Button>
            </SpaceBetween>
          ) : undefined
        }
        empty={
          <EmptyState
            title={emptyTitle}
            description={emptyDescription}
            actionLabel={emptyActionLabel}
            onAction={onEmptyAction}
          />
        }
      />
    </SpaceBetween>
  );
}

/** Human-readable label for a row, used to name its selection control for assistive technologies. */
function itemLabel<T>(item: T, trackBy: TableProps.TrackBy<T>): string {
  if (typeof trackBy === 'function') return trackBy(item);
  const value = (item as Record<string, unknown>)[trackBy as string];
  return value === undefined || value === null ? 'row' : String(value);
}
