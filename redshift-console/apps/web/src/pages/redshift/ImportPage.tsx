import React, { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Header from '@cloudscape-design/components/header';
import Container from '@cloudscape-design/components/container';
import Form from '@cloudscape-design/components/form';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import Select from '@cloudscape-design/components/select';
import Button from '@cloudscape-design/components/button';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import {
  ErrorPanel,
  OperationProgress,
  PermissionGuard,
  ResourceSelector,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey } from '../../hooks/useQueryKey';
import { usePagedResource } from '../../hooks/usePagedResource';

export const ImportPage: React.FC = () => {
  const { client, scope, auth, effectivePermissions, addNotification } =
    useConsole();

  const [bucket, setBucket] = useState('');
  const [objectKey, setObjectKey] = useState('');
  const [workgroupName, setWorkgroupName] = useState('');
  const [database, setDatabase] = useState('warehouse');
  const [schema, setSchema] = useState('public');
  const [table, setTable] = useState('');
  const [format, setFormat] = useState<'CSV' | 'JSON' | 'PARQUET'>('CSV');
  const [ignoreHeader, setIgnoreHeader] = useState('1');
  const [delimiter, setDelimiter] = useState(',');
  const [iamRoleArn, setIamRoleArn] = useState('');
  const [operationId, setOperationId] = useState<string>();

  const bucketsQuery = usePagedResource(
    awsQueryKey(scope, auth?.user.id, 's3-buckets'),
    (params, signal) => client.s3.listBuckets(scope!, params, { signal }),
    { enabled: Boolean(scope) },
  );

  const objectsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 's3-objects', bucket),
    queryFn: ({ signal }) =>
      client.s3.listObjects(scope!, bucket, undefined, { signal }),
    enabled: Boolean(scope && bucket),
  });

  const workgroupsQuery = usePagedResource(
    awsQueryKey(scope, auth?.user.id, 'workgroups-selector'),
    (params, signal) => client.redshift.listWorkgroups(scope!, params, { signal }),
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

  const importMutation = useMutation({
    mutationFn: () =>
      client.dataTransfer.startImport(scope!, {
        workgroupName,
        database: database.trim(),
        target: { schema: schema.trim(), table: table.trim() },
        source: { bucket, key: objectKey.trim() },
        format,
        options:
          format === 'CSV'
            ? {
                ignoreHeader: Number(ignoreHeader) || 0,
                delimiter: delimiter || ',',
              }
            : undefined,
        iamRoleArn,
      }),
    onSuccess: (res) => {
      setOperationId(res.data.operationId);
      addNotification({
        type: 'success',
        header: 'S3 COPY import started',
        content: `Operation ${res.data.operationId} is loading s3://${bucket}/${objectKey} into ${schema}.${table}.`,
      });
    },
  });

  const canSubmit =
    Boolean(bucket && objectKey.trim() && workgroupName && database.trim() && schema.trim() && table.trim() && iamRoleArn);

  return (
    <SpaceBetween size="l">
      <Header
        variant="h1"
        description="Load CSV, JSON, or Parquet files from Amazon S3 into a Redshift Serverless table via COPY."
      >
        S3 Data Import (COPY)
      </Header>

      <PermissionGuard
        requiredPermission="data:import"
        grantedPermissions={effectivePermissions}
        actionDescription="import S3 objects into Redshift tables"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (canSubmit) importMutation.mutate();
          }}
        >
          <Form
            actions={
              <Button
                variant="primary"
                formAction="submit"
                loading={importMutation.isPending}
                disabled={!canSubmit}
              >
                Start COPY import
              </Button>
            }
          >
            <SpaceBetween size="m">
              {Boolean(importMutation.error) && (
                <ErrorPanel error={importMutation.error} />
              )}

              <Container header={<Header variant="h2">Source S3 object</Header>}>
                <ColumnLayout columns={2}>
                  <ResourceSelector
                    label="S3 bucket"
                    options={bucketsQuery.items.map((b) => ({
                      value: b.name,
                      label: b.name,
                      description: `Region: ${b.region} · Encryption: ${b.encryptionType ?? 'NONE'}`,
                    }))}
                    value={bucket}
                    onChange={(val) => {
                      setBucket(val);
                      setObjectKey('');
                    }}
                    loading={bucketsQuery.isLoading}
                    pagination={bucketsQuery.pagination}
                  />
                  <ResourceSelector
                    label="S3 object key"
                    options={(objectsQuery.data?.data ?? [])
                      .filter((o) => !o.isPrefix)
                      .map((o) => ({
                        value: o.key,
                        label: o.key,
                        description:
                          o.sizeBytes !== undefined ? `${o.sizeBytes} bytes` : undefined,
                      }))}
                    value={objectKey}
                    onChange={setObjectKey}
                    disabled={!bucket}
                    loading={objectsQuery.isLoading}
                  />
                </ColumnLayout>
              </Container>

              <Container header={<Header variant="h2">Destination Redshift table</Header>}>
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
                      loading={workgroupsQuery.isLoading}
                      pagination={workgroupsQuery.pagination}
                    />
                    <FormField label="Database">
                      <Input
                        value={database}
                        onChange={({ detail }) => setDatabase(detail.value)}
                      />
                    </FormField>
                  </ColumnLayout>
                  <ColumnLayout columns={2}>
                    <FormField label="Schema">
                      <Input
                        value={schema}
                        onChange={({ detail }) => setSchema(detail.value)}
                      />
                    </FormField>
                    <FormField label="Destination table">
                      <Input
                        value={table}
                        placeholder="orders"
                        onChange={({ detail }) => setTable(detail.value)}
                      />
                    </FormField>
                  </ColumnLayout>
                </SpaceBetween>
              </Container>

              <Container header={<Header variant="h2">Format and IAM authorization</Header>}>
                <SpaceBetween size="m">
                  <ColumnLayout columns={3}>
                    <FormField label="File format">
                      <Select
                        selectedOption={{ value: format, label: format }}
                        options={[
                          { value: 'CSV', label: 'CSV' },
                          { value: 'JSON', label: 'JSON' },
                          { value: 'PARQUET', label: 'Parquet' },
                        ]}
                        onChange={({ detail }) =>
                          setFormat(detail.selectedOption.value as 'CSV' | 'JSON' | 'PARQUET')
                        }
                      />
                    </FormField>
                    {format === 'CSV' && (
                      <>
                        <FormField label="Header rows to ignore">
                          <Input
                            type="number"
                            value={ignoreHeader}
                            onChange={({ detail }) => setIgnoreHeader(detail.value)}
                          />
                        </FormField>
                        <FormField label="Delimiter">
                          <Input
                            value={delimiter}
                            onChange={({ detail }) => setDelimiter(detail.value)}
                          />
                        </FormField>
                      </>
                    )}
                  </ColumnLayout>

                  <ResourceSelector
                    label="IAM role ARN"
                    description="Role must be associated with the namespace and allow s3:GetObject on the selected bucket."
                    options={rolesQuery.items.map((r) => ({
                      value: r.arn,
                      label: r.name,
                      description: r.arn,
                    }))}
                    value={iamRoleArn}
                    onChange={setIamRoleArn}
                    loading={rolesQuery.isLoading}
                    pagination={rolesQuery.pagination}
                  />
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
