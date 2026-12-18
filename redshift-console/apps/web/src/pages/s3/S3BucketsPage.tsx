import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';
import Link from '@cloudscape-design/components/link';
import Modal from '@cloudscape-design/components/modal';
import Box from '@cloudscape-design/components/box';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import Select from '@cloudscape-design/components/select';
import Checkbox from '@cloudscape-design/components/checkbox';
import {
  ErrorPanel,
  ResourceStatusBadge,
  ResourceTable,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey, useTableUrlParams } from '../../hooks/useQueryKey';

export const S3BucketsPage: React.FC = () => {
  const { client, scope, auth, addNotification } = useConsole();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const tableParams = useTableUrlParams('name');

  const [createOpen, setCreateOpen] = useState(false);
  const [bucketName, setBucketName] = useState('');
  const [encryptionType, setEncryptionType] = useState<'AES256' | 'aws:kms'>('AES256');
  const [blockPublicAccess, setBlockPublicAccess] = useState(true);

  const bucketsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 's3-buckets', tableParams.listParams),
    queryFn: ({ signal }) =>
      client.s3.listBuckets(scope!, tableParams.listParams, { signal }),
    enabled: Boolean(scope),
  });

  const createMutation = useMutation({
    mutationFn: () =>
      client.s3.createBucket(scope!, {
        name: bucketName.trim(),
        encryptionType,
        blockPublicAccess,
      }),
    onSuccess: (res) => {
      setCreateOpen(false);
      setBucketName('');
      addNotification({
        type: 'success',
        header: 'S3 bucket created',
        content: `Bucket "${res.data.name}" created with encryption enabled.`,
      });
      void queryClient.invalidateQueries({
        queryKey: ['aws', scope?.accountId, scope?.region],
      });
    },
  });

  return (
    <SpaceBetween size="l">
      <ResourceTable
        title="Amazon S3 Buckets"
        description="Browse authorized S3 buckets for Redshift COPY imports and UNLOAD exports."
        items={bucketsQuery.data?.data ?? []}
        trackBy="name"
        loading={bucketsQuery.isLoading}
        refreshing={bucketsQuery.isFetching}
        error={bucketsQuery.error}
        observedAt={bucketsQuery.data?.meta.observedAt}
        searchValue={tableParams.search}
        onSearchChange={tableParams.setSearch}
        onRefresh={() => void bucketsQuery.refetch()}
        actions={
          <Button variant="primary" onClick={() => setCreateOpen(true)}>
            Create bucket
          </Button>
        }
        columnDefinitions={[
          {
            id: 'name',
            header: 'Bucket name',
            cell: (b) => (
              <Link
                href={`/s3/buckets/${encodeURIComponent(b.name)}`}
                onFollow={(e) => {
                  e.preventDefault();
                  navigate(`/s3/buckets/${encodeURIComponent(b.name)}`);
                }}
              >
                {b.name}
              </Link>
            ),
          },
          { id: 'region', header: 'Region', cell: (b) => b.region },
          {
            id: 'encryption',
            header: 'Encryption',
            cell: (b) => b.encryptionType ?? 'NONE',
          },
          {
            id: 'publicAccess',
            header: 'Public access',
            cell: (b) => (
              <ResourceStatusBadge
                status={b.publicAccessBlocked ? 'PASS' : 'WARN'}
                label={b.publicAccessBlocked ? 'Blocked' : 'Review access'}
              />
            ),
          },
          {
            id: 'createdAt',
            header: 'Created',
            cell: (b) => new Date(b.createdAt).toLocaleString(),
          },
        ]}
        emptyTitle="No authorized S3 buckets"
        emptyDescription="Create an encrypted S3 bucket or ask an administrator to grant bucket access."
        emptyActionLabel="Create bucket"
        onEmptyAction={() => setCreateOpen(true)}
      />

      <Modal

        closeAriaLabel="Close dialog"
        visible={createOpen}
        onDismiss={() => setCreateOpen(false)}
        header="Create Amazon S3 bucket"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setCreateOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={createMutation.isPending}
                disabled={!bucketName.trim()}
                onClick={() => createMutation.mutate()}
              >
                Create bucket
              </Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          {Boolean(createMutation.error) && (
            <ErrorPanel error={createMutation.error} />
          )}
          <FormField label="Globally unique bucket name">
            <Input
              value={bucketName}
              placeholder="my-org-redshift-staging"
              onChange={({ detail }) => setBucketName(detail.value)}
            />
          </FormField>
          <FormField label="Server-side encryption">
            <Select
              selectedOption={{
                value: encryptionType,
                label:
                  encryptionType === 'AES256'
                    ? 'SSE-S3 (AES-256)'
                    : 'SSE-KMS (aws:kms)',
              }}
              options={[
                { value: 'AES256', label: 'SSE-S3 (AES-256)' },
                { value: 'aws:kms', label: 'SSE-KMS (aws:kms)' },
              ]}
              onChange={({ detail }) =>
                setEncryptionType(detail.selectedOption.value as 'AES256' | 'aws:kms')
              }
            />
          </FormField>
          <Checkbox
            checked={blockPublicAccess}
            onChange={({ detail }) => setBlockPublicAccess(detail.checked)}
          >
            Block all public access (Recommended)
          </Checkbox>
        </SpaceBetween>
      </Modal>
    </SpaceBetween>
  );
};
