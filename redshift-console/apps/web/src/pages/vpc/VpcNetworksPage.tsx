import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Header from '@cloudscape-design/components/header';
import Button from '@cloudscape-design/components/button';
import Modal from '@cloudscape-design/components/modal';
import Box from '@cloudscape-design/components/box';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import Checkbox from '@cloudscape-design/components/checkbox';
import Tabs from '@cloudscape-design/components/tabs';
import type { NetworkValidationResult } from '@redshift-console/api-client';
import {
  ErrorPanel,
  NetworkValidationPanel,
  ResourceSelector,
  ResourceStatusBadge,
  ResourceTable,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey } from '../../hooks/useQueryKey';

export const VpcNetworksPage: React.FC = () => {
  const { client, scope, auth, addNotification } = useConsole();
  const queryClient = useQueryClient();

  const [createVpcOpen, setCreateVpcOpen] = useState(false);
  const [vpcName, setVpcName] = useState('');
  const [vpcCidr, setVpcCidr] = useState('10.20.0.0/16');

  const [createSubnetOpen, setCreateSubnetOpen] = useState(false);
  const [subnetVpcId, setSubnetVpcId] = useState('');
  const [subnetName, setSubnetName] = useState('');
  const [subnetAz, setSubnetAz] = useState('');
  const [subnetCidr, setSubnetCidr] = useState('10.20.1.0/24');
  const [subnetPublic, setSubnetPublic] = useState(false);

  const [validationResult, setValidationResult] = useState<NetworkValidationResult>();

  const vpcsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'vpcs'),
    queryFn: ({ signal }) => client.network.listVpcs(scope!, undefined, { signal }),
    enabled: Boolean(scope),
  });

  const subnetsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'subnets'),
    queryFn: ({ signal }) =>
      client.network.listSubnets(scope!, undefined, { signal }),
    enabled: Boolean(scope),
  });

  const sgQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'security-groups'),
    queryFn: ({ signal }) =>
      client.network.listSecurityGroups(scope!, undefined, { signal }),
    enabled: Boolean(scope),
  });

  const createVpcMutation = useMutation({
    mutationFn: () =>
      client.network.createVpc(scope!, {
        name: vpcName.trim(),
        cidrBlock: vpcCidr.trim(),
        enableDnsHostnames: true,
        enableDnsSupport: true,
      }),
    onSuccess: (res) => {
      setCreateVpcOpen(false);
      setVpcName('');
      addNotification({
        type: 'success',
        header: 'VPC created',
        content: `Created VPC ${res.data.vpcId}.`,
      });
      void queryClient.invalidateQueries({
        queryKey: awsQueryKey(scope, auth?.user.id, 'vpcs'),
      });
    },
  });

  const createSubnetMutation = useMutation({
    mutationFn: () =>
      client.network.createSubnet(scope!, {
        vpcId: subnetVpcId,
        name: subnetName.trim(),
        availabilityZone: subnetAz.trim(),
        cidrBlock: subnetCidr.trim(),
        isPublic: subnetPublic,
      }),
    onSuccess: (res) => {
      setCreateSubnetOpen(false);
      setSubnetName('');
      addNotification({
        type: 'success',
        header: 'Subnet created',
        content: `Created subnet ${res.data.subnetId} in ${res.data.availabilityZone}.`,
      });
      void queryClient.invalidateQueries({
        queryKey: awsQueryKey(scope, auth?.user.id, 'subnets'),
      });
    },
  });

  const validateMutation = useMutation({
    mutationFn: () => {
      const firstVpc = vpcsQuery.data?.data[0]?.vpcId ?? '';
      const vpcSubnets = (subnetsQuery.data?.data ?? [])
        .filter((s) => s.vpcId === firstVpc)
        .slice(0, 3)
        .map((s) => s.subnetId);
      const vpcSgs = (sgQuery.data?.data ?? [])
        .filter((sg) => sg.vpcId === firstVpc)
        .slice(0, 1)
        .map((sg) => sg.groupId);
      return client.network.validateNetwork(scope!, {
        vpcId: firstVpc,
        subnetIds: vpcSubnets,
        securityGroupIds: vpcSgs,
        publiclyAccessible: false,
      });
    },
    onSuccess: (res) => setValidationResult(res.data),
  });

  return (
    <SpaceBetween size="l">
      <Header
        variant="h1"
        description="Inspect and provision VPCs and subnets with private connectivity defaults for Redshift Serverless."
        actions={
          <SpaceBetween direction="horizontal" size="xs">
            <Button onClick={() => setCreateSubnetOpen(true)}>Create subnet</Button>
            <Button variant="primary" onClick={() => setCreateVpcOpen(true)}>
              Create VPC
            </Button>
          </SpaceBetween>
        }
      >
        VPC & Subnet Management
      </Header>

      <NetworkValidationPanel
        result={validationResult}
        loading={validateMutation.isPending}
        onValidate={
          (vpcsQuery.data?.data.length ?? 0) > 0
            ? () => validateMutation.mutate()
            : undefined
        }
      />

      <Tabs
        tabs={[
          {
            id: 'vpcs',
            label: 'VPCs',
            content: (
              <ResourceTable
                title="Virtual Private Clouds"
                items={vpcsQuery.data?.data ?? []}
                trackBy="vpcId"
                loading={vpcsQuery.isLoading}
                refreshing={vpcsQuery.isFetching}
                error={vpcsQuery.error}
                onRefresh={() => void vpcsQuery.refetch()}
                columnDefinitions={[
                  { id: 'id', header: 'VPC ID', cell: (v) => <code>{v.vpcId}</code> },
                  { id: 'name', header: 'Name', cell: (v) => v.name ?? '—' },
                  { id: 'cidr', header: 'CIDR block', cell: (v) => v.cidrBlock },
                  {
                    id: 'state',
                    header: 'State',
                    cell: (v) => <ResourceStatusBadge status={v.state} />,
                  },
                  {
                    id: 'dns',
                    header: 'DNS hostnames',
                    cell: (v) => (v.dnsHostnamesEnabled ? 'Enabled' : 'Disabled'),
                  },
                ]}
                emptyTitle="No VPCs found"
                emptyDescription="Create a VPC with private subnets across 3 availability zones."
              />
            ),
          },
          {
            id: 'subnets',
            label: 'Subnets',
            content: (
              <ResourceTable
                title="Subnets"
                items={subnetsQuery.data?.data ?? []}
                trackBy="subnetId"
                loading={subnetsQuery.isLoading}
                refreshing={subnetsQuery.isFetching}
                error={subnetsQuery.error}
                onRefresh={() => void subnetsQuery.refetch()}
                columnDefinitions={[
                  {
                    id: 'id',
                    header: 'Subnet ID',
                    cell: (s) => <code>{s.subnetId}</code>,
                  },
                  { id: 'vpc', header: 'VPC ID', cell: (s) => <code>{s.vpcId}</code> },
                  { id: 'az', header: 'Availability Zone', cell: (s) => s.availabilityZone },
                  { id: 'cidr', header: 'CIDR', cell: (s) => s.cidrBlock },
                  {
                    id: 'ips',
                    header: 'Available IPs',
                    cell: (s) => s.availableIpAddressCount,
                  },
                  {
                    id: 'type',
                    header: 'Routing',
                    cell: (s) => (s.isPublic ? 'Public' : 'Private'),
                  },
                ]}
                emptyTitle="No subnets found"
                emptyDescription="Create private subnets across at least 3 availability zones."
              />
            ),
          },
        ]}
      />

      <Modal

        closeAriaLabel="Close dialog"
        visible={createVpcOpen}
        onDismiss={() => setCreateVpcOpen(false)}
        header="Create VPC"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setCreateVpcOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={createVpcMutation.isPending}
                disabled={!vpcName.trim() || !vpcCidr.trim()}
                onClick={() => createVpcMutation.mutate()}
              >
                Create VPC
              </Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          {Boolean(createVpcMutation.error) && (
            <ErrorPanel error={createVpcMutation.error} />
          )}
          <FormField label="VPC name">
            <Input
              value={vpcName}
              placeholder="analytics-vpc"
              onChange={({ detail }) => setVpcName(detail.value)}
            />
          </FormField>
          <FormField label="IPv4 CIDR block">
            <Input
              value={vpcCidr}
              onChange={({ detail }) => setVpcCidr(detail.value)}
            />
          </FormField>
        </SpaceBetween>
      </Modal>

      <Modal

        closeAriaLabel="Close dialog"
        visible={createSubnetOpen}
        onDismiss={() => setCreateSubnetOpen(false)}
        header="Create subnet"
        footer={
          <Box float="right">
            <SpaceBetween direction="horizontal" size="xs">
              <Button variant="link" onClick={() => setCreateSubnetOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="primary"
                loading={createSubnetMutation.isPending}
                disabled={!subnetVpcId || !subnetName.trim() || !subnetAz.trim()}
                onClick={() => createSubnetMutation.mutate()}
              >
                Create subnet
              </Button>
            </SpaceBetween>
          </Box>
        }
      >
        <SpaceBetween size="m">
          {Boolean(createSubnetMutation.error) && (
            <ErrorPanel error={createSubnetMutation.error} />
          )}
          <ResourceSelector
            label="VPC"
            options={(vpcsQuery.data?.data ?? []).map((v) => ({
              value: v.vpcId,
              label: v.name ? `${v.name} (${v.vpcId})` : v.vpcId,
            }))}
            value={subnetVpcId}
            onChange={setSubnetVpcId}
          />
          <FormField label="Subnet name">
            <Input
              value={subnetName}
              placeholder="analytics-private-a"
              onChange={({ detail }) => setSubnetName(detail.value)}
            />
          </FormField>
          <FormField label="Availability zone">
            <Input
              value={subnetAz}
              placeholder={`${scope?.region ?? 'us-east-1'}a`}
              onChange={({ detail }) => setSubnetAz(detail.value)}
            />
          </FormField>
          <FormField label="CIDR block">
            <Input
              value={subnetCidr}
              onChange={({ detail }) => setSubnetCidr(detail.value)}
            />
          </FormField>
          <Checkbox
            checked={subnetPublic}
            onChange={({ detail }) => setSubnetPublic(detail.checked)}
          >
            Public subnet (private recommended)
          </Checkbox>
        </SpaceBetween>
      </Modal>
    </SpaceBetween>
  );
};
