import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';
import Modal from '@cloudscape-design/components/modal';
import Box from '@cloudscape-design/components/box';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import Alert from '@cloudscape-design/components/alert';
import type { IamRole, IamValidationResult } from '@redshift-console/api-client';
import {
  ErrorPanel,
  ResourceSelector,
  ResourceStatusBadge,
  ResourceTable,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey, useTableUrlParams } from '../../hooks/useQueryKey';

export const IamRolesPage: React.FC = () => {
  const { client, scope, auth, addNotification } = useConsole();
  const queryClient = useQueryClient();
  const tableParams = useTableUrlParams('name');

  const [createOpen, setCreateOpen] = useState(false);
  const [roleName, setRoleName] = useState('');
  const [description, setDescription] = useState('');
  const [selectedPolicies, setSelectedPolicies] = useState<string[]>([]);
  const [validationResult, setValidationResult] = useState<IamValidationResult>();

  const rolesQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'iam-roles', tableParams.listParams),
    queryFn: ({ signal }) =>
      client.iam.listRoles(scope!, tableParams.listParams, { signal }),
    enabled: Boolean(scope),
  });

  const policiesQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'iam-policies'),
    queryFn: ({ signal }) => client.iam.listPolicies(scope!, undefined, { signal }),
    enabled: Boolean(scope && createOpen),
  });

  const createMutation = useMutation({
    mutationFn: () =>
      client.iam.createRole(scope!, {
        name: roleName.trim(),
        description: description.trim() || undefined,
        policyArns: selectedPolicies,
      }),
    onSuccess: (res) => {
      setCreateOpen(false);
      setRoleName('');
      setDescription('');
      setSelectedPolicies([]);
      addNotification({
        type: 'success',
        header: 'IAM role created',
        content: `Created role "${res.data.name}" for Redshift Serverless.`,
      });
      void queryClient.invalidateQueries({
        queryKey: ['aws', scope?.accountId, scope?.region],
      });
    },
  });

  const validateMutation = useMutation({
    mutationFn: (role: IamRole) =>
      client.iam.validateRole(scope!, {
        roleArn: role.arn,
        requiredCapabilities: ['REDSHIFT_TRUST', 'S3_READ', 'S3_WRITE'],
      }),
    onSuccess: (res) => setValidationResult(res.data),
  });

  return (
    <SpaceBetween size="l">
      {validationResult && (
        <Alert
          type={validationResult.valid ? 'success' : 'warning'}
          dismissible
          onDismiss={() => setValidationResult(undefined)}
          header={`IAM compatibility check: ${validationResult.roleArn}`}
        >
          <ul style={{ margin: 0, paddingLeft: 20 }}>
            {validationResult.checks.map((c) => (
              <li key={c.capability}>
                <strong>{c.capability}</strong>: {c.passed ? 'Passed' : 'Failed'} — {c.message}
              </li>
            ))}
          </ul>
        </Alert>
      )}

      <ResourceTable
        title="IAM Roles"
        description="Discover, validate, and create least-privilege IAM roles trusted by Amazon Redshift Serverless."
        items={rolesQuery.data?.data ?? []}
        trackBy="arn"
        loading={rolesQuery.isLoading}
        refreshing={rolesQuery.isFetching}
        error={rolesQuery.error}
        observedAt={rolesQuery.data?.meta.observedAt}
        searchValue={tableParams.search}
        onSearchChange={tableParams.setSearch}
        hasPreviousPage={tableParams.hasPreviousPage}
        hasNextPage={Boolean(rolesQuery.data?.meta.nextCursor)}
        onPreviousPage={tableParams.goToPreviousPage}
        onNextPage={() => tableParams.goToNextPage(rolesQuery.data?.meta.nextCursor)}
        onRefresh={() => void rolesQuery.refetch()}
        actions={
          <Button variant="primary" onClick={() => setCreateOpen(true)}>
            Create IAM role
          </Button>
        }
        columnDefinitions={[
          { id: 'name', header: 'Role name', cell: (r) => r.name },
          { id: 'arn', header: 'ARN', cell: (r) => <code>{r.arn}</code> },
          {
            id: 'trust',
            header: 'Redshift trust',
            cell: (r) => (
              <ResourceStatusBadge
                status={r.trustedByRedshift ? 'PASS' : 'WARN'}
                label={r.trustedByRedshift ? 'Trusted' : 'Not trusted'}
              />
            ),
          },
          {
            id: 's3',
            header: 'S3 capabilities',
            cell: (r) =>
              [r.hasS3Read && 'Read', r.hasS3Write && 'Write']
                .filter(Boolean)
                .join(', ') || 'None detected',
          },
          {
            id: 'actions',
            header: 'Validation',
            cell: (r) => (
              <Button
                variant="inline-link"
                loading={validateMutation.isPending}
                onClick={() => validateMutation.mutate(r)}
              >
                Validate role
              </Button>
            ),
          },
        ]}
        emptyTitle="No IAM roles found"
        emptyDescription="Create an approved IAM role with Redshift trust and scoped S3 permissions."
        emptyActionLabel="Create IAM role"
        onEmptyAction={() => setCreateOpen(true)}
      />

      <Modal

        closeAriaLabel="Close dialog"
        visible={createOpen}
        onDismiss={() => setCreateOpen(false)}
        header="Create Redshift IAM role"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setCreateOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={createMutation.isPending}
                disabled={!roleName.trim() || selectedPolicies.length === 0}
                onClick={() => createMutation.mutate()}
              >
                Create role
              </Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          {Boolean(createMutation.error) && (
            <ErrorPanel error={createMutation.error} />
          )}
          <FormField label="Role name">
            <Input
              value={roleName}
              placeholder="RedshiftServerlessDataRole"
              onChange={({ detail }) => setRoleName(detail.value)}
            />
          </FormField>
          <FormField label="Description">
            <Input
              value={description}
              onChange={({ detail }) => setDescription(detail.value)}
            />
          </FormField>
          <ResourceSelector
            multiple
            label="Approved IAM policies"
            options={(policiesQuery.data?.data ?? []).map((p) => ({
              value: p.arn,
              label: p.name,
              description: p.description ?? p.arn,
            }))}
            values={selectedPolicies}
            onChange={setSelectedPolicies}
            loading={policiesQuery.isLoading}
          />
        </SpaceBetween>
      </Modal>
    </SpaceBetween>
  );
};
