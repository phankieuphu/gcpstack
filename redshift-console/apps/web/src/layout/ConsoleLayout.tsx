import React, { Suspense, useMemo, useState } from 'react';
import { Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom';
import Spinner from '@cloudscape-design/components/spinner';
import Box from '@cloudscape-design/components/box';
import Alert from '@cloudscape-design/components/alert';
import SpaceBetween from '@cloudscape-design/components/space-between';
import Button from '@cloudscape-design/components/button';
import { ApplicationShell, ContextualHelp } from '@redshift-console/ui';
import { useConsole } from '../contexts/ConsoleContext';

const ROUTE_LABELS: Record<string, string> = {
  dashboard: 'Dashboard',
  redshift: 'Redshift Serverless',
  namespaces: 'Namespaces',
  workgroups: 'Workgroups',
  create: 'Provisioning wizard',
  snapshots: 'Snapshots & recovery',
  'query-editor': 'SQL query editor',
  import: 'S3 import (COPY)',
  export: 'S3 export (UNLOAD)',
  iam: 'IAM',
  roles: 'Roles',
  policies: 'Policies',
  s3: 'Amazon S3',
  buckets: 'Buckets',
  vpc: 'Networking',
  networks: 'VPC & subnets',
  'security-groups': 'Security groups',
  rds: 'Amazon RDS',
  databases: 'Databases',
  integrations: 'Federated integrations',
  security: 'Security & access',
  monitoring: 'Monitoring & costs',
  activity: 'Activity history',
  audit: 'Audit logs',
  settings: 'Settings',
};

const ROUTE_HELP: Record<string, { title: string; summary: string; tip: string }> = {
  '/redshift/create': {
    title: 'Redshift Serverless Provisioning',
    summary:
      'Guided provisioning creates or reuses a namespace and configures a private workgroup using validated VPC subnets, security groups, and IAM roles.',
    tip: 'Private connectivity and AWS-managed Secrets Manager credentials are enabled by default.',
  },
  '/redshift/query-editor': {
    title: 'SQL Query Editor',
    summary:
      'Statements run asynchronously via the Amazon Redshift Data API without persistent client connections.',
    tip: 'Use Ctrl+Enter (or Cmd+Enter) to execute the current SQL tab. Read-only enforcement relies on Redshift database grants.',
  },
  '/redshift/import': {
    title: 'S3 Data Import (COPY)',
    summary:
      'Loads CSV, JSON, or Parquet datasets from authorized Amazon S3 buckets into Redshift Serverless tables.',
    tip: 'Verify the associated IAM role has S3 read and KMS decrypt permissions for encrypted objects.',
  },
  '/activity': {
    title: 'Activity History & Operation Investigation',
    summary:
      'Inspect asynchronous provisioning, import, export, snapshot restoration, and deletion jobs step by step.',
    tip: 'Use operation links from CI verification summaries or Audit Logs to inspect step durations, AWS request IDs, and retryable failures.',
  },
  '/audit': {
    title: 'Security & Operational Audit Logs',
    summary:
      'Review append-only authentication, authorization denial, destructive confirmation, and resource lifecycle records.',
    tip: 'Filter by outcome (Success, Denied, Failure), exact action, resource reference, or follow operation IDs directly into Activity History.',
  },
};

export const ConsoleLayout: React.FC = () => {
  const {
    auth,
    authLoading,
    isAuthenticated,
    accounts,
    accountsLoading,
    regions,
    regionsLoading,
    scope,
    selectedAccount,
    scopeVersion,
    switchAccount,
    switchRegion,
    signOut,
    notifications,
  } = useConsole();

  const location = useLocation();
  const navigate = useNavigate();
  const [globalSearch, setGlobalSearch] = useState('');

  const breadcrumbs = useMemo(() => {
    const scopeLabel = selectedAccount
      ? `${selectedAccount.alias ?? selectedAccount.accountNumber} · ${scope?.region ?? ''}`
      : 'Console';

    const items = [{ text: scopeLabel, href: '/dashboard' }];
    const segments = location.pathname.split('/').filter(Boolean);
    let cumulative = '';
    for (const seg of segments) {
      cumulative += `/${seg}`;
      items.push({
        text: ROUTE_LABELS[seg] ?? decodeURIComponent(seg),
        href: cumulative,
      });
    }
    return items;
  }, [location.pathname, selectedAccount, scope?.region]);

  const helpContent = useMemo(() => {
    const entry = ROUTE_HELP[location.pathname] ?? {
      title: 'Redshift Management Console Help',
      summary:
        'Manage Amazon Redshift Serverless namespaces, workgroups, SQL queries, S3 data transfers, networking, security, and audit activity across authorized AWS accounts.',
      tip: 'Switching AWS account or region cancels pending queries and clears scoped cache automatically.',
    };
    return (
      <ContextualHelp
        title={entry.title}
        summary={entry.summary}
        sections={[{ heading: 'Operational guidance', body: entry.tip }]}
        links={[
          {
            label: 'Amazon Redshift Data API documentation',
            href: 'https://docs.aws.amazon.com/redshift/latest/mgmt/data-api.html',
          },
          {
            label: 'Amazon Redshift Serverless overview',
            href: 'https://docs.aws.amazon.com/redshift/latest/mgmt/working-with-serverless.html',
          },
        ]}
      />
    );
  }, [location.pathname]);

  if (authLoading) {
    return (
      <Box textAlign="center" padding="xxxl">
        <SpaceBetween size="s" alignItems="center">
          <Spinner size="large" />
          <Box>Verifying enterprise OIDC session...</Box>
        </SpaceBetween>
      </Box>
    );
  }

  if (!isAuthenticated) {
    return <Navigate to="/login" state={{ from: location.pathname }} replace />;
  }

  const requiresScope = location.pathname !== '/settings';

  return (
    <ApplicationShell
      activeHref={location.pathname}
      onNavigate={(href) => navigate(href)}
      breadcrumbs={breadcrumbs}
      notifications={notifications}
      helpPanel={helpContent}
      user={auth?.user}
      roles={auth?.roles}
      onSignOut={() => void signOut()}
      accounts={accounts}
      selectedAccountId={scope?.accountId}
      onAccountChange={(id) => void switchAccount(id)}
      regions={regions}
      selectedRegion={scope?.region}
      onRegionChange={(region) => void switchRegion(region)}
      loadingAccounts={accountsLoading}
      loadingRegions={regionsLoading}
      globalSearch={globalSearch}
      onGlobalSearchChange={(val) => {
        setGlobalSearch(val);
        if (val.trim().toLowerCase() === 'query') navigate('/redshift/query-editor');
      }}
    >
      {requiresScope && !scope && !accountsLoading && !regionsLoading ? (
        <Alert
          type="info"
          header="Select an authorized AWS account and region"
          action={
            <Button onClick={() => navigate('/settings')}>
              Configure AWS connections
            </Button>
          }
        >
          Choose an AWS account and Redshift Serverless-supported region in the top bar, or register an AWS STS role connection in Settings.
        </Alert>
      ) : (
        <div key={scopeVersion}>
          {/* Route pages are code-split; keep the shell rendered while a page chunk loads. */}
          <Suspense
            fallback={
              <Box padding="l" textAlign="center">
                <Spinner size="large" />
                <Box variant="span" margin={{ left: 's' }}>
                  Loading page...
                </Box>
              </Box>
            }
          >
            <Outlet />
          </Suspense>
        </div>
      )}
    </ApplicationShell>
  );
};
