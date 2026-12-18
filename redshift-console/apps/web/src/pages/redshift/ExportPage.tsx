import React, { useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Header from '@cloudscape-design/components/header';
import Container from '@cloudscape-design/components/container';
import Form from '@cloudscape-design/components/form';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import Select from '@cloudscape-design/components/select';
import RadioGroup from '@cloudscape-design/components/radio-group';
import Checkbox from '@cloudscape-design/components/checkbox';
import Button from '@cloudscape-design/components/button';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import {
  ErrorPanel,
  OperationProgress,
  PermissionGuard,
  ResourceSelector,
  SqlEditor,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey } from '../../hooks/useQueryKey';
import { usePagedResource } from '../../hooks/usePagedResource';

function defaultUniquePrefix(): string {
  const iso = new Date().toISOString().replace(/[:.]/g, '-');
  return `exports/unload-${iso}/`;
}

export const ExportPage: React.FC = () => {
  const { client, scope, auth, effectivePermissions, addNotification } =
    useConsole();
  const location = useLocation();
  const navState = location.state as
    | { sql?: string; workgroupName?: string; database?: string }
    | null;

  const [workgroupName, setWorkgroupName] = useState(navState?.workgroupName ?? '');
  const [database, setDatabase] = useState(navState?.database ?? 'warehouse');
  const [sourceType, setSourceType] = useState<'TABLE' | 'QUERY'>(
    navState?.sql ? 'QUERY' : 'TABLE',
  );
  const [schema, setSchema] = useState('public');
  const [table, setTable] = useState('');
  const [sql, setSql] = useState(navState?.sql ?? 'SELECT * FROM public.orders');
  const [bucket, setBucket] = useState('');
  const [prefix, setPrefix] = useState(defaultUniquePrefix);
  const [format, setFormat] = useState<'PARQUET' | 'CSV' | 'JSON'>('PARQUET');
  const [includeHeader, setIncludeHeader] = useState(true);
  const [iamRoleArn, setIamRoleArn] = useState('');
  const [operationId, setOperationId] = useState<string>();

  const workgroupsQuery = usePagedResource(
    awsQueryKey(scope, auth?.user.id, 'workgroups-selector'),
    (params, signal) => client.redshift.listWorkgroups(scope!, params, { signal }),
    { enabled: Boolean(scope) },
  );

  const bucketsQuery = usePagedResource(
    awsQueryKey(scope, auth?.user.id, 's3-buckets'),
    (params, signal) => client.s3.listBuckets(scope!, params, { signal }),
    { enabled: Boolean(scope) },
  );

  const rolesQuery = usePagedResource(
    awsQueryKey(scope, auth?.user.id, 'iam-roles'),
    (params, signal) => client.iam.listRoles(scope!, params, { signal }),
    { enabled: Boolean(scope) },
  );

  const operationQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'operation', operationId),
    queryFn: ({ signal }) =>
      client.operations.get(scope!, operationId!, { signal }),
    enabled: Boolean(scope && operationId),
    refetchInterval: (q) => {
      const s = q.state.data?.data.status;
      return s && ['SUCCEEDED', 'FAILED', 'PARTIALLY_FAILED', 'CANCELLED'].includes(s)
        ? false
        : 3000;
    },
  });

  const exportMutation = useMutation({
    mutationFn: () =>
      client.dataTransfer.startExport(scope!, {
        workgroupName,
        database: database.trim(),
        sourceType,
        sourceTable:
          sourceType === 'TABLE'
            ? { schema: schema.trim(), table: table.trim() }
            : undefined,
        sourceSql: sourceType === 'QUERY' ? sql : undefined,
        destination: { bucket, prefix: prefix.trim() },
        format,
        includeHeader: format === 'CSV' ? includeHeader : undefined,
        allowOverwrite: false,
        iamRoleArn,
      }),
    onSuccess: (res) => {
      setOperationId(res.data.operationId);
      addNotification({
        type: 'success',
        header: 'S3 UNLOAD export started',
        content: `Operation ${res.data.operationId} is exporting to s3://${bucket}/${prefix}.`,
      });
    },
  });

  const canSubmit = Boolean(
    workgroupName &&
      database.trim() &&
      bucket &&
      prefix.trim() &&
      iamRoleArn &&
      (sourceType === 'TABLE' ? schema.trim() && table.trim() : sql.trim()),
  );

  return (
    <SpaceBetween size="l">
      <Header
        variant="h1"
        description="Export query results or tables to an authorized Amazon S3 destination prefix via UNLOAD."
      >
        S3 Data Export (UNLOAD)
      </Header>

      <PermissionGuard
        requiredPermission="data:export"
        grantedPermissions={effectivePermissions}
        actionDescription="export Redshift data to Amazon S3"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (canSubmit) exportMutation.mutate();
          }}
        >
          <Form
            actions={
              <Button
                variant="primary"
                formAction="submit"
                loading={exportMutation.isPending}
                disabled={!canSubmit}
              >
                Start UNLOAD export
              </Button>
            }
          >
            <SpaceBetween size="m">
              {Boolean(exportMutation.error) && (
                <ErrorPanel error={exportMutation.error} />
              )}

              <Container header={<Header variant="h2">Source data</Header>}>
                <SpaceBetween size="m">
                  <ColumnLayout columns={2}>
                    <ResourceSelector
                      label="Workgroup"
                      options={workgroupsQuery.items.map((wg) => ({
                        value: wg.name,
                        label: wg.name,
                      }))}
                      value={workgroupName}
                      onChange={setWorkgroupName}
                      pagination={workgroupsQuery.pagination}
                    />
                    <FormField label="Database">
                      <Input
                        value={database}
                        onChange={({ detail }) => setDatabase(detail.value)}
                      />
                    </FormField>
                  </ColumnLayout>
                  <FormField label="Source type">
                    <RadioGroup
                      value={sourceType}
                      onChange={({ detail }) =>
                        setSourceType(detail.value as 'TABLE' | 'QUERY')
                      }
                      items={[
                        { value: 'TABLE', label: 'Table' },
                        { value: 'QUERY', label: 'SQL query' },
                      ]}
                    />
                  </FormField>
                  {sourceType === 'TABLE' ? (
                    <ColumnLayout columns={2}>
                      <FormField label="Schema">
                        <Input
                          value={schema}
                          onChange={({ detail }) => setSchema(detail.value)}
                        />
                      </FormField>
                      <FormField label="Table">
                        <Input
                          value={table}
                          placeholder="orders"
                          onChange={({ detail }) => setTable(detail.value)}
                        />
                      </FormField>
                    </ColumnLayout>
                  ) : (
                    <FormField label="SQL SELECT statement">
                      <SqlEditor value={sql} onChange={setSql} height={160} />
                    </FormField>
                  )}
                </SpaceBetween>
              </Container>

              <Container header={<Header variant="h2">S3 destination and format</Header>}>
                <SpaceBetween size="m">
                  <ColumnLayout columns={2}>
                    <ResourceSelector
                      label="Destination S3 bucket"
                      options={bucketsQuery.items.map((b) => ({
                        value: b.name,
                        label: b.name,
                      }))}
                      value={bucket}
                      onChange={setBucket}
                      pagination={bucketsQuery.pagination}
                    />
                    <FormField
                      label="Destination prefix"
                      description="Defaults to a unique timestamped prefix to prevent accidental overwrites."
                    >
                      <Input
                        value={prefix}
                        onChange={({ detail }) => setPrefix(detail.value)}
                      />
                    </FormField>
                  </ColumnLayout>

                  <ColumnLayout columns={2}>
                    <FormField label="Output format">
                      <Select
                        selectedOption={{ value: format, label: format }}
                        options={[
                          { value: 'PARQUET', label: 'Parquet' },
                          { value: 'CSV', label: 'CSV' },
                          { value: 'JSON', label: 'JSON' },
                        ]}
                        onChange={({ detail }) =>
                          setFormat(detail.selectedOption.value as 'PARQUET' | 'CSV' | 'JSON')
                        }
                      />
                    </FormField>
                    <ResourceSelector
                      label="IAM role ARN"
                      options={rolesQuery.items.map((r) => ({
                        value: r.arn,
                        label: r.name,
                        description: r.arn,
                      }))}
                      value={iamRoleArn}
                      onChange={setIamRoleArn}
                      pagination={rolesQuery.pagination}
                    />
                  </ColumnLayout>

                  {format === 'CSV' && (
                    <Checkbox
                      checked={includeHeader}
                      onChange={({ detail }) => setIncludeHeader(detail.checked)}
                    >
                      Include column headers in CSV output
                    </Checkbox>
                  )}
                </SpaceBetween>
              </Container>
            </SpaceBetween>
          </Form>
        </form>

        {operationQuery.data?.data && (
          <OperationProgress
            operation={operationQuery.data.data}
            onRefresh={() => void operationQuery.refetch()}
          />
        )}
      </PermissionGuard>
    </SpaceBetween>
  );
};
