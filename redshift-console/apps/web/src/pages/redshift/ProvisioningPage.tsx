import React, { useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import SpaceBetween from '@cloudscape-design/components/space-between';
import {
  PermissionGuard,
  ProvisioningWizard,
} from '@redshift-console/ui';
import { useConsole } from '../../contexts/ConsoleContext';
import { awsQueryKey } from '../../hooks/useQueryKey';
import { fetchAllPages } from '../../hooks/usePagedResource';

const TERMINAL_STATUSES = new Set([
  'SUCCEEDED',
  'FAILED',
  'PARTIALLY_FAILED',
  'CANCELLED',
]);

export const ProvisioningPage: React.FC = () => {
  const { client, scope, auth, effectivePermissions, addNotification } =
    useConsole();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [operationId, setOperationId] = useState<string | undefined>(
    searchParams.get('operationId') ?? undefined,
  );
  const [provisionedWorkgroupName, setProvisionedWorkgroupName] = useState<
    string | undefined
  >();

  const namespacesQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'namespaces-all'),
    queryFn: ({ signal }) =>
      fetchAllPages((params) => client.redshift.listNamespaces(scope!, params, { signal })),
    enabled: Boolean(scope),
  });

  const vpcsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'vpcs'),
    queryFn: ({ signal }) =>
      fetchAllPages((params) => client.network.listVpcs(scope!, params, { signal })),
    enabled: Boolean(scope),
  });

  const subnetsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'subnets'),
    queryFn: ({ signal }) =>
      fetchAllPages((params) => client.network.listSubnets(scope!, params, { signal })),
    enabled: Boolean(scope),
  });

  const sgQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'security-groups'),
    queryFn: ({ signal }) =>
      fetchAllPages((params) => client.network.listSecurityGroups(scope!, params, { signal })),
    enabled: Boolean(scope),
  });

  const rolesQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'iam-roles'),
    queryFn: ({ signal }) =>
      fetchAllPages((params) => client.iam.listRoles(scope!, params, { signal })),
    enabled: Boolean(scope),
  });

  const kmsQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'kms-keys'),
    queryFn: ({ signal }) => client.security.listKmsKeys(scope!, { signal }),
    enabled: Boolean(scope),
  });

  const operationQuery = useQuery({
    queryKey: awsQueryKey(scope, auth?.user.id, 'operation', operationId),
    queryFn: ({ signal }) =>
      client.operations.get(scope!, operationId!, { signal }),
    enabled: Boolean(scope && operationId),
    refetchInterval: (query) => {
      const status = query.state.data?.data.status;
      return status && TERMINAL_STATUSES.has(status) ? false : 4000;
    },
  });

  const activeOperation = operationQuery.data?.data;

  const endpointQuery = useQuery({
    queryKey: awsQueryKey(
      scope,
      auth?.user.id,
      'workgroup-endpoint',
      provisionedWorkgroupName,
    ),
    queryFn: ({ signal }) =>
      client.redshift.getWorkgroupEndpoint(scope!, provisionedWorkgroupName!, {
        signal,
      }),
    enabled: Boolean(
      scope &&
        provisionedWorkgroupName &&
        activeOperation?.status === 'SUCCEEDED',
    ),
  });

  const retryMutation = useMutation({
    mutationFn: (opId: string) => client.operations.retry(scope!, opId),
    onSuccess: () => {
      addNotification({
        type: 'info',
        header: 'Retry initiated',
        content: 'Retrying the failed provisioning step.',
      });
      void operationQuery.refetch();
    },
  });

  return (
    <SpaceBetween size="l">
      <PermissionGuard
        requiredPermission="redshift:provision"
        grantedPermissions={effectivePermissions}
        actionDescription="provision Redshift Serverless namespaces and workgroups"
      >
        <ProvisioningWizard
          existingNamespaces={namespacesQuery.data?.data ?? []}
          vpcs={vpcsQuery.data?.data ?? []}
          subnets={subnetsQuery.data?.data ?? []}
          securityGroups={sgQuery.data?.data ?? []}
          iamRoles={rolesQuery.data?.data ?? []}
          kmsKeys={kmsQuery.data?.data ?? []}
          loadingResources={
            namespacesQuery.isLoading ||
            vpcsQuery.isLoading ||
            subnetsQuery.isLoading ||
            sgQuery.isLoading
          }
          onValidateNetwork={async (networkInput) => {
            const res = await client.network.validateNetwork(scope!, networkInput);
            return res.data;
          }}
          onValidateProvisioning={async (payload) => {
            const res = await client.redshift.validateProvisioning(scope!, payload);
            return res.data;
          }}
          onSubmitProvisioning={async (payload) => {
            const res = await client.redshift.startProvisioning(scope!, payload);
            const opId = res.data.operationId;
            setOperationId(opId);
            setProvisionedWorkgroupName(payload.workgroup.name);
            setSearchParams({ operationId: opId });
            addNotification({
              type: 'success',
              header: 'Provisioning job accepted',
              content: `Operation ${opId} started. You can leave this page and monitor progress in Activity History.`,
            });
            return opId;
          }}
          activeOperation={activeOperation}
          workgroupEndpoint={endpointQuery.data?.data}
          onRetryOperation={(opId) => retryMutation.mutate(opId)}
          onRefreshOperation={() => void operationQuery.refetch()}
          onCancel={() => navigate('/redshift')}
          onCompleteNavigation={(wgName) =>
            navigate(`/redshift/workgroups/${encodeURIComponent(wgName)}`)
          }
        />
      </PermissionGuard>
    </SpaceBetween>
  );
};
