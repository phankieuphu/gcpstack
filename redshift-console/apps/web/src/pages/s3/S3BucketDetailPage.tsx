import React, { useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Header from '@cloudscape-design/components/header';
import Button from '@cloudscape-design/components/button';
import Container from '@cloudscape-design/components/container';
import Checkbox from '@cloudscape-design/components/checkbox';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import Box from '@cloudscape-design/components/box';
import type { S3ObjectItem } from '@redshift-console/api-client';
import {
  DestructiveActionDialog,
  ErrorPanel,
  ResourceTable,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey } from '../../hooks/useQueryKey';

export const S3BucketDetailPage: React.FC = () => {
  const { bucket = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { client, scope, auth, addNotification } = useConsole();

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [prefix, setPrefix] = useState('');
  const [selected, setSelected] = useState<S3ObjectItem[]>([]);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const objectsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 's3-objects', { bucket, prefix }),
    queryFn: ({ signal }) =>
      client.s3.listObjects(scope!, bucket, { prefix: prefix || undefined }, { signal }),
    enabled: Boolean(scope && bucket),
  });

  const securityQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 's3-security', bucket),
    queryFn: ({ signal }) =>
      client.s3.getBucketSecurity(scope!, bucket, { signal }),
    enabled: Boolean(scope && bucket),
  });

  const uploadMutation = useMutation({
    mutationFn: async (file: File) => {
      const key = `${prefix}${file.name}`;
      const init = await client.s3.initiateUpload(scope!, {
        bucket,
        key,
        contentType: file.type || 'application/octet-stream',
        sizeBytes: file.size,
      });

      // S3 presigned POST: every policy field must precede the file in the multipart form.
      const form = new FormData();
      for (const [field, value] of Object.entries(init.data.fields)) {
        form.append(field, value);
      }
      form.append('file', file);
      const uploadResp = await fetch(init.data.uploadUrl, {
        method: 'POST',
        body: form,
      });
      if (!uploadResp.ok) {
        throw new Error(`Upload to presigned S3 destination failed (${uploadResp.status}).`);
      }

      return client.s3.completeUpload(scope!, init.data.uploadId);
    },
    onSuccess: (res) => {
      addNotification({
        type: 'success',
        header: 'Object uploaded',
        content: `Verified upload of s3://${res.data.bucket}/${res.data.key}.`,
      });
      void queryClient.invalidateQueries({
        queryKey: awsQueryKey(scope, auth?.user.id, 's3-objects', { bucket, prefix }),
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async () => {
      const keys = selected.filter((o) => !o.isPrefix).map((o) => o.key);
      const conf = await client.confirmations.create(scope!, {
        action: 'DELETE_S3_OBJECTS',
        resourceType: 'S3_OBJECT',
        resourceName: bucket,
        keys,
      });
      return client.s3.deleteObjects(scope!, {
        bucket,
        keys,
        confirmationId: conf.data.confirmationId,
      });
    },
    onSuccess: () => {
      setDeleteOpen(false);
      setSelected([]);
      addNotification({
        type: 'success',
        header: 'S3 objects deleted',
        content: 'Selected objects were removed from S3.',
      });
      void objectsQuery.refetch();
    },
  });

  const updateSecurityMutation = useMutation({
    mutationFn: (patch: { blockPublicAccess?: boolean; enforceTls?: boolean }) =>
      client.s3.updateBucketSecurity(scope!, bucket, patch),
    onSuccess: () => {
      addNotification({
        type: 'success',
        header: 'Bucket security updated',
        content: `Updated security controls for "${bucket}".`,
      });
      void securityQuery.refetch();
    },
  });

  const security = securityQuery.data?.data;

  return (
    <SpaceBetween size="l">
      <Header
        variant="h1"
        description={prefix ? `Prefix: s3://${bucket}/${prefix}` : `s3://${bucket}/`}
        actions={
          <SpaceBetween direction="horizontal" size="xs">
            {prefix && (
              <Button onClick={() => setPrefix('')}>Back to bucket root</Button>
            )}
            <Button
              onClick={() => navigate('/redshift/import')}
            >
              Import to Redshift (COPY)
            </Button>
            <Button
              variant="primary"
              iconName="upload"
              loading={uploadMutation.isPending}
              onClick={() => fileInputRef.current?.click()}
            >
              Upload file
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              aria-label="Upload file to S3 bucket"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) uploadMutation.mutate(file);
                e.target.value = '';
              }}
            />
          </SpaceBetween>
        }
      >
        {bucket}
      </Header>

      {Boolean(uploadMutation.error) && (
        <ErrorPanel error={uploadMutation.error} title="Upload failed" />
      )}

      {security && (
        <Container header={<Header variant="h2">Bucket security posture</Header>}>
          <ColumnLayout columns={3} variant="text-grid">
            <div>
              <Box variant="awsui-key-label">Encryption</Box>
              <div>{security.encryptionType}</div>
            </div>
            <div>
              <Checkbox
                checked={security.blockPublicAccess}
                onChange={({ detail }) =>
                  updateSecurityMutation.mutate({
                    blockPublicAccess: detail.checked,
                  })
                }
              >
                Block public access
              </Checkbox>
            </div>
            <div>
              <Checkbox
                checked={security.enforceTls}
                onChange={({ detail }) =>
                  updateSecurityMutation.mutate({ enforceTls: detail.checked })
                }
              >
                Enforce TLS-only transport
              </Checkbox>
            </div>
          </ColumnLayout>
        </Container>
      )}

      <ResourceTable
        title="Objects and prefixes"
        items={objectsQuery.data?.data ?? []}
        trackBy="key"
        loading={objectsQuery.isLoading}
        refreshing={objectsQuery.isFetching}
        error={objectsQuery.error}
        onRefresh={() => void objectsQuery.refetch()}
        selectionType="multi"
        selectedItems={selected}
        onSelectionChange={setSelected}
        actions={
          <Button
            disabled={selected.filter((o) => !o.isPrefix).length === 0}
            onClick={() => setDeleteOpen(true)}
          >
            Delete selected
          </Button>
        }
        columnDefinitions={[
          {
            id: 'key',
            header: 'Key',
            cell: (item) =>
              item.isPrefix ? (
                <Button
                  variant="inline-link"
                  iconName="folder"
                  onClick={() => setPrefix(item.key)}
                >
                  {item.key}
                </Button>
              ) : (
                <code>{item.key}</code>
              ),
          },
          {
            id: 'size',
            header: 'Size',
            cell: (item) =>
              item.isPrefix
                ? 'Folder'
                : item.sizeBytes !== undefined
                  ? `${item.sizeBytes.toLocaleString()} B`
                  : '—',
          },
          {
            id: 'encryption',
            header: 'Encryption',
            cell: (item) => item.encryptionType ?? '—',
          },
          {
            id: 'lastModified',
            header: 'Last modified',
            cell: (item) =>
              item.lastModified
                ? new Date(item.lastModified).toLocaleString()
                : '—',
          },
        ]}
        emptyTitle="No objects in this prefix"
        emptyDescription="Upload a CSV, JSON, or Parquet file to stage data for Redshift COPY."
        emptyActionLabel="Upload file"
        onEmptyAction={() => fileInputRef.current?.click()}
      />

      <DestructiveActionDialog
        visible={deleteOpen}
        title="Delete S3 objects"
        resourceType="S3 bucket objects"
        resourceName={bucket}
        loading={deleteMutation.isPending}
        impactSummary={[
          `Deletes ${selected.filter((o) => !o.isPrefix).length} selected object(s) from "${bucket}".`,
        ]}
        onDismiss={() => setDeleteOpen(false)}
        onConfirm={() => deleteMutation.mutate()}
      />
    </SpaceBetween>
  );
};
