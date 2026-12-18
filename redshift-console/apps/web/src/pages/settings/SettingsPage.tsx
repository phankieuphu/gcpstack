import React, { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Header from '@cloudscape-design/components/header';
import Container from '@cloudscape-design/components/container';
import Tabs from '@cloudscape-design/components/tabs';
import Button from '@cloudscape-design/components/button';
import Modal from '@cloudscape-design/components/modal';
import Box from '@cloudscape-design/components/box';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import Select from '@cloudscape-design/components/select';
import ColumnLayout from '@cloudscape-design/components/column-layout';
import {
  ErrorPanel,
  PermissionGuard,
  ResourceStatusBadge,
  ResourceTable,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';

export const SettingsPage: React.FC = () => {
  const {
    client,
    auth,
    accounts,
    accountsLoading,
    regions,
    preferences,
    effectivePermissions,
    addNotification,
  } = useConsole();
  const queryClient = useQueryClient();

  const [registerOpen, setRegisterOpen] = useState(false);
  const [accountNumber, setAccountNumber] = useState('');
  const [alias, setAlias] = useState('');
  const [roleArn, setRoleArn] = useState('');
  const [defaultRegion, setDefaultRegion] = useState('us-east-1');

  const [prefDefaultAccount, setPrefDefaultAccount] = useState('');
  const [prefDefaultRegion, setPrefDefaultRegion] = useState('');
  const [prefDensity, setPrefDensity] = useState<'comfortable' | 'compact'>(
    'comfortable',
  );
  const [prefFontSize, setPrefFontSize] = useState('14');

  useEffect(() => {
    if (preferences) {
      setPrefDefaultAccount(preferences.defaultAccountId ?? '');
      setPrefDefaultRegion(preferences.defaultRegion ?? '');
      setPrefDensity(preferences.density ?? 'comfortable');
      setPrefFontSize(String(preferences.sqlEditorFontSize ?? 14));
    }
  }, [preferences]);

  const registerAccountMutation = useMutation({
    mutationFn: () =>
      client.accounts.register({
        accountNumber: accountNumber.trim(),
        alias: alias.trim() || undefined,
        roleArn: roleArn.trim(),
        defaultRegion: defaultRegion.trim() || undefined,
      }),
    onSuccess: (res) => {
      setRegisterOpen(false);
      setAccountNumber('');
      setAlias('');
      setRoleArn('');
      addNotification({
        type: 'success',
        header: 'AWS account registered',
        content: `Registered AWS account ${res.data.accountNumber}. Validate role assumption to activate.`,
      });
      void queryClient.invalidateQueries({ queryKey: ['accounts'] });
    },
  });

  const validateAccountMutation = useMutation({
    mutationFn: (id: string) => client.accounts.validate(id),
    onSuccess: (res) => {
      addNotification({
        type: res.data.valid ? 'success' : 'warning',
        header: res.data.valid
          ? 'STS role assumption verified'
          : 'Role validation failed',
        content:
          res.data.message ??
          (res.data.valid
            ? `Successfully assumed ${res.data.assumedRoleArn}.`
            : 'Unable to assume the configured IAM role.'),
      });
      void queryClient.invalidateQueries({ queryKey: ['accounts'] });
    },
  });

  const savePreferencesMutation = useMutation({
    mutationFn: () =>
      client.preferences.update({
        defaultAccountId: prefDefaultAccount || undefined,
        defaultRegion: prefDefaultRegion || undefined,
        density: prefDensity,
        sqlEditorFontSize: Number(prefFontSize) || 14,
      }),
    onSuccess: () => {
      addNotification({
        type: 'success',
        header: 'Preferences updated',
        content: 'Your console defaults have been saved.',
      });
      void queryClient.invalidateQueries({ queryKey: ['preferences'] });
    },
  });

  return (
    <SpaceBetween size="l">
      <Header
        variant="h1"
        description="Manage AWS STS role connections, authorized regions, and personal console preferences."
      >
        Console Settings
      </Header>

      <Tabs
        tabs={[
          {
            id: 'accounts',
            label: 'AWS accounts & STS roles',
            content: (
              <ResourceTable
                title="Authorized AWS Accounts"
                description="Backend services assume these IAM roles via AWS STS temporary credentials."
                items={accounts}
                trackBy="id"
                loading={accountsLoading}
                actions={
                  <PermissionGuard
                    requiredPermission="accounts:manage"
                    grantedPermissions={effectivePermissions}
                    mode="hide"
                  >
                    <Button
                      variant="primary"
                      onClick={() => setRegisterOpen(true)}
                    >
                      Register AWS account
                    </Button>
                  </PermissionGuard>
                }
                columnDefinitions={[
                  {
                    id: 'alias',
                    header: 'Alias',
                    cell: (a) => a.alias ?? '—',
                  },
                  {
                    id: 'number',
                    header: 'Account ID',
                    cell: (a) => <code>{a.accountNumber}</code>,
                  },
                  {
                    id: 'roleArn',
                    header: 'STS Role ARN',
                    cell: (a) => <code>{a.roleArn}</code>,
                  },
                  {
                    id: 'status',
                    header: 'Status',
                    cell: (a) => <ResourceStatusBadge status={a.status} />,
                  },
                  {
                    id: 'actions',
                    header: 'Validation',
                    cell: (a) => (
                      <Button
                        variant="inline-link"
                        loading={validateAccountMutation.isPending}
                        onClick={() => validateAccountMutation.mutate(a.id)}
                      >
                        Validate STS role
                      </Button>
                    ),
                  },
                ]}
                emptyTitle="No AWS accounts configured"
                emptyDescription="Register an AWS account with an STS trust role to start managing Redshift Serverless."
                emptyActionLabel="Register AWS account"
                onEmptyAction={() => setRegisterOpen(true)}
              />
            ),
          },
          {
            id: 'preferences',
            label: 'User preferences',
            content: (
              <Container
                header={
                  <Header
                    variant="h2"
                    actions={
                      <Button
                        variant="primary"
                        loading={savePreferencesMutation.isPending}
                        onClick={() => savePreferencesMutation.mutate()}
                      >
                        Save preferences
                      </Button>
                    }
                  >
                    Console defaults
                  </Header>
                }
              >
                <SpaceBetween size="m">
                  {Boolean(savePreferencesMutation.error) && (
                    <ErrorPanel error={savePreferencesMutation.error} />
                  )}
                  <ColumnLayout columns={2}>
                    <FormField label="Default AWS account">
                      <Select
                        selectedOption={
                          accounts
                            .filter((a) => a.id === prefDefaultAccount)
                            .map((a) => ({
                              value: a.id,
                              label: a.alias
                                ? `${a.alias} (${a.accountNumber})`
                                : a.accountNumber,
                            }))[0] ?? null
                        }
                        options={accounts.map((a) => ({
                          value: a.id,
                          label: a.alias
                            ? `${a.alias} (${a.accountNumber})`
                            : a.accountNumber,
                        }))}
                        onChange={({ detail }) =>
                          setPrefDefaultAccount(detail.selectedOption.value ?? '')
                        }
                      />
                    </FormField>
                    <FormField label="Default AWS region">
                      <Select
                        selectedOption={
                          regions
                            .filter((r) => r.code === prefDefaultRegion)
                            .map((r) => ({
                              value: r.code,
                              label: `${r.name} (${r.code})`,
                            }))[0] ?? null
                        }
                        options={regions.map((r) => ({
                          value: r.code,
                          label: `${r.name} (${r.code})`,
                        }))}
                        onChange={({ detail }) =>
                          setPrefDefaultRegion(detail.selectedOption.value ?? '')
                        }
                      />
                    </FormField>
                  </ColumnLayout>
                  <ColumnLayout columns={2}>
                    <FormField label="UI density">
                      <Select
                        selectedOption={{ value: prefDensity, label: prefDensity }}
                        options={[
                          { value: 'comfortable', label: 'comfortable' },
                          { value: 'compact', label: 'compact' },
                        ]}
                        onChange={({ detail }) =>
                          setPrefDensity(
                            detail.selectedOption.value as 'comfortable' | 'compact',
                          )
                        }
                      />
                    </FormField>
                    <FormField label="SQL editor font size (px)">
                      <Input
                        type="number"
                        value={prefFontSize}
                        onChange={({ detail }) => setPrefFontSize(detail.value)}
                      />
                    </FormField>
                  </ColumnLayout>
                </SpaceBetween>
              </Container>
            ),
          },
          {
            id: 'identity',
            label: 'Identity & roles',
            content: (
              <Container header={<Header variant="h2">Active OIDC session</Header>}>
                <ColumnLayout columns={2} variant="text-grid">
                  <div>
                    <Box variant="awsui-key-label">User</Box>
                    <div>{auth?.user.email ?? '—'}</div>
                  </div>
                  <div>
                    <Box variant="awsui-key-label">Organization</Box>
                    <div>{auth?.user.organizationName ?? auth?.user.organizationId ?? '—'}</div>
                  </div>
                  <div>
                    <Box variant="awsui-key-label">Assigned roles</Box>
                    <div>{auth?.roles.join(', ') || 'None'}</div>
                  </div>
                  <div>
                    <Box variant="awsui-key-label">Effective permissions</Box>
                    <div>{effectivePermissions.join(', ') || 'None'}</div>
                  </div>
                </ColumnLayout>
              </Container>
            ),
          },
        ]}
      />

      <Modal

        closeAriaLabel="Close dialog"
        visible={registerOpen}
        onDismiss={() => setRegisterOpen(false)}
        header="Register AWS account connection"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setRegisterOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={registerAccountMutation.isPending}
                disabled={!/^\d{12}$/.test(accountNumber.trim()) || !roleArn.trim()}
                onClick={() => registerAccountMutation.mutate()}
              >
                Register account
              </Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          {Boolean(registerAccountMutation.error) && (
            <ErrorPanel error={registerAccountMutation.error} />
          )}
          <FormField
            label="12-digit AWS account ID"
            errorText={
              accountNumber && !/^\d{12}$/.test(accountNumber.trim())
                ? 'Enter a valid 12-digit AWS account number.'
                : undefined
            }
          >
            <Input
              value={accountNumber}
              placeholder="123456789012"
              onChange={({ detail }) => setAccountNumber(detail.value)}
            />
          </FormField>
          <FormField label="Account alias">
            <Input
              value={alias}
              placeholder="analytics-sandbox"
              onChange={({ detail }) => setAlias(detail.value)}
            />
          </FormField>
          <FormField label="Assumed IAM Role ARN">
            <Input
              value={roleArn}
              placeholder="arn:aws:iam::123456789012:role/RedshiftConsoleAccessRole"
              onChange={({ detail }) => setRoleArn(detail.value)}
            />
          </FormField>
          <FormField label="Default region">
            <Input
              value={defaultRegion}
              onChange={({ detail }) => setDefaultRegion(detail.value)}
            />
          </FormField>
        </SpaceBetween>
      </Modal>
    </SpaceBetween>
  );
};
