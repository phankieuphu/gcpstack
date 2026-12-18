import React, { useState } from 'react';
import AppLayout from '@cloudscape-design/components/app-layout';
import TopNavigation from '@cloudscape-design/components/top-navigation';
import SideNavigation, {
  type SideNavigationProps,
} from '@cloudscape-design/components/side-navigation';
import BreadcrumbGroup, {
  type BreadcrumbGroupProps,
} from '@cloudscape-design/components/breadcrumb-group';
import Flashbar, { type FlashbarProps } from '@cloudscape-design/components/flashbar';
import Input from '@cloudscape-design/components/input';
import type { AwsAccount, AwsRegion, UserIdentity } from '@redshift-console/api-client';
import { AccountRegionSelector } from './AccountRegionSelector';

export interface ApplicationShellProps {
  activeHref: string;
  onNavigate: (href: string) => void;
  breadcrumbs: BreadcrumbGroupProps.Item[];
  notifications: FlashbarProps.MessageDefinition[];
  helpPanel?: React.ReactNode;
  user?: UserIdentity;
  roles?: string[];
  onSignOut?: () => void;
  accounts: AwsAccount[];
  selectedAccountId?: string;
  onAccountChange: (accountId: string) => void;
  regions: AwsRegion[];
  selectedRegion?: string;
  onRegionChange: (region: string) => void;
  loadingAccounts?: boolean;
  loadingRegions?: boolean;
  globalSearch?: string;
  onGlobalSearchChange?: (value: string) => void;
  contentType?: 'default' | 'table' | 'form' | 'wizard' | 'cards';
  children: React.ReactNode;
}

export const NAV_ITEMS: SideNavigationProps.Item[] = [
  { type: 'link', text: 'Dashboard', href: '/dashboard' },
  { type: 'divider' },
  {
    type: 'section',
    text: 'Redshift Serverless',
    defaultExpanded: true,
    items: [
      { type: 'link', text: 'Overview', href: '/redshift' },
      { type: 'link', text: 'Namespaces', href: '/redshift/namespaces' },
      { type: 'link', text: 'Workgroups', href: '/redshift/workgroups' },
      { type: 'link', text: 'Provisioning wizard', href: '/redshift/create' },
      { type: 'link', text: 'Query editor', href: '/redshift/query-editor' },
      { type: 'link', text: 'S3 import (COPY)', href: '/redshift/import' },
      { type: 'link', text: 'S3 export (UNLOAD)', href: '/redshift/export' },
      { type: 'link', text: 'Snapshots & recovery', href: '/redshift/snapshots' },
    ],
  },
  {
    type: 'section',
    text: 'Supporting AWS Services',
    defaultExpanded: false,
    items: [
      { type: 'link', text: 'IAM roles', href: '/iam/roles' },
      { type: 'link', text: 'IAM policies', href: '/iam/policies' },
      { type: 'link', text: 'S3 buckets', href: '/s3/buckets' },
      { type: 'link', text: 'VPC & subnets', href: '/vpc/networks' },
      { type: 'link', text: 'Security groups', href: '/vpc/security-groups' },
      { type: 'link', text: 'RDS databases', href: '/rds/databases' },
      { type: 'link', text: 'RDS integrations', href: '/rds/integrations' },
    ],
  },
  { type: 'divider' },
  { type: 'link', text: 'Security & access', href: '/security' },
  { type: 'link', text: 'Monitoring & costs', href: '/monitoring' },
  { type: 'link', text: 'Activity history', href: '/activity' },
  { type: 'link', text: 'Audit logs', href: '/audit' },
  { type: 'link', text: 'Settings', href: '/settings' },
];

export const ApplicationShell: React.FC<ApplicationShellProps> = ({
  activeHref,
  onNavigate,
  breadcrumbs,
  notifications,
  helpPanel,
  user,
  roles = [],
  onSignOut,
  accounts,
  selectedAccountId,
  onAccountChange,
  regions,
  selectedRegion,
  onRegionChange,
  loadingAccounts,
  loadingRegions,
  globalSearch = '',
  onGlobalSearchChange,
  contentType = 'default',
  children,
}) => {
  const [navigationOpen, setNavigationOpen] = useState(true);
  const [toolsOpen, setToolsOpen] = useState(false);

  return (
    <div id="app-top-wrapper">
      <div id="top-nav-container" style={{ position: 'sticky', top: 0, zIndex: 1002 }}>
        <TopNavigation
          identity={{
            href: '/dashboard',
            title: 'Redshift Management Console',
            onFollow: (e) => {
              e.preventDefault();
              onNavigate('/dashboard');
            },
          }}
          search={
            onGlobalSearchChange ? (
              <Input
                type="search"
                ariaLabel="Search services and resources"
                clearAriaLabel="Clear search"
                placeholder="Search Redshift, S3, IAM, VPC..."
                value={globalSearch}
                onChange={({ detail }) => onGlobalSearchChange(detail.value)}
              />
            ) : undefined
          }
          utilities={[
            {
              type: 'button',
              text: 'Help',
              iconName: 'status-info',
              ariaLabel: 'Toggle contextual help panel',
              onClick: () => setToolsOpen((prev) => !prev),
            },
            {
              type: 'menu-dropdown',
              text: user?.displayName ?? user?.email ?? 'Account',
              description: roles.length > 0 ? roles.join(', ') : user?.email,
              iconName: 'user-profile',
              items: [
                { id: 'settings', text: 'Console settings' },
                { id: 'activity', text: 'Activity history' },
                { id: 'signout', text: 'Sign out' },
              ],
              onItemClick: ({ detail }) => {
                if (detail.id === 'settings') onNavigate('/settings');
                else if (detail.id === 'activity') onNavigate('/activity');
                else if (detail.id === 'signout') onSignOut?.();
              },
            },
          ]}
        />
        <div
          style={{
            background: '#161d26',
            borderBottom: '1px solid #2b3440',
            padding: '8px 20px',
            display: 'flex',
            justifyContent: 'flex-end',
            alignItems: 'center',
          }}
          role="region"
          aria-label="AWS account and region scope"
        >
          <AccountRegionSelector
            accounts={accounts}
            selectedAccountId={selectedAccountId}
            onAccountChange={onAccountChange}
            regions={regions}
            selectedRegion={selectedRegion}
            onRegionChange={onRegionChange}
            loadingAccounts={loadingAccounts}
            loadingRegions={loadingRegions}
          />
        </div>
      </div>

      <AppLayout
        headerSelector="#top-nav-container"
        ariaLabels={{
          navigation: 'Side navigation',
          navigationClose: 'Close side navigation',
          navigationToggle: 'Open side navigation',
          notifications: 'Notifications',
          tools: 'Help panel',
          toolsClose: 'Close help panel',
          toolsToggle: 'Open help panel',
        }}
        contentType={contentType}
        navigationOpen={navigationOpen}
        onNavigationChange={({ detail }) => setNavigationOpen(detail.open)}
        navigation={
          <SideNavigation
            activeHref={activeHref}
            header={{ text: 'Services', href: '/dashboard' }}
            items={NAV_ITEMS}
            onFollow={(e) => {
              if (!e.detail.external) {
                e.preventDefault();
                onNavigate(e.detail.href);
              }
            }}
          />
        }
        breadcrumbs={
          <BreadcrumbGroup
            items={breadcrumbs}
            ariaLabel="Breadcrumbs"
            onFollow={(e) => {
              e.preventDefault();
              onNavigate(e.detail.href);
            }}
          />
        }
        notifications={
          notifications.length > 0 ? (
            <Flashbar
              items={notifications}
              stackItems
              i18nStrings={{
                ariaLabel: 'Notifications',
                notificationBarText: 'Notifications',
                notificationBarAriaLabel: 'View all notifications',
                errorIconAriaLabel: 'Error',
                warningIconAriaLabel: 'Warning',
                successIconAriaLabel: 'Success',
                infoIconAriaLabel: 'Info',
                inProgressIconAriaLabel: 'In progress',
              }}
            />
          ) : undefined
        }
        toolsHide={!helpPanel}
        toolsOpen={toolsOpen}
        onToolsChange={({ detail }) => setToolsOpen(detail.open)}
        tools={helpPanel}
        // AppLayout already renders the <main> landmark; a nested <main> is invalid.
        content={<div id="main-workspace">{children}</div>}
      />
    </div>
  );
};
