import React, { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Header from '@cloudscape-design/components/header';
import Button from '@cloudscape-design/components/button';
import Container from '@cloudscape-design/components/container';
import Grid from '@cloudscape-design/components/grid';
import Tabs from '@cloudscape-design/components/tabs';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import Select from '@cloudscape-design/components/select';
import Modal from '@cloudscape-design/components/modal';
import Box from '@cloudscape-design/components/box';
import Alert from '@cloudscape-design/components/alert';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import type { CatalogNode, SavedQuery } from '@redshift-console/api-client';
import {
  DatabaseObjectExplorer,
  ErrorPanel,
  QueryResultsTable,
  ResourceStatusBadge,
  ResourceTable,
  SqlEditor,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey } from '../../hooks/useQueryKey';
import { fetchAllPages } from '../../hooks/usePagedResource';

interface QueryTabState {
  id: string;
  title: string;
  sql: string;
  activeQueryId?: string;
  savedQueryId?: string;
  savedVersion?: number;
}

const ACTIVE_QUERY_STATES = new Set(['SUBMITTED', 'PICKED', 'STARTED']);

export const QueryEditorPage: React.FC = () => {
  const { client, scope, auth, preferences, addNotification } = useConsole();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();

  const [workgroupName, setWorkgroupName] = useState(
    searchParams.get('workgroup') ?? '',
  );
  const [database, setDatabase] = useState(searchParams.get('database') ?? 'warehouse');
  const [authMode, setAuthMode] = useState<'IAM' | 'SECRETS_MANAGER'>('IAM');

  const [tabs, setTabs] = useState<QueryTabState[]>([
    {
      id: 'tab-1',
      title: 'Query 1',
      sql: 'SELECT 1 AS result;',
    },
  ]);
  const [activeTabId, setActiveTabId] = useState('tab-1');
  const [resultTabId, setResultTabId] = useState('results');
  const [resultCursor, setResultCursor] = useState<string | undefined>();
  const [cursorHistory, setCursorHistory] = useState<Array<string | undefined>>([]);

  // Save query modal state
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [saveDescription, setSaveDescription] = useState('');

  // Lazy-loaded object explorer children
  const [childrenByParentId, setChildrenByParentId] = useState<
    Record<string, CatalogNode[]>
  >({});
  const [loadingParents, setLoadingParents] = useState<Record<string, boolean>>({});

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? tabs[0];

  const workgroupsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'workgroups-selector'),
    queryFn: ({ signal }) =>
      fetchAllPages((params) => client.redshift.listWorkgroups(scope!, params, { signal })),
    enabled: Boolean(scope),
  });

  useEffect(() => {
    const first = workgroupsQuery.data?.data[0];
    if (!workgroupName && first) {
      setWorkgroupName(first.name);
    }
  }, [workgroupsQuery.data, workgroupName]);

  const catalogRootQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'catalog-root', {
      workgroupName,
      database,
    }),
    queryFn: ({ signal }) =>
      client.queries.getCatalog(
        scope!,
        { workgroupName, database },
        { signal },
      ),
    enabled: Boolean(scope && workgroupName),
  });

  const queryStatusQuery = useQuery({
    queryKey: awsQueryKey(
      scope,
      auth?.user.id,
      'query-status',
      activeTab.activeQueryId,
    ),
    queryFn: ({ signal }) =>
      client.queries.getStatus(scope!, activeTab.activeQueryId!, { signal }),
    enabled: Boolean(scope && activeTab.activeQueryId),
    refetchInterval: (q) => {
      const status = q.state.data?.data.status;
      return status && ACTIVE_QUERY_STATES.has(status) ? 1500 : false;
    },
  });

  const queryStatus = queryStatusQuery.data?.data;

  const resultsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'query-results', {
      queryId: activeTab.activeQueryId,
      cursor: resultCursor,
    }),
    queryFn: ({ signal }) =>
      client.queries.getResults(
        scope!,
        activeTab.activeQueryId!,
        { cursor: resultCursor },
        { signal },
      ),
    enabled: Boolean(
      scope &&
        activeTab.activeQueryId &&
        queryStatus?.status === 'FINISHED' &&
        (queryStatus.hasResultSet ?? true),
    ),
  });

  const historyQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'query-history'),
    queryFn: ({ signal }) =>
      client.queries.listHistory(scope!, { limit: 50 }, { signal }),
    enabled: Boolean(scope),
  });

  const savedQueriesQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'saved-queries'),
    queryFn: ({ signal }) =>
      client.queries.listSaved(scope!, { limit: 50 }, { signal }),
    enabled: Boolean(scope),
  });

  const updateActiveTab = (patch: Partial<QueryTabState>) => {
    setTabs((prev) =>
      prev.map((t) => (t.id === activeTab.id ? { ...t, ...patch } : t)),
    );
  };

  const executeMutation = useMutation({
    mutationFn: () =>
      client.queries.execute(scope!, {
        workgroupName,
        database: database.trim(),
        authenticationMode: authMode,
        sql: activeTab.sql,
      }),
    onSuccess: (res) => {
      setResultCursor(undefined);
      setCursorHistory([]);
      updateActiveTab({ activeQueryId: res.data.queryId });
      setResultTabId('results');
      void queryClient.invalidateQueries({
        queryKey: awsQueryKey(scope, auth?.user.id, 'query-history'),
      });
    },
  });

  const cancelMutation = useMutation({
    mutationFn: () =>
      client.queries.cancel(scope!, activeTab.activeQueryId!),
    onSuccess: () => {
      addNotification({
        type: 'info',
        header: 'Query cancelled',
        content: `Cancellation requested for statement ${activeTab.activeQueryId}.`,
      });
      void queryStatusQuery.refetch();
    },
  });

  const saveQueryMutation = useMutation({
    mutationFn: () => {
      if (activeTab.savedQueryId && activeTab.savedVersion !== undefined) {
        return client.queries.updateSaved(scope!, activeTab.savedQueryId, {
          name: saveName.trim(),
          description: saveDescription.trim() || undefined,
          sql: activeTab.sql,
          version: activeTab.savedVersion,
        });
      }
      return client.queries.createSaved(scope!, {
        name: saveName.trim(),
        description: saveDescription.trim() || undefined,
        workgroupName,
        database,
        sql: activeTab.sql,
      });
    },
    onSuccess: (res) => {
      setSaveOpen(false);
      updateActiveTab({
        title: res.data.name,
        savedQueryId: res.data.id,
        savedVersion: res.data.version,
      });
      addNotification({
        type: 'success',
        header: 'Query saved',
        content: `Saved "${res.data.name}" (v${res.data.version}).`,
      });
      void queryClient.invalidateQueries({
        queryKey: awsQueryKey(scope, auth?.user.id, 'saved-queries'),
      });
    },
  });

  const deleteSavedMutation = useMutation({
    mutationFn: (id: string) => client.queries.deleteSaved(scope!, id),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: awsQueryKey(scope, auth?.user.id, 'saved-queries'),
      });
    },
  });

  const handleExpandNode = async (node: CatalogNode) => {
    if (!scope || !workgroupName) return;
    setLoadingParents((prev) => ({ ...prev, [node.id]: true }));
    try {
      const res = await client.queries.getCatalog(scope, {
        workgroupName,
        ...catalogPathFor(node, database),
      });
      setChildrenByParentId((prev) => ({ ...prev, [node.id]: res.data }));
    } finally {
      setLoadingParents((prev) => ({ ...prev, [node.id]: false }));
    }
  };

  const handleAddTab = () => {
    const nextNum = tabs.length + 1;
    const id = `tab-${Date.now()}`;
    setTabs((prev) => [...prev, { id, title: `Query ${nextNum}`, sql: '' }]);
    setActiveTabId(id);
  };

  const handleOpenSaved = (saved: SavedQuery) => {
    const id = `saved-${saved.id}`;
    const existing = tabs.find((t) => t.id === id);
    if (!existing) {
      setTabs((prev) => [
        ...prev,
        {
          id,
          title: saved.name,
          sql: saved.sql,
          savedQueryId: saved.id,
          savedVersion: saved.version,
        },
      ]);
    }
    setActiveTabId(id);
  };

  const isRunning = Boolean(
    executeMutation.isPending ||
      (queryStatus && ACTIVE_QUERY_STATES.has(queryStatus.status)),
  );

  const csvUrl =
    scope && activeTab.activeQueryId && queryStatus?.status === 'FINISHED'
      ? client.queries.getCsvDownloadUrl(scope, activeTab.activeQueryId)
      : undefined;

  return (
    <SpaceBetween size="m">
      <Header
        variant="h1"
        description="Execute asynchronous SQL queries through the Amazon Redshift Data API."
        actions={
          <SpaceBetween direction="horizontal" size="xs">
            <Button onClick={handleAddTab} iconName="add-plus">
              New tab
            </Button>
            <Button
              onClick={() =>
                navigate('/redshift/export', {
                  state: { sql: activeTab.sql, workgroupName, database },
                })
              }
            >
              Export to S3 (UNLOAD)
            </Button>
          </SpaceBetween>
        }
      >
        SQL Query Editor
      </Header>

      <Container>
        <ColumnLayout columns={3}>
          <FormField label="Workgroup">
            <Select
              selectedOption={
                workgroupName
                  ? { value: workgroupName, label: workgroupName }
                  : null
              }
              options={(workgroupsQuery.data?.data ?? []).map((wg) => ({
                value: wg.name,
                label: wg.name,
                description: `${wg.namespaceName} · ${wg.status}`,
              }))}
              placeholder="Select workgroup"
              statusType={workgroupsQuery.isLoading ? 'loading' : 'finished'}
              onChange={({ detail }) =>
                setWorkgroupName(detail.selectedOption.value ?? '')
              }
            />
          </FormField>
          <FormField label="Database">
            <Input
              value={database}
              onChange={({ detail }) => setDatabase(detail.value)}
            />
          </FormField>
          <FormField label="Authentication">
            <Select
              selectedOption={{
                value: authMode,
                label:
                  authMode === 'IAM'
                    ? 'IAM temporary credentials'
                    : 'Secrets Manager credential',
              }}
              options={[
                { value: 'IAM', label: 'IAM temporary credentials' },
                {
                  value: 'SECRETS_MANAGER',
                  label: 'Secrets Manager credential',
                },
              ]}
              onChange={({ detail }) =>
                setAuthMode(detail.selectedOption.value as 'IAM' | 'SECRETS_MANAGER')
              }
            />
          </FormField>
        </ColumnLayout>
      </Container>

      <Grid gridDefinition={[{ colspan: { default: 12, m: 3 } }, { colspan: { default: 12, m: 9 } }]}>
        <DatabaseObjectExplorer
          rootNodes={catalogRootQuery.data?.data ?? []}
          childrenByParentId={childrenByParentId}
          loadingParentIds={loadingParents}
          loadingRoot={catalogRootQuery.isLoading}
          onExpandNode={(node) => void handleExpandNode(node)}
          onSelectObject={(node) =>
            updateActiveTab({
              sql: `${activeTab.sql}${activeTab.sql.endsWith(' ') || !activeTab.sql ? '' : ' '}${node.name}`,
            })
          }
          onRefresh={() => void catalogRootQuery.refetch()}
        />

        <SpaceBetween size="m">
          <Container
            header={
              <Header
                variant="h2"
                actions={
                  <SpaceBetween direction="horizontal" size="xs">
                    <Button
                      variant="primary"
                      iconName="caret-right-filled"
                      loading={executeMutation.isPending}
                      disabled={!workgroupName || !activeTab.sql.trim() || isRunning}
                      onClick={() => executeMutation.mutate()}
                    >
                      Run
                    </Button>
                    <Button
                      disabled={!isRunning || !activeTab.activeQueryId}
                      loading={cancelMutation.isPending}
                      onClick={() => cancelMutation.mutate()}
                    >
                      Cancel
                    </Button>
                    <Button
                      onClick={() => {
                        setSaveName(activeTab.title);
                        setSaveOpen(true);
                      }}
                    >
                      Save
                    </Button>
                  </SpaceBetween>
                }
              >
                {activeTab.title}
              </Header>
            }
          >
            <SpaceBetween size="s">
              <Tabs
                activeTabId={activeTab.id}
                onChange={({ detail }) => setActiveTabId(detail.activeTabId)}
                tabs={tabs.map((tab) => ({
                  id: tab.id,
                  label: tab.title,
                  content: (
                    <SqlEditor
                      value={tab.sql}
                      onChange={(sql) => updateActiveTab({ sql })}
                      onExecute={() => {
                        if (workgroupName && tab.sql.trim() && !isRunning) {
                          executeMutation.mutate();
                        }
                      }}
                      fontSize={preferences?.sqlEditorFontSize ?? 14}
                    />
                  ),
                }))}
              />

              {Boolean(executeMutation.error) && (
                <ErrorPanel error={executeMutation.error} title="SQL submission failed" />
              )}

              {queryStatus && (
                <div role="status" aria-live="polite">
                  <SpaceBetween direction="horizontal" size="m" alignItems="center">
                    <ResourceStatusBadge status={queryStatus.status} />
                    {queryStatus.durationMs !== undefined && (
                      <Box fontSize="body-s" color="text-body-secondary">
                        Duration: {queryStatus.durationMs} ms
                      </Box>
                    )}
                    {queryStatus.rowCount !== undefined && (
                      <Box fontSize="body-s" color="text-body-secondary">
                        Rows: {queryStatus.rowCount}
                      </Box>
                    )}
                  </SpaceBetween>
                </div>
              )}

              {queryStatus?.status === 'FAILED' && queryStatus.errorMessage && (
                <Alert type="error" header="Query execution error">
                  {queryStatus.errorMessage}
                </Alert>
              )}
            </SpaceBetween>
          </Container>

          <Container>
            <Tabs
              activeTabId={resultTabId}
              onChange={({ detail }) => setResultTabId(detail.activeTabId)}
              tabs={[
                {
                  id: 'results',
                  label: 'Results',
                  content: (
                    <SpaceBetween size="s">
                      {Boolean(resultsQuery.error) && (
                        <ErrorPanel
                          error={resultsQuery.error}
                          onRetry={() => void resultsQuery.refetch()}
                        />
                      )}
                      <QueryResultsTable
                        result={resultsQuery.data?.data}
                        loading={resultsQuery.isLoading || isRunning}
                        csvDownloadUrl={csvUrl}
                        hasPreviousPage={cursorHistory.length > 0}
                        hasNextPage={Boolean(resultsQuery.data?.meta.nextCursor)}
                        onPreviousPage={() => {
                          const prev = cursorHistory[cursorHistory.length - 1];
                          setCursorHistory((h) => h.slice(0, -1));
                          setResultCursor(prev);
                        }}
                        onNextPage={() => {
                          const next = resultsQuery.data?.meta.nextCursor;
                          if (next) {
                            setCursorHistory((h) => [...h, resultCursor]);
                            setResultCursor(next);
                          }
                        }}
                      />
                    </SpaceBetween>
                  ),
                },
                {
                  id: 'messages',
                  label: 'Messages',
                  content: queryStatus ? (
                    <SpaceBetween size="xs">
                      <Box>
                        Statement ID: <code>{queryStatus.statementId ?? queryStatus.queryId}</code>
                      </Box>
                      <Box>Status: {queryStatus.status}</Box>
                      <Box>Submitted: {new Date(queryStatus.submittedAt).toLocaleString()}</Box>
                      {queryStatus.finishedAt && (
                        <Box>Finished: {new Date(queryStatus.finishedAt).toLocaleString()}</Box>
                      )}
                      {queryStatus.errorMessage && (
                        <Alert type="error">{queryStatus.errorMessage}</Alert>
                      )}
                    </SpaceBetween>
                  ) : (
                    <Box color="text-body-secondary">
                      Execution messages will appear after running a statement.
                    </Box>
                  ),
                },
                {
                  id: 'history',
                  label: 'Query history',
                  content: (
                    <ResourceTable
                      variant="embedded"
                      title="Recent queries"
                      items={historyQuery.data?.data ?? []}
                      trackBy="id"
                      loading={historyQuery.isLoading}
                      onRefresh={() => void historyQuery.refetch()}
                      columnDefinitions={[
                        {
                          id: 'status',
                          header: 'Status',
                          cell: (item) => <ResourceStatusBadge status={item.status} />,
                        },
                        {
                          id: 'sql',
                          header: 'SQL preview',
                          cell: (item) => <code>{item.sqlPreview}</code>,
                        },
                        {
                          id: 'duration',
                          header: 'Duration',
                          cell: (item) =>
                            item.durationMs !== undefined ? `${item.durationMs} ms` : '—',
                        },
                        {
                          id: 'createdAt',
                          header: 'Executed',
                          cell: (item) => new Date(item.createdAt).toLocaleString(),
                        },
                      ]}
                      emptyTitle="No query history"
                      emptyDescription="Executed queries in this account and region are listed here."
                    />
                  ),
                },
                {
                  id: 'saved',
                  label: 'Saved queries',
                  content: (
                    <ResourceTable
                      variant="embedded"
                      title="Saved queries"
                      items={savedQueriesQuery.data?.data ?? []}
                      trackBy="id"
                      loading={savedQueriesQuery.isLoading}
                      onRefresh={() => void savedQueriesQuery.refetch()}
                      columnDefinitions={[
                        {
                          id: 'name',
                          header: 'Name',
                          cell: (item) => (
                            <Button
                              variant="inline-link"
                              onClick={() => handleOpenSaved(item)}
                            >
                              {item.name}
                            </Button>
                          ),
                        },
                        {
                          id: 'db',
                          header: 'Database',
                          cell: (item) => item.database ?? '—',
                        },
                        {
                          id: 'updatedAt',
                          header: 'Updated',
                          cell: (item) => new Date(item.updatedAt).toLocaleString(),
                        },
                        {
                          id: 'actions',
                          header: 'Actions',
                          cell: (item) => (
                            <Button
                              variant="inline-link"
                              onClick={() => deleteSavedMutation.mutate(item.id)}
                            >
                              Delete
                            </Button>
                          ),
                        },
                      ]}
                      emptyTitle="No saved queries"
                      emptyDescription="Save frequently used SQL statements for reuse."
                    />
                  ),
                },
              ]}
            />
          </Container>
        </SpaceBetween>
      </Grid>

      <Modal

        closeAriaLabel="Close dialog"
        visible={saveOpen}
        onDismiss={() => setSaveOpen(false)}
        header="Save SQL query"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setSaveOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={saveQueryMutation.isPending}
                disabled={!saveName.trim()}
                onClick={() => saveQueryMutation.mutate()}
              >
                Save query
              </Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          {Boolean(saveQueryMutation.error) && (
            <ErrorPanel error={saveQueryMutation.error} />
          )}
          <FormField label="Query name">
            <Input
              value={saveName}
              onChange={({ detail }) => setSaveName(detail.value)}
            />
          </FormField>
          <FormField label="Description (optional)">
            <Input
              value={saveDescription}
              onChange={({ detail }) => setSaveDescription(detail.value)}
            />
          </FormField>
        </SpaceBetween>
      </Modal>
    </SpaceBetween>
  );
};

/**
 * Backend catalog node ids are `db:<db>`, `schema:<db>.<schema>` and `table:<db>.<schema>.<table>`.
 * Expanding a node requests the next level by passing the full path of the node.
 */
export function catalogPathFor(
  node: CatalogNode,
  fallbackDatabase?: string,
): { database?: string; schema?: string; table?: string } {
  const [kind, ...rest] = node.id.split(':');
  const parts = rest.join(':').split('.');
  switch (kind) {
    case 'db':
      return { database: node.name };
    case 'schema':
      return { database: parts[0] ?? fallbackDatabase, schema: node.name };
    case 'table':
      return { database: parts[0] ?? fallbackDatabase, schema: parts[1], table: node.name };
    default:
      return node.type === 'DATABASE'
        ? { database: node.name }
        : { database: fallbackDatabase };
  }
}
