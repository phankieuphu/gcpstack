import React, { lazy } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { RedshiftConsoleApiClient } from '@redshift-console/api-client';
import { ConsoleProvider } from './contexts/ConsoleContext';
import { ConsoleLayout } from './layout/ConsoleLayout';
import { LoginPage } from './pages/LoginPage';
import { DashboardPage } from './pages/DashboardPage';
const RedshiftOverviewPage = lazy(() => import('./pages/redshift/RedshiftOverviewPage').then((m) => ({ default: m.RedshiftOverviewPage })));
const NamespacesPage = lazy(() => import('./pages/redshift/NamespacesPage').then((m) => ({ default: m.NamespacesPage })));
const NamespaceDetailPage = lazy(() => import('./pages/redshift/NamespaceDetailPage').then((m) => ({ default: m.NamespaceDetailPage })));
const WorkgroupsPage = lazy(() => import('./pages/redshift/WorkgroupsPage').then((m) => ({ default: m.WorkgroupsPage })));
const WorkgroupDetailPage = lazy(() => import('./pages/redshift/WorkgroupDetailPage').then((m) => ({ default: m.WorkgroupDetailPage })));
const ProvisioningPage = lazy(() => import('./pages/redshift/ProvisioningPage').then((m) => ({ default: m.ProvisioningPage })));
const SnapshotsPage = lazy(() => import('./pages/redshift/SnapshotsPage').then((m) => ({ default: m.SnapshotsPage })));
const QueryEditorPage = lazy(() => import('./pages/redshift/QueryEditorPage').then((m) => ({ default: m.QueryEditorPage })));
const ImportPage = lazy(() => import('./pages/redshift/ImportPage').then((m) => ({ default: m.ImportPage })));
const ExportPage = lazy(() => import('./pages/redshift/ExportPage').then((m) => ({ default: m.ExportPage })));
const IamRolesPage = lazy(() => import('./pages/iam/IamRolesPage').then((m) => ({ default: m.IamRolesPage })));
const IamPoliciesPage = lazy(() => import('./pages/iam/IamPoliciesPage').then((m) => ({ default: m.IamPoliciesPage })));
const S3BucketsPage = lazy(() => import('./pages/s3/S3BucketsPage').then((m) => ({ default: m.S3BucketsPage })));
const S3BucketDetailPage = lazy(() => import('./pages/s3/S3BucketDetailPage').then((m) => ({ default: m.S3BucketDetailPage })));
const VpcNetworksPage = lazy(() => import('./pages/vpc/VpcNetworksPage').then((m) => ({ default: m.VpcNetworksPage })));
const SecurityGroupsPage = lazy(() => import('./pages/vpc/SecurityGroupsPage').then((m) => ({ default: m.SecurityGroupsPage })));
const RdsDatabasesPage = lazy(() => import('./pages/rds/RdsDatabasesPage').then((m) => ({ default: m.RdsDatabasesPage })));
const RdsIntegrationsPage = lazy(() => import('./pages/rds/RdsIntegrationsPage').then((m) => ({ default: m.RdsIntegrationsPage })));
const SecurityPage = lazy(() => import('./pages/security/SecurityPage').then((m) => ({ default: m.SecurityPage })));
const MonitoringPage = lazy(() => import('./pages/monitoring/MonitoringPage').then((m) => ({ default: m.MonitoringPage })));
const ActivityPage = lazy(() => import('./pages/operations/ActivityPage').then((m) => ({ default: m.ActivityPage })));
const AuditLogsPage = lazy(() => import('./pages/operations/AuditLogsPage').then((m) => ({ default: m.AuditLogsPage })));
const SettingsPage = lazy(() => import('./pages/settings/SettingsPage').then((m) => ({ default: m.SettingsPage })));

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
