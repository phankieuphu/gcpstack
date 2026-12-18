import React, { useCallback, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import Alert from '@cloudscape-design/components/alert';
import Button from '@cloudscape-design/components/button';
import Link from '@cloudscape-design/components/link';
import SpaceBetween from '@cloudscape-design/components/space-between';
import TextFilter from '@cloudscape-design/components/text-filter';
import type { AuditLogQueryParams } from '@redshift-console/api-client';
import {
  PermissionGuard,
  ResourceStatusBadge,
  ResourceTable,
  buildActivityUrl,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey } from '../../hooks/useQueryKey';

const VALID_OUTCOMES = new Set(['SUCCESS', 'DENIED', 'FAILURE']);

const OUTCOME_OPTIONS = [
  { value: 'SUCCESS', label: 'Success' },
  { value: 'DENIED', label: 'Denied' },
  { value: 'FAILURE', label: 'Failure' },
];

export const AuditLogsPage: React.FC = () => {
  const { client, scope, auth, effectivePermissions } = useConsole();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [cursorHistory, setCursorHistory] = useState<Array<string | undefined>>([]);

  const action = searchParams.get('action') ?? '';
  const rawOutcome = searchParams.get('outcome') ?? '';
  const outcome = VALID_OUTCOMES.has(rawOutcome)
    ? (rawOutcome as 'SUCCESS' | 'DENIED' | 'FAILURE')
    : undefined;
  const resourceRef = searchParams.get('resourceRef') ?? '';
  const actorId = searchParams.get('actorId') ?? '';
  const from = searchParams.get('from') ?? '';
  const to = searchParams.get('to') ?? '';
  const cursor = searchParams.get('cursor') ?? undefined;

  const queryParams: AuditLogQueryParams = useMemo(
    () => ({
      limit: 50,
      cursor,
      action: action || undefined,
      outcome,
      resourceRef: resourceRef || undefined,
      actorId: actorId || undefined,
      from: from || undefined,
      to: to || undefined,
    }),
    [action, actorId, cursor, from, outcome, resourceRef, to],
  );

  const updateParams = useCallback(
    (updates: Record<string, string | undefined>, resetPagination = true) => {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        for (const [key, value] of Object.entries(updates)) {
          if (value) next.set(key, value);
          else next.delete(key);
        }
        if (resetPagination) {
          next.delete('cursor');
        }
        return next;
      });
      if (resetPagination) {
        setCursorHistory([]);
      }
    },
    [setSearchParams],
  );

  const auditQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'audit-logs', queryParams),
    queryFn: ({ signal }) =>
      client.audit.listLogs(scope!, queryParams, { signal }),
    enabled: Boolean(scope),
  });

  const handleGoToNextPage = () => {
    const nextCursor = auditQuery.data?.meta.nextCursor;
    if (!nextCursor) return;
    setCursorHistory((prev) => [...prev, cursor]);
    updateParams({ cursor: nextCursor }, false);
  };

  const handleGoToPreviousPage = () => {
    setCursorHistory((prev) => {
      if (prev.length === 0) return prev;
      const previousCursor = prev[prev.length - 1];
      updateParams({ cursor: previousCursor }, false);
      return prev.slice(0, -1);
    });
  };

  const clearAllFilters = () => {
    updateParams({
      action: undefined,
      outcome: undefined,
      resourceRef: undefined,
      actorId: undefined,
      from: undefined,
      to: undefined,
    });
  };

  const hasActiveFilters = Boolean(
    action || outcome || resourceRef || actorId || from || to,
  );
  const hasScopedWindowOrActor = Boolean(actorId || from || to);

  const activityBaseHref = buildActivityUrl(undefined, {
    accountId: scope?.accountId,
    region: scope?.region,
  });

  return (
    <SpaceBetween size="l">
      <PermissionGuard
        requiredPermission={['audit:read', 'admin:*']}
        grantedPermissions={effectivePermissions}
        actionDescription="inspect security and operational audit records"
      >
        <SpaceBetween size="m">
          {hasScopedWindowOrActor && (
            <Alert
              type="info"
              header="Scoped audit filters active"
              action={
                <Button
                  onClick={() =>
                    updateParams({
                      actorId: undefined,
                      from: undefined,
                      to: undefined,
                    })
                  }
                >
                  Clear scope filters
                </Button>
              }
            >
              {[
                actorId ? `Actor ID: ${actorId}` : undefined,
                from ? `From: ${from}` : undefined,
                to ? `To: ${to}` : undefined,
              ]
                .filter(Boolean)
                .join(' · ')}
            </Alert>
          )}

          <ResourceTable
            title="Audit Logs"
            description="Append-only record of authenticated mutations, destructive confirmations, and authorization outcomes."
            items={auditQuery.data?.data ?? []}
            trackBy="id"
            loading={auditQuery.isLoading}
            refreshing={auditQuery.isFetching}
            error={auditQuery.error}
            statusFilter={outcome ?? ''}
            onStatusFilterChange={(val) =>
              updateParams({ outcome: val || undefined })
            }
            statusOptions={OUTCOME_OPTIONS}
            statusFilterAriaLabel="Filter by outcome"
            allStatusesLabel="All outcomes"
            extraFilters={
              <SpaceBetween direction="horizontal" size="s">
                <div style={{ minWidth: 220 }}>
                  <TextFilter
                    filteringText={action}
                    filteringPlaceholder="Exact action (e.g. AUTHORIZATION_DENIED)"
                    filteringAriaLabel="Filter audit logs by exact action"
                    filteringClearAriaLabel="Clear action filter"
                    onChange={({ detail }) =>
                      updateParams({ action: detail.filteringText || undefined })
                    }
                  />
                </div>
                <div style={{ minWidth: 240 }}>
                  <TextFilter
                    filteringText={resourceRef}
                    filteringPlaceholder="Resource reference (e.g. workgroup:name)"
                    filteringAriaLabel="Filter audit logs by resource reference"
                    filteringClearAriaLabel="Clear resource reference filter"
                    onChange={({ detail }) =>
                      updateParams({
                        resourceRef: detail.filteringText || undefined,
                      })
                    }
                  />
                </div>
                {hasActiveFilters && (
                  <Button onClick={clearAllFilters}>Clear filters</Button>
                )}
              </SpaceBetween>
            }
            actions={
              <Button onClick={() => navigate(activityBaseHref)}>
                View activity history
              </Button>
            }
            hasPreviousPage={cursorHistory.length > 0}
            hasNextPage={Boolean(auditQuery.data?.meta.nextCursor)}
            onPreviousPage={handleGoToPreviousPage}
            onNextPage={handleGoToNextPage}
            onRefresh={() => void auditQuery.refetch()}
            columnDefinitions={[
              {
                id: 'createdAt',
                header: 'Timestamp (UTC)',
                cell: (e) => new Date(e.createdAt).toISOString(),
              },
              {
                id: 'actor',
                header: 'Actor',
                cell: (e) => e.actorEmail ?? e.actorId ?? '—',
              },
              { id: 'action', header: 'Action', cell: (e) => <code>{e.action}</code> },
              {
                id: 'resource',
                header: 'Resource reference',
                cell: (e) => <code>{e.resourceRef}</code>,
              },
              {
                id: 'operation',
                header: 'Operation',
                cell: (e) => {
                  if (!e.operationId) return '—';
                  const href = buildActivityUrl(undefined, {
                    accountId: scope?.accountId,
                    region: scope?.region,
                    operationId: e.operationId,
                  });
                  return (
                    <Link
                      href={href}
                      onFollow={(ev) => {
                        ev.preventDefault();
                        navigate(href);
                      }}
                    >
                      <code>{e.operationId}</code>
                    </Link>
                  );
                },
              },
              {
                id: 'outcome',
                header: 'Outcome',
                cell: (e) => <ResourceStatusBadge status={e.outcome} />,
              },
              {
                id: 'requestId',
                header: 'Request ID',
                cell: (e) => (e.requestId ? <code>{e.requestId}</code> : '—'),
              },
            ]}
            emptyTitle="No audit events found"
            emptyDescription={
              hasActiveFilters
                ? 'No audit events match your current filters.'
                : 'No audit events have been recorded for this AWS scope.'
            }
            emptyActionLabel={hasActiveFilters ? 'Clear filters' : undefined}
            onEmptyAction={hasActiveFilters ? clearAllFilters : undefined}
          />
        </SpaceBetween>
      </PermissionGuard>
    </SpaceBetween>
  );
};
