import React, { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Header from '@cloudscape-design/components/header';
import Button from '@cloudscape-design/components/button';
import Container from '@cloudscape-design/components/container';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import Box from '@cloudscape-design/components/box';
import FormField from '@cloudscape-design/components/form-field';
import Select from '@cloudscape-design/components/select';
import Toggle from '@cloudscape-design/components/toggle';
import Checkbox from '@cloudscape-design/components/checkbox';
import Spinner from '@cloudscape-design/components/spinner';
import {
  DestructiveActionDialog,
  ErrorPanel,
  ResourceStatusBadge,
  SecurityWarningPanel,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey } from '../../hooks/useQueryKey';

const RPU_CHOICES = [8, 16, 32, 64, 128, 256, 512];

export const WorkgroupDetailPage: React.FC = () => {
  const { name = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { client, scope, auth, addNotification } = useConsole();

  const [baseCapacity, setBaseCapacity] = useState(32);
  const [maxCapacity, setMaxCapacity] = useState(128);
  const [publiclyAccessible, setPubliclyAccessible] = useState(false);
  const [costAcknowledged, setCostAcknowledged] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const wgQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'workgroup', name),
    queryFn: ({ signal }) => client.redshift.getWorkgroup(scope!, name, { signal }),
    enabled: Boolean(scope && name),
  });

  const endpointQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'workgroup-endpoint', name),
    queryFn: ({ signal }) =>
      client.redshift.getWorkgroupEndpoint(scope!, name, { signal }),
    enabled: Boolean(scope && name),
  });

  const wg = wgQuery.data?.data;
  const endpoint = endpointQuery.data?.data;

  useEffect(() => {
    if (wg) {
      setBaseCapacity(wg.baseCapacity);
      setMaxCapacity(wg.maxCapacity ?? wg.baseCapacity);
      setPubliclyAccessible(wg.publiclyAccessible);
    }
  }, [wg]);

  const capacityIncreased = Boolean(
    wg &&
      (baseCapacity > wg.baseCapacity ||
        maxCapacity > (wg.maxCapacity ?? wg.baseCapacity)),
  );

  const updateMutation = useMutation({
    mutationFn: () =>
      client.redshift.updateWorkgroup(scope!, name, {
        baseCapacity,
        maxCapacity,
        publiclyAccessible,
        costAcknowledged: capacityIncreased ? costAcknowledged : undefined,
      }),
    onSuccess: () => {
      setCostAcknowledged(false);
      addNotification({
        type: 'success',
        header: 'Workgroup updated',
        content: `Capacity and connectivity settings updated for "${name}".`,
      });
      void queryClient.invalidateQueries({
        queryKey: awsQueryKey(scope, auth?.user.id, 'workgroup', name),
      });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async () => {
      const conf = await client.confirmations.create(scope!, {
        action: 'DELETE_WORKGROUP',
        resourceType: 'WORKGROUP',
        resourceName: name,
      });
      return client.redshift.deleteWorkgroup(scope!, name, conf.data.confirmationId);
    },
    onSuccess: () => {
      addNotification({
        type: 'success',
        header: 'Workgroup deleted',
        content: `Workgroup "${name}" deletion initiated.`,
      });
      navigate('/redshift/workgroups');
    },
  });

  if (wgQuery.isLoading) {
    return (
      <Container>
        <Spinner /> Loading workgroup details...
      </Container>
    );
  }

  return (
    <SpaceBetween size="l">
      <Header
        variant="h1"
        description={wg?.workgroupArn}
        actions={
          <SpaceBetween direction="horizontal" size="xs">
            <Button
              onClick={() =>
                navigate(`/redshift/query-editor?workgroup=${encodeURIComponent(name)}`)
              }
            >
              Query data
            </Button>
            <Button onClick={() => setDeleteOpen(true)}>Delete workgroup</Button>
          </SpaceBetween>
        }
      >
        {name}
      </Header>

      {Boolean(wgQuery.error) && (
        <ErrorPanel error={wgQuery.error} onRetry={() => void wgQuery.refetch()} />
      )}

      {wg && (
        <>
          <SecurityWarningPanel
            warnings={
              publiclyAccessible
                ? [
                    {
                      id: 'wg-public',
                      severity: 'warning',
                      title: 'Public accessibility enabled',
                      message:
                        'Private VPC connectivity is recommended to limit network exposure.',
                    },
                  ]
                : []
            }
          />

          <Container header={<Header variant="h2">Workgroup summary</Header>}>
            <ColumnLayout columns={3} variant="text-grid">
              <div>
                <Box variant="awsui-key-label">Status</Box>
                <ResourceStatusBadge status={wg.status} awsStatus={wg.awsStatus} />
              </div>
              <div>
                <Box variant="awsui-key-label">Namespace</Box>
                <div>{wg.namespaceName}</div>
              </div>
              <div>
                <Box variant="awsui-key-label">Require SSL</Box>
                <div>{wg.requireSsl === undefined ? '—' : wg.requireSsl ? 'Yes' : 'No'}</div>
              </div>
              <div>
                <Box variant="awsui-key-label">Subnets</Box>
                <div>{wg.subnetIds?.join(', ') ?? '—'}</div>
              </div>
              <div>
                <Box variant="awsui-key-label">Security groups</Box>
                <div>{wg.securityGroupIds?.join(', ') ?? '—'}</div>
              </div>
              <div>
                <Box variant="awsui-key-label">Created</Box>
                <div>{new Date(wg.createdAt).toLocaleString()}</div>
              </div>
            </ColumnLayout>
          </Container>

          <Container header={<Header variant="h2">Connection endpoint</Header>}>
            {endpoint ? (
              <ColumnLayout columns={2} variant="text-grid">
                <div>
                  <Box variant="awsui-key-label">Address & port</Box>
                  <code>
                    {endpoint.address}:{endpoint.port}
                  </code>
                </div>
                <div>
                  <Box variant="awsui-key-label">JDBC URL</Box>
                  <code>{endpoint.jdbcUrl}</code>
                </div>
              </ColumnLayout>
            ) : (
              <Box color="text-body-secondary">
                Endpoint details are unavailable while the workgroup is provisioning.
              </Box>
            )}
          </Container>

          <Container
            header={
              <Header
                variant="h2"
                actions={
                  <Button
                    variant="primary"
                    loading={updateMutation.isPending}
                    disabled={capacityIncreased && !costAcknowledged}
                    onClick={() => updateMutation.mutate()}
                  >
                    Save configuration
                  </Button>
                }
              >
                Capacity & networking controls
              </Header>
            }
          >
            <SpaceBetween size="m">
              {Boolean(updateMutation.error) && (
                <ErrorPanel error={updateMutation.error} />
              )}
              <ColumnLayout columns={2}>
                <FormField label="Base capacity (RPUs)">
                  <Select
                    selectedOption={{
                      value: String(baseCapacity),
                      label: `${baseCapacity} RPUs`,
                    }}
                    options={RPU_CHOICES.map((v) => ({
                      value: String(v),
                      label: `${v} RPUs`,
                    }))}
                    onChange={({ detail }) => {
                      const next = Number(detail.selectedOption.value);
                      setBaseCapacity(next);
                      if (maxCapacity < next) setMaxCapacity(next);
                    }}
                  />
                </FormField>
                <FormField label="Maximum capacity (RPUs)">
                  <Select
                    selectedOption={{
                      value: String(maxCapacity),
                      label: `${maxCapacity} RPUs`,
                    }}
                    options={RPU_CHOICES.filter((v) => v >= baseCapacity).map(
                      (v) => ({ value: String(v), label: `${v} RPUs` }),
                    )}
                    onChange={({ detail }) =>
                      setMaxCapacity(Number(detail.selectedOption.value))
                    }
                  />
                </FormField>
              </ColumnLayout>
              <Toggle
                checked={publiclyAccessible}
                onChange={({ detail }) => setPubliclyAccessible(detail.checked)}
              >
                Publicly accessible endpoint
              </Toggle>
              {capacityIncreased && (
                <Checkbox
                  checked={costAcknowledged}
                  onChange={({ detail }) => setCostAcknowledged(detail.checked)}
                >
                  I acknowledge that increasing capacity increases Redshift Serverless charges.
                </Checkbox>
              )}
            </SpaceBetween>
          </Container>
        </>
      )}

      <DestructiveActionDialog
        visible={deleteOpen}
        title="Delete workgroup"
        resourceType="workgroup"
        resourceName={name}
        loading={deleteMutation.isPending}
        errorMessage={
          deleteMutation.error instanceof Error
            ? deleteMutation.error.message
            : undefined
        }
        impactSummary={[
          `Removes workgroup "${name}" and terminates active connections.`,
          'Namespace storage remains intact.',
        ]}
        onDismiss={() => setDeleteOpen(false)}
        onConfirm={() => deleteMutation.mutate()}
      />
    </SpaceBetween>
  );
};
