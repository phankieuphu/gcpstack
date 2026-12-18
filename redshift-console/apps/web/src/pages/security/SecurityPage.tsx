import React, { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Header from '@cloudscape-design/components/header';
import Container from '@cloudscape-design/components/container';
import Tabs from '@cloudscape-design/components/tabs';
import Toggle from '@cloudscape-design/components/toggle';
import Button from '@cloudscape-design/components/button';
import Modal from '@cloudscape-design/components/modal';
import Box from '@cloudscape-design/components/box';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import Select from '@cloudscape-design/components/select';
import Checkbox from '@cloudscape-design/components/checkbox';
import {
  ErrorPanel,
  ResourceSelector,
  ResourceTable,
  SecurityWarningPanel,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey } from '../../hooks/useQueryKey';
import { fetchAllPages } from '../../hooks/usePagedResource';

export const SecurityPage: React.FC = () => {
  const { client, scope, auth, addNotification } = useConsole();
  const queryClient = useQueryClient();

  const [selectedNamespace, setSelectedNamespace] = useState('');
  const [requireSsl, setRequireSsl] = useState(true);
  const [auditLogging, setAuditLogging] = useState(true);

  const [secretOpen, setSecretOpen] = useState(false);
  const [secretName, setSecretName] = useState('');
  const [secretUser, setSecretUser] = useState('');

  const [principalOpen, setPrincipalOpen] = useState(false);
  const [principalName, setPrincipalName] = useState('');
  const [principalType, setPrincipalType] = useState<'USER' | 'ROLE'>('USER');
  const [readOnly, setReadOnly] = useState(true);

  const namespacesQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'namespaces-all'),
    queryFn: ({ signal }) =>
      fetchAllPages((params) => client.redshift.listNamespaces(scope!, params, { signal })),
    enabled: Boolean(scope),
  });

  useEffect(() => {
    const first = namespacesQuery.data?.data[0]?.name;
    if (!selectedNamespace && first) {
      setSelectedNamespace(first);
    }
  }, [namespacesQuery.data, selectedNamespace]);

  const nsSecurityQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'ns-security', selectedNamespace),
    queryFn: ({ signal }) =>
      client.security.getNamespaceSecurity(scope!, selectedNamespace, { signal }),
    enabled: Boolean(scope && selectedNamespace),
  });

  useEffect(() => {
    if (nsSecurityQuery.data?.data) {
      setRequireSsl(nsSecurityQuery.data.data.requireSsl);
      setAuditLogging(nsSecurityQuery.data.data.auditLogging);
    }
  }, [nsSecurityQuery.data]);

  const kmsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'kms-keys'),
    queryFn: ({ signal }) => client.security.listKmsKeys(scope!, { signal }),
    enabled: Boolean(scope),
  });

  const secretsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'secrets'),
    queryFn: ({ signal }) =>
      fetchAllPages((params) => client.security.listSecrets(scope!, params, { signal })),
    enabled: Boolean(scope),
  });

  const principalsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'db-principals', selectedNamespace),
    queryFn: ({ signal }) =>
      client.security.listDatabasePrincipals(scope!, selectedNamespace, {
        signal,
      }),
    enabled: Boolean(scope && selectedNamespace),
  });

  const saveSecurityMutation = useMutation({
    mutationFn: () =>
      client.security.updateNamespaceSecurity(scope!, selectedNamespace, {
        requireSsl,
        auditLogging,
      }),
    onSuccess: () => {
      addNotification({
        type: 'success',
        header: 'Security posture updated',
        content: `Updated SSL and audit settings for "${selectedNamespace}".`,
      });
      void nsSecurityQuery.refetch();
    },
  });

  const createSecretMutation = useMutation({
    mutationFn: () =>
      client.security.createSecret(scope!, {
        name: secretName.trim(),
        username: secretUser.trim(),
      }),
    onSuccess: (res) => {
      setSecretOpen(false);
      setSecretName('');
      setSecretUser('');
      addNotification({
        type: 'success',
        header: 'Managed secret created',
        content: `Created AWS Secrets Manager reference "${res.data.name}". Secret values are never returned to the browser.`,
      });
      void queryClient.invalidateQueries({
        queryKey: awsQueryKey(scope, auth?.user.id, 'secrets'),
      });
    },
  });

  const createPrincipalMutation = useMutation({
    mutationFn: () =>
      client.security.createDatabasePrincipal(scope!, {
        namespaceName: selectedNamespace,
        name: principalName.trim(),
        type: principalType,
        readOnly,
      }),
    onSuccess: (res) => {
      setPrincipalOpen(false);
      setPrincipalName('');
      addNotification({
        type: 'success',
        header: 'Database principal creation started',
        content: `Operation ${res.data.operationId} is creating database ${principalType.toLowerCase()} "${principalName.trim()}".`,
      });
      void principalsQuery.refetch();
    },
  });

  return (
    <SpaceBetween size="l">
      <Header
        variant="h1"
        description="Manage encryption keys, Secrets Manager references, SSL enforcement, and Redshift database principals."
      >
        Security & Access Control
      </Header>

      <Tabs
        tabs={[
          {
            id: 'namespace-security',
            label: 'Namespace security',
            content: (
              <SpaceBetween size="m">
                <SecurityWarningPanel
                  warnings={[
                    ...(!requireSsl
                      ? [
                          {
                            id: 'ssl-off',
                            severity: 'warning' as const,
                            title: 'SSL not enforced',
                            message:
                              'Require SSL/TLS connections to protect query traffic in transit.',
                          },
                        ]
                      : []),
                    ...(!auditLogging
                      ? [
                          {
                            id: 'audit-off',
                            severity: 'info' as const,
                            title: 'Audit logging disabled',
                            message:
                              'Enable audit log exports for compliance visibility.',
                          },
                        ]
                      : []),
                  ]}
                />

                <Container
                  header={
                    <Header
                      variant="h2"
                      actions={
                        <Button
                          variant="primary"
                          disabled={!selectedNamespace}
                          loading={saveSecurityMutation.isPending}
                          onClick={() => saveSecurityMutation.mutate()}
                        >
                          Save settings
                        </Button>
                      }
                    >
                      Transport & auditing controls
                    </Header>
                  }
                >
                  <SpaceBetween size="m">
                    {Boolean(saveSecurityMutation.error) && (
                      <ErrorPanel error={saveSecurityMutation.error} />
                    )}
                    <ResourceSelector
                      label="Namespace"
                      options={(namespacesQuery.data?.data ?? []).map((n) => ({
                        value: n.name,
                        label: n.name,
                      }))}
                      value={selectedNamespace}
                      onChange={setSelectedNamespace}
                    />
                    <Toggle
                      checked={requireSsl}
                      onChange={({ detail }) => setRequireSsl(detail.checked)}
                    >
                      Enforce SSL/TLS connections (require_ssl)
                    </Toggle>
                    <Toggle
                      checked={auditLogging}
                      onChange={({ detail }) => setAuditLogging(detail.checked)}
                    >
                      Enable database audit logging
                    </Toggle>
                  </SpaceBetween>
                </Container>
              </SpaceBetween>
            ),
          },
          {
            id: 'kms',
            label: 'KMS encryption keys',
            content: (
              <ResourceTable
                title="Usable KMS Keys"
                items={kmsQuery.data?.data ?? []}
                trackBy="keyId"
                loading={kmsQuery.isLoading}
                error={kmsQuery.error}
                onRefresh={() => void kmsQuery.refetch()}
                columnDefinitions={[
                  { id: 'alias', header: 'Alias', cell: (k) => k.alias ?? '—' },
                  { id: 'id', header: 'Key ID', cell: (k) => <code>{k.keyId}</code> },
                  { id: 'manager', header: 'Manager', cell: (k) => k.manager },
                  { id: 'state', header: 'State', cell: (k) => k.keyState },
                ]}
                emptyTitle="No KMS keys available"
                emptyDescription="Authorized KMS keys in the selected account and region appear here."
              />
            ),
          },
          {
            id: 'secrets',
            label: 'Managed credentials',
            content: (
              <ResourceTable
                title="AWS Secrets Manager References"
                description="Only secret metadata and ARNs are displayed; plaintext credentials are never exposed."
                items={secretsQuery.data?.data ?? []}
                trackBy="arn"
                loading={secretsQuery.isLoading}
                error={secretsQuery.error}
                onRefresh={() => void secretsQuery.refetch()}
                actions={
                  <Button variant="primary" onClick={() => setSecretOpen(true)}>
                    Create managed secret
                  </Button>
                }
                columnDefinitions={[
                  { id: 'name', header: 'Secret name', cell: (s) => s.name },
                  { id: 'arn', header: 'ARN', cell: (s) => <code>{s.arn}</code> },
                  {
                    id: 'rotated',
                    header: 'Last rotated',
                    cell: (s) =>
                      s.lastRotatedAt
                        ? new Date(s.lastRotatedAt).toLocaleString()
                        : 'Not rotated',
                  },
                ]}
                emptyTitle="No secret references found"
                emptyDescription="Create an AWS-managed secret for database or RDS federation credentials."
              />
            ),
          },
          {
            id: 'principals',
            label: 'Database users & roles',
            content: (
              <ResourceTable
                title="Redshift Database Principals"
                description="Read-only SQL access is enforced via Redshift database grants and restricted principals."
                items={principalsQuery.data?.data ?? []}
                trackBy="name"
                loading={principalsQuery.isLoading}
                error={principalsQuery.error}
                onRefresh={() => void principalsQuery.refetch()}
                actions={
                  <Button
                    variant="primary"
                    disabled={!selectedNamespace}
                    onClick={() => setPrincipalOpen(true)}
                  >
                    Create principal
                  </Button>
                }
                columnDefinitions={[
                  { id: 'name', header: 'Principal', cell: (p) => p.name },
                  { id: 'type', header: 'Type', cell: (p) => p.type },
                  { id: 'ns', header: 'Namespace', cell: (p) => p.namespaceName },
                  {
                    id: 'ro',
                    header: 'Access mode',
                    cell: (p) => (p.readOnly === undefined ? '—' : p.readOnly ? 'Read-only' : 'Read/Write'),
                  },
                ]}
                emptyTitle="No database principals listed"
                emptyDescription="Create a database user or role to enforce granular SQL permissions."
              />
            ),
          },
        ]}
      />

      <Modal

        closeAriaLabel="Close dialog"
        visible={secretOpen}
        onDismiss={() => setSecretOpen(false)}
        header="Create managed credential in Secrets Manager"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setSecretOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={createSecretMutation.isPending}
                disabled={!secretName.trim() || !secretUser.trim()}
                onClick={() => createSecretMutation.mutate()}
              >
                Create secret
              </Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          {Boolean(createSecretMutation.error) && (
            <ErrorPanel error={createSecretMutation.error} />
          )}
          <FormField label="Secret name">
            <Input
              value={secretName}
              placeholder="redshift/analytics/analyst-ro"
              onChange={({ detail }) => setSecretName(detail.value)}
            />
          </FormField>
          <FormField label="Database username">
            <Input
              value={secretUser}
              placeholder="analyst_ro"
              onChange={({ detail }) => setSecretUser(detail.value)}
            />
          </FormField>
        </SpaceBetween>
      </Modal>

      <Modal

        closeAriaLabel="Close dialog"
        visible={principalOpen}
        onDismiss={() => setPrincipalOpen(false)}
        header="Create database user or role"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setPrincipalOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={createPrincipalMutation.isPending}
                disabled={!principalName.trim() || !selectedNamespace}
                onClick={() => createPrincipalMutation.mutate()}
              >
                Create principal
              </Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          {Boolean(createPrincipalMutation.error) && (
            <ErrorPanel error={createPrincipalMutation.error} />
          )}
          <FormField label="Principal type">
            <Select
              selectedOption={{ value: principalType, label: principalType }}
              options={[
                { value: 'USER', label: 'USER' },
                { value: 'ROLE', label: 'ROLE' },
              ]}
              onChange={({ detail }) =>
                setPrincipalType(detail.selectedOption.value as 'USER' | 'ROLE')
              }
            />
          </FormField>
          <FormField label="Name">
            <Input
              value={principalName}
              placeholder="bi_reader"
              onChange={({ detail }) => setPrincipalName(detail.value)}
            />
          </FormField>
          <Checkbox
            checked={readOnly}
            onChange={({ detail }) => setReadOnly(detail.checked)}
          >
            Enforce read-only database grants
          </Checkbox>
        </SpaceBetween>
      </Modal>
    </SpaceBetween>
  );
};
