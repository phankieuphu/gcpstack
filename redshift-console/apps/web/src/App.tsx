import React from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { RedshiftConsoleApiClient } from '@redshift-console/api-client';
import { ConsoleProvider } from './contexts/ConsoleContext';
import { ConsoleLayout } from './layout/ConsoleLayout';
import { LoginPage } from './pages/LoginPage';
import { DashboardPage } from './pages/DashboardPage';
import { RedshiftOverviewPage } from './pages/redshift/RedshiftOverviewPage';
import { NamespacesPage } from './pages/redshift/NamespacesPage';
import { NamespaceDetailPage } from './pages/redshift/NamespaceDetailPage';
import { WorkgroupsPage } from './pages/redshift/WorkgroupsPage';
import { WorkgroupDetailPage } from './pages/redshift/WorkgroupDetailPage';
import { ProvisioningPage } from './pages/redshift/ProvisioningPage';
import { SnapshotsPage } from './pages/redshift/SnapshotsPage';
import { QueryEditorPage } from './pages/redshift/QueryEditorPage';
import { ImportPage } from './pages/redshift/ImportPage';
import { ExportPage } from './pages/redshift/ExportPage';
import { IamRolesPage } from './pages/iam/IamRolesPage';
import { IamPoliciesPage } from './pages/iam/IamPoliciesPage';
import { S3BucketsPage } from './pages/s3/S3BucketsPage';
import { S3BucketDetailPage } from './pages/s3/S3BucketDetailPage';
import { VpcNetworksPage } from './pages/vpc/VpcNetworksPage';
import { SecurityGroupsPage } from './pages/vpc/SecurityGroupsPage';
import { RdsDatabasesPage } from './pages/rds/RdsDatabasesPage';
import { RdsIntegrationsPage } from './pages/rds/RdsIntegrationsPage';
import { SecurityPage } from './pages/security/SecurityPage';
import { MonitoringPage } from './pages/monitoring/MonitoringPage';
import { ActivityPage } from './pages/operations/ActivityPage';
import { AuditLogsPage } from './pages/operations/AuditLogsPage';
import { SettingsPage } from './pages/settings/SettingsPage';

export function createConsoleQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: (failureCount, error) => {
          const status = (error as { status?: number })?.status;
          if (status && [400, 401, 403, 404, 422].includes(status)) {
            return false;
          }
          return failureCount < 2;
        },
        refetchOnWindowFocus: false,
      },
    },
  });
}

export const AppRoutes: React.FC = () => (
  <Routes>
    <Route path="/login" element={<LoginPage />} />
    <Route element={<ConsoleLayout />}>
      <Route path="/" element={<Navigate to="/dashboard" replace />} />
      <Route path="/dashboard" element={<DashboardPage />} />

      <Route path="/redshift" element={<RedshiftOverviewPage />} />
      <Route path="/redshift/namespaces" element={<NamespacesPage />} />
      <Route path="/redshift/namespaces/:name" element={<NamespaceDetailPage />} />
      <Route path="/redshift/workgroups" element={<WorkgroupsPage />} />
      <Route path="/redshift/workgroups/:name" element={<WorkgroupDetailPage />} />
      <Route path="/redshift/create" element={<ProvisioningPage />} />
      <Route path="/redshift/snapshots" element={<SnapshotsPage />} />
      <Route path="/redshift/query-editor" element={<QueryEditorPage />} />
      <Route path="/redshift/import" element={<ImportPage />} />
      <Route path="/redshift/export" element={<ExportPage />} />

      <Route path="/iam/roles" element={<IamRolesPage />} />
      <Route path="/iam/policies" element={<IamPoliciesPage />} />

      <Route path="/s3/buckets" element={<S3BucketsPage />} />
      <Route path="/s3/buckets/:bucket" element={<S3BucketDetailPage />} />

      <Route path="/vpc/networks" element={<VpcNetworksPage />} />
      <Route path="/vpc/security-groups" element={<SecurityGroupsPage />} />

      <Route path="/rds/databases" element={<RdsDatabasesPage />} />
      <Route path="/rds/integrations" element={<RdsIntegrationsPage />} />

      <Route path="/security" element={<SecurityPage />} />
      <Route path="/monitoring" element={<MonitoringPage />} />
      <Route path="/activity" element={<ActivityPage />} />
      <Route path="/audit" element={<AuditLogsPage />} />
      <Route path="/settings" element={<SettingsPage />} />

      <Route path="*" element={<Navigate to="/dashboard" replace />} />
    </Route>
  </Routes>
);

export interface AppProps {
  client?: RedshiftConsoleApiClient;
  queryClient?: QueryClient;
}

export const App: React.FC<AppProps> = ({ client, queryClient }) => {
  const [qc] = React.useState(() => queryClient ?? createConsoleQueryClient());

  return (
    <QueryClientProvider client={qc}>
      <BrowserRouter>
        <ConsoleProvider client={client}>
          <AppRoutes />
        </ConsoleProvider>
      </BrowserRouter>
    </QueryClientProvider>
  );
};
