import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';
import Modal from '@cloudscape-design/components/modal';
import Box from '@cloudscape-design/components/box';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import Select from '@cloudscape-design/components/select';
import Container from '@cloudscape-design/components/container';
import Header from '@cloudscape-design/components/header';
import type { SecurityGroup } from '@redshift-console/api-client';
import {
  DestructiveActionDialog,
  ErrorPanel,
  ResourceSelector,
  ResourceTable,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey } from '../../hooks/useQueryKey';

export const SecurityGroupsPage: React.FC = () => {
  const { client, scope, auth, addNotification } = useConsole();
  const queryClient = useQueryClient();

  const [selected, setSelected] = useState<SecurityGroup[]>([]);
  const [createOpen, setCreateOpen] = useState(false);
  const [vpcId, setVpcId] = useState('');
  const [groupName, setGroupName] = useState('');
  const [description, setDescription] = useState('');

  const [ruleOpen, setRuleOpen] = useState(false);
  const [ruleToRemove, setRuleToRemove] = useState<{ groupId: string; ruleId: string } | null>(
    null,
  );
  const [direction, setDirection] = useState<'INGRESS' | 'EGRESS'>('INGRESS');
  const [protocol, setProtocol] = useState('tcp');
  const [fromPort, setFromPort] = useState('5439');
  const [toPort, setToPort] = useState('5439');
  const [cidr, setCidr] = useState('10.0.0.0/16');

  const vpcsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'vpcs'),
    queryFn: ({ signal }) => client.network.listVpcs(scope!, undefined, { signal }),
    enabled: Boolean(scope),
  });

  const sgQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'security-groups'),
    queryFn: ({ signal }) =>
      client.network.listSecurityGroups(scope!, undefined, { signal }),
    enabled: Boolean(scope),
  });

  const createSgMutation = useMutation({
    mutationFn: () =>
      client.network.createSecurityGroup(scope!, {
        vpcId,
        groupName: groupName.trim(),
        description: description.trim(),
      }),
    onSuccess: (res) => {
      setCreateOpen(false);
      setGroupName('');
      setDescription('');
      addNotification({
        type: 'success',
        header: 'Security group created',
        content: `Created ${res.data.groupId}.`,
      });
      void queryClient.invalidateQueries({
        queryKey: awsQueryKey(scope, auth?.user.id, 'security-groups'),
      });
    },
  });

  const activeSg = selected[0];

  const addRuleMutation = useMutation({
    mutationFn: () =>
      client.network.addSecurityGroupRule(scope!, activeSg!.groupId, {
        direction,
        protocol,
        fromPort: Number(fromPort),
        toPort: Number(toPort),
        cidr: cidr.trim(),
      }),
    onSuccess: () => {
      setRuleOpen(false);
      addNotification({
        type: 'success',
        header: 'Security group rule added',
        content: `Added ${direction} rule on port ${fromPort}–${toPort}.`,
      });
      void sgQuery.refetch();
    },
  });

  const removeRuleMutation = useMutation({
    mutationFn: async ({ groupId, ruleId }: { groupId: string; ruleId: string }) => {
      const conf = await client.confirmations.create(scope!, {
        action: 'DELETE_SECURITY_GROUP_RULE',
        resourceType: 'SECURITY_GROUP_RULE',
        resourceName: `${groupId}/${ruleId}`,
      });
      return client.network.removeSecurityGroupRule(
        scope!,
        groupId,
        ruleId,
        conf.data.confirmationId,
      );
    },
    onSuccess: () => {
      setRuleToRemove(null);
      addNotification({
        type: 'info',
        header: 'Rule removed',
        content: 'Security group rule deleted.',
      });
      void sgQuery.refetch();
    },
  });

  return (
    <SpaceBetween size="l">
      <ResourceTable
        title="Security Groups"
        description="Manage VPC firewall rules controlling access to Redshift Serverless port 5439."
        items={sgQuery.data?.data ?? []}
        trackBy="groupId"
        loading={sgQuery.isLoading}
        refreshing={sgQuery.isFetching}
        error={sgQuery.error}
        onRefresh={() => void sgQuery.refetch()}
        selectionType="single"
        selectedItems={selected}
        onSelectionChange={setSelected}
        actions={
          <SpaceBetween direction="horizontal" size="xs">
            <Button disabled={!activeSg} onClick={() => setRuleOpen(true)}>
              Add rule
            </Button>
            <Button variant="primary" onClick={() => setCreateOpen(true)}>
              Create security group
            </Button>
          </SpaceBetween>
        }
        columnDefinitions={[
          { id: 'id', header: 'Group ID', cell: (sg) => <code>{sg.groupId}</code> },
          { id: 'name', header: 'Name', cell: (sg) => sg.groupName },
          { id: 'vpc', header: 'VPC', cell: (sg) => <code>{sg.vpcId}</code> },
          { id: 'rules', header: 'Rules', cell: (sg) => sg.rules.length },
          { id: 'desc', header: 'Description', cell: (sg) => sg.description },
        ]}
        emptyTitle="No security groups found"
        emptyDescription="Create a security group within your Redshift VPC."
      />

      {activeSg && (
        <Container
          header={
            <Header
              variant="h2"
              actions={
                <Button onClick={() => setRuleOpen(true)}>Add rule</Button>
              }
            >
              Rules for {activeSg.groupName} ({activeSg.groupId})
            </Header>
          }
        >
          <ResourceTable
            variant="embedded"
            title="Ingress & Egress rules"
            items={activeSg.rules}
            trackBy="ruleId"
            columnDefinitions={[
              { id: 'dir', header: 'Direction', cell: (r) => r.direction },
              { id: 'proto', header: 'Protocol', cell: (r) => r.protocol },
              {
                id: 'ports',
                header: 'Port range',
                cell: (r) => `${r.fromPort}–${r.toPort}`,
              },
              {
                id: 'source',
                header: 'Source / Destination',
                cell: (r) => r.cidr ?? r.referencedGroupId ?? '—',
              },
              {
                id: 'action',
                header: 'Action',
                cell: (r) => (
                  <Button
                    variant="inline-link"
                    onClick={() =>
                      setRuleToRemove({ groupId: activeSg.groupId, ruleId: r.ruleId })
                    }
                  >
                    Remove
                  </Button>
                ),
              },
            ]}
            emptyTitle="No rules defined"
            emptyDescription="Add an ingress rule for authorized VPC CIDR ranges."
          />
        </Container>
      )}

      <Modal

        closeAriaLabel="Close dialog"
        visible={createOpen}
        onDismiss={() => setCreateOpen(false)}
        header="Create security group"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setCreateOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={createSgMutation.isPending}
                disabled={!vpcId || !groupName.trim() || !description.trim()}
                onClick={() => createSgMutation.mutate()}
              >
                Create
              </Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          {Boolean(createSgMutation.error) && (
            <ErrorPanel error={createSgMutation.error} />
          )}
          <ResourceSelector
            label="VPC"
            options={(vpcsQuery.data?.data ?? []).map((v) => ({
              value: v.vpcId,
              label: v.name ? `${v.name} (${v.vpcId})` : v.vpcId,
            }))}
            value={vpcId}
            onChange={setVpcId}
          />
          <FormField label="Group name">
            <Input
              value={groupName}
              placeholder="redshift-private-sg"
              onChange={({ detail }) => setGroupName(detail.value)}
            />
          </FormField>
          <FormField label="Description">
            <Input
              value={description}
              placeholder="Private VPC access for Redshift Serverless"
              onChange={({ detail }) => setDescription(detail.value)}
            />
          </FormField>
        </SpaceBetween>
      </Modal>

      <Modal

        closeAriaLabel="Close dialog"
        visible={ruleOpen}
        onDismiss={() => setRuleOpen(false)}
        header="Add security group rule"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setRuleOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={addRuleMutation.isPending}
                disabled={!cidr.trim()}
                onClick={() => addRuleMutation.mutate()}
              >
                Add rule
              </Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          {Boolean(addRuleMutation.error) && (
            <ErrorPanel error={addRuleMutation.error} />
          )}
          <FormField label="Direction">
            <Select
              selectedOption={{ value: direction, label: direction }}
              options={[
                { value: 'INGRESS', label: 'INGRESS' },
                { value: 'EGRESS', label: 'EGRESS' },
              ]}
              onChange={({ detail }) =>
                setDirection(detail.selectedOption.value as 'INGRESS' | 'EGRESS')
              }
            />
          </FormField>
          <FormField label="Protocol">
            <Input
              value={protocol}
              onChange={({ detail }) => setProtocol(detail.value)}
            />
          </FormField>
          <FormField label="From port">
            <Input
              type="number"
              value={fromPort}
              onChange={({ detail }) => setFromPort(detail.value)}
            />
          </FormField>
          <FormField label="To port">
            <Input
              type="number"
              value={toPort}
              onChange={({ detail }) => setToPort(detail.value)}
            />
          </FormField>
          <FormField label="CIDR range">
            <Input
              value={cidr}
              onChange={({ detail }) => setCidr(detail.value)}
            />
          </FormField>
        </SpaceBetween>
      </Modal>
      {ruleToRemove && (
        <DestructiveActionDialog
          visible
          title="Remove security group rule"
          resourceType="security group rule"
          resourceName={ruleToRemove.ruleId}
          confirmButtonLabel="Remove rule"
          loading={removeRuleMutation.isPending}
          errorMessage={
            removeRuleMutation.error instanceof Error
              ? removeRuleMutation.error.message
              : undefined
          }
          impactSummary={[
            `Rule ${ruleToRemove.ruleId} will be removed from ${ruleToRemove.groupId}.`,
            'Connections relying on this rule will be refused.',
          ]}
          onDismiss={() => setRuleToRemove(null)}
          onConfirm={() => removeRuleMutation.mutate(ruleToRemove)}
        />
      )}
    </SpaceBetween>
  );
};
