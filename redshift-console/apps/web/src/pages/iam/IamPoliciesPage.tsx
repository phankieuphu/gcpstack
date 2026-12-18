import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';
import Modal from '@cloudscape-design/components/modal';
import Box from '@cloudscape-design/components/box';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import Select from '@cloudscape-design/components/select';
import { ErrorPanel, ResourceTable } from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey, useTableUrlParams } from '../../hooks/useQueryKey';

const APPROVED_TEMPLATES = [
  { value: 'S3_READ_ONLY', label: 'S3 bucket read-only (COPY)' },
  { value: 'S3_READ_WRITE', label: 'S3 bucket read & write (COPY / UNLOAD)' },
  { value: 'KMS_DECRYPT', label: 'KMS decrypt for encrypted S3 objects' },
];

export const IamPoliciesPage: React.FC = () => {
  const { client, scope, auth, addNotification } = useConsole();
  const queryClient = useQueryClient();
  const tableParams = useTableUrlParams('name');

  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [templateId, setTemplateId] = useState<'S3_READ_ONLY' | 'S3_READ_WRITE' | 'KMS_DECRYPT'>('S3_READ_ONLY');
  const [bucketArns, setBucketArns] = useState('');

  const policiesQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'iam-policies', tableParams.listParams),
    queryFn: ({ signal }) =>
      client.iam.listPolicies(scope!, tableParams.listParams, { signal }),
    enabled: Boolean(scope),
  });

  const createMutation = useMutation({
    mutationFn: () =>
      client.iam.createPolicy(scope!, {
        name: name.trim(),
        description: description.trim() || undefined,
        templateId,
        bucketArns: bucketArns
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      }),
    onSuccess: (res) => {
      setCreateOpen(false);
      setName('');
      setDescription('');
      setBucketArns('');
      addNotification({
        type: 'success',
        header: 'Approved IAM policy created',
        content: `Created constrained policy "${res.data.name}".`,
      });
      void queryClient.invalidateQueries({
        queryKey: ['aws', scope?.accountId, scope?.region],
      });
    },
  });

  return (
    <SpaceBetween size="l">
      <ResourceTable
        title="IAM Policies"
        description="Constrained, pre-approved least-privilege IAM policies available for Redshift roles."
        items={policiesQuery.data?.data ?? []}
        trackBy="arn"
        loading={policiesQuery.isLoading}
        refreshing={policiesQuery.isFetching}
        error={policiesQuery.error}
        searchValue={tableParams.search}
        onSearchChange={tableParams.setSearch}
        onRefresh={() => void policiesQuery.refetch()}
        actions={
          <Button variant="primary" onClick={() => setCreateOpen(true)}>
            Create approved policy
          </Button>
        }
        columnDefinitions={[
          { id: 'name', header: 'Policy name', cell: (p) => p.name },
          { id: 'arn', header: 'ARN', cell: (p) => <code>{p.arn}</code> },
          {
            id: 'template',
            header: 'Policy type',
            cell: (p) => (p.approvedTemplate ? 'Approved template' : 'AWS / Customer'),
          },
          { id: 'desc', header: 'Description', cell: (p) => p.description ?? '—' },
        ]}
        emptyTitle="No policies found"
        emptyDescription="Create a scoped IAM policy from an approved least-privilege template."
        emptyActionLabel="Create approved policy"
        onEmptyAction={() => setCreateOpen(true)}
      />

      <Modal

        closeAriaLabel="Close dialog"
        visible={createOpen}
        onDismiss={() => setCreateOpen(false)}
        header="Create approved IAM policy"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setCreateOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={createMutation.isPending}
                disabled={!name.trim()}
                onClick={() => createMutation.mutate()}
              >
                Create policy
              </Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          {Boolean(createMutation.error) && (
            <ErrorPanel error={createMutation.error} />
          )}
          <FormField label="Policy name">
            <Input
              value={name}
              placeholder="RedshiftS3OrdersRead"
              onChange={({ detail }) => setName(detail.value)}
            />
          </FormField>
          <FormField label="Approved policy template">
            <Select
              selectedOption={
                APPROVED_TEMPLATES.find((t) => t.value === templateId) ?? null
              }
              options={APPROVED_TEMPLATES}
              onChange={({ detail }) =>
                setTemplateId(
                  (detail.selectedOption.value ?? 'S3_READ_ONLY') as typeof templateId,
                )
              }
            />
          </FormField>
          <FormField
            label="Scoped S3 bucket ARNs (comma-separated)"
            description="Restrict access to explicit bucket ARNs."
          >
            <Input
              value={bucketArns}
              placeholder="arn:aws:s3:::analytics-import-bucket"
              onChange={({ detail }) => setBucketArns(detail.value)}
            />
          </FormField>
          <FormField label="Description">
            <Input
              value={description}
              onChange={({ detail }) => setDescription(detail.value)}
            />
          </FormField>
        </SpaceBetween>
      </Modal>
    </SpaceBetween>
  );
};
