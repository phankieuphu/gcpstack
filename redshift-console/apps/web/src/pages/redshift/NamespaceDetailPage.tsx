import React, { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Header from '@cloudscape-design/components/header';
import Button from '@cloudscape-design/components/button';
import Container from '@cloudscape-design/components/container';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import Box from '@cloudscape-design/components/box';
import Spinner from '@cloudscape-design/components/spinner';
import {
  DestructiveActionDialog,
  ErrorPanel,
  ResourceSelector,
  ResourceStatusBadge,
  TagEditor,
  tagsListToRecord,
  tagsRecordToList,
  type TagItem,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey } from '../../hooks/useQueryKey';
import { usePagedResource } from '../../hooks/usePagedResource';

export const NamespaceDetailPage: React.FC = () => {
  const { name = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { client, scope, auth, addNotification } = useConsole();

  const [selectedRoles, setSelectedRoles] = useState<string[]>([]);
  const [defaultRole, setDefaultRole] = useState('');
  const [tags, setTags] = useState<TagItem[]>([]);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const nsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'namespace', name),
    queryFn: ({ signal }) => client.redshift.getNamespace(scope!, name, { signal }),
    enabled: Boolean(scope && name),
  });

  const rolesQuery = usePagedResource(
    awsQueryKey(scope, auth?.user.id, 'iam-roles'),
    (params, signal) => client.iam.listRoles(scope!, params, { signal }),
    { enabled: Boolean(scope) },
  );

  const ns = nsQuery.data?.data;

  useEffect(() => {
    if (ns) {
      setSelectedRoles(ns.iamRoles ?? []);
      setDefaultRole(ns.defaultIamRoleArn ?? '');
      setTags(tagsRecordToList(ns.tags));
    }
  }, [ns]);

  const updateRolesMutation = useMutation({
    mutationFn: () =>
      client.redshift.updateNamespaceRoles(scope!, name, {
        iamRoleArns: selectedRoles,
        defaultIamRoleArn: defaultRole || undefined,
      }),
    onSuccess: () => {
      addNotification({
        type: 'success',
        header: 'IAM roles updated',
        content: `Updated associated IAM roles for namespace "${name}".`,
      });
      void queryClient.invalidateQueries({
        queryKey: awsQueryKey(scope, auth?.user.id, 'namespace', name),
      });
    },
  });

  const updateTagsMutation = useMutation({
    mutationFn: () =>
      client.redshift.updateNamespace(scope!, name, {
        tags: tagsListToRecord(tags),
      }),
    onSuccess: () => {
      addNotification({
        type: 'success',
        header: 'Namespace tags saved',
        content: `Updated metadata tags on "${name}".`,
      });
      void queryClient.invalidateQueries({
        queryKey: awsQueryKey(scope, auth?.user.id, 'namespace', name),
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (opts: {
      createFinalSnapshot: boolean;
      finalSnapshotName?: string;
    }) => {
      const conf = await client.confirmations.create(scope!, {
        action: 'DELETE_NAMESPACE',
        resourceType: 'NAMESPACE',
        resourceName: name,
        ...opts,
      });
      return client.redshift.deleteNamespace(scope!, name, conf.data.confirmationId);
    },
    onSuccess: () => {
      addNotification({
        type: 'success',
        header: 'Namespace deletion requested',
        content: `Namespace "${name}" is being deleted.`,
      });
      navigate('/redshift/namespaces');
    },
  });

  if (nsQuery.isLoading) {
    return (
      <Container>
        <Spinner /> Loading namespace details...
      </Container>
    );
  }

  return (
    <SpaceBetween size="l">
      <Header
        variant="h1"
        description={ns?.namespaceArn}
        actions={
          <SpaceBetween direction="horizontal" size="xs">
            <Button onClick={() => void nsQuery.refetch()} iconName="refresh">
              Refresh
            </Button>
            <Button onClick={() => setDeleteOpen(true)}>Delete namespace</Button>
          </SpaceBetween>
        }
      >
        {name}
      </Header>

      {Boolean(nsQuery.error) && (
        <ErrorPanel error={nsQuery.error} onRetry={() => void nsQuery.refetch()} />
      )}

      {ns && (
        <>
          <Container header={<Header variant="h2">Namespace details</Header>}>
            <ColumnLayout columns={3} variant="text-grid">
              <div>
                <Box variant="awsui-key-label">Status</Box>
                <ResourceStatusBadge status={ns.status} awsStatus={ns.awsStatus} />
              </div>
              <div>
                <Box variant="awsui-key-label">Database name</Box>
                <div>{ns.databaseName}</div>
              </div>
              <div>
                <Box variant="awsui-key-label">Admin username</Box>
                <div>{ns.adminUsername}</div>
              </div>
              <div>
                <Box variant="awsui-key-label">Encryption</Box>
                <div>{ns.encryptionMode ?? 'AWS_MANAGED'}</div>
              </div>
              <div>
                <Box variant="awsui-key-label">KMS Key ID</Box>
                <div>{ns.kmsKeyId ?? 'AWS-owned key'}</div>
              </div>
              <div>
                <Box variant="awsui-key-label">Created</Box>
                <div>{new Date(ns.createdAt).toLocaleString()}</div>
              </div>
            </ColumnLayout>
          </Container>

          <Container
            header={
              <Header
                variant="h2"
                actions={
                  <Button
                    variant="primary"
                    loading={updateRolesMutation.isPending}
                    onClick={() => updateRolesMutation.mutate()}
                  >
                    Save IAM roles
                  </Button>
                }
              >
                Associated IAM roles
              </Header>
            }
          >
            <SpaceBetween size="m">
              {Boolean(updateRolesMutation.error) && (
                <ErrorPanel error={updateRolesMutation.error} />
              )}
              <ResourceSelector
                multiple
                label="IAM roles"
                options={rolesQuery.items.map((r) => ({
                  value: r.arn,
                  label: r.name,
                  description: r.arn,
                }))}
                values={selectedRoles}
                onChange={setSelectedRoles}
                loading={rolesQuery.isLoading}
                pagination={rolesQuery.pagination}
              />
              <ResourceSelector
                label="Default IAM role"
                options={selectedRoles.map((arn) => ({ value: arn, label: arn }))}
                value={defaultRole}
                onChange={setDefaultRole}
                disabled={selectedRoles.length === 0}
              />
            </SpaceBetween>
          </Container>

          <Container
            header={
              <Header
                variant="h2"
                actions={
                  <Button
                    loading={updateTagsMutation.isPending}
                    onClick={() => updateTagsMutation.mutate()}
                  >
                    Save tags
                  </Button>
                }
              >
                Tags
              </Header>
            }
          >
            <TagEditor tags={tags} onChange={setTags} />
          </Container>
        </>
      )}

      <DestructiveActionDialog
        visible={deleteOpen}
        title="Delete namespace"
        resourceType="namespace"
        resourceName={name}
        allowFinalSnapshot
        loading={deleteMutation.isPending}
        errorMessage={
          deleteMutation.error instanceof Error
            ? deleteMutation.error.message
            : undefined
        }
        impactSummary={[
          `Permanently removes namespace "${name}" and its warehouse storage.`,
          'Ensure all associated workgroups are removed first.',
        ]}
        onDismiss={() => setDeleteOpen(false)}
        onConfirm={(opts) => deleteMutation.mutate(opts)}
      />
    </SpaceBetween>
  );
};
