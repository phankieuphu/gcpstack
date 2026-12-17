import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createApiClient } from '@redshift-console/api-client';
import { ConsoleProvider } from './contexts/ConsoleContext';
import { AppRoutes } from './App';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createMockFetch() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = init?.method ?? 'GET';

    if (url.endsWith('/auth/me')) {
      return jsonResponse({
        data: {
          user: {
            id: 'user-1',
            email: 'engineer@example.com',
            displayName: 'Data Engineer',
            issuer: 'https://idp.example.com',
            subject: 'sub-1',
            status: 'ACTIVE',
            organizationId: 'org-1',
            organizationName: 'Acme Analytics',
          },
          roles: ['Data Engineer'],
          permissions: ['redshift:read', 'redshift:provision', 'redshift:delete', 'audit:read'],
          accountPermissions: {},
          csrfToken: 'csrf-123',
        },
        meta: { requestId: 'r-auth', timestamp: '2026-12-18T00:00:00Z' },
      });
    }

    if (url.endsWith('/preferences')) {
      return jsonResponse({
        data: { defaultAccountId: 'acc-1', defaultRegion: 'us-east-1' },
        meta: { requestId: 'r-pref', timestamp: '2026-12-18T00:00:00Z' },
      });
    }

    if (url.endsWith('/accounts')) {
      return jsonResponse({
        data: [
          {
            id: 'acc-1',
            accountNumber: '123456789012',
            alias: 'sandbox',
            roleArn: 'arn:aws:iam::123456789012:role/Console',
            status: 'ACTIVE',
            defaultRegion: 'us-east-1',
            createdAt: '2026-12-01T00:00:00Z',
          },
          {
            id: 'acc-2',
            accountNumber: '987654321098',
            alias: 'staging',
            roleArn: 'arn:aws:iam::987654321098:role/Console',
            status: 'ACTIVE',
            defaultRegion: 'us-west-2',
            createdAt: '2026-12-01T00:00:00Z',
          },
        ],
        meta: { requestId: 'r-acc', timestamp: '2026-12-18T00:00:00Z' },
      });
    }

    if (url.includes('/regions') && !url.includes('/regions/')) {
      return jsonResponse({
        data: [
          { code: 'us-east-1', name: 'US East (N. Virginia)', enabled: true, serverlessSupported: true },
          { code: 'us-west-2', name: 'US West (Oregon)', enabled: true, serverlessSupported: true },
        ],
        meta: { requestId: 'r-reg', timestamp: '2026-12-18T00:00:00Z' },
      });
    }

    if (url.includes('/workgroups')) {
      const isAcc2 = url.includes('/accounts/acc-2/');
      return jsonResponse({
        data: [
          {
            name: isAcc2 ? 'staging-wg' : 'analytics-workgroup',
            namespaceName: isAcc2 ? 'staging-ns' : 'analytics',
            status: 'AVAILABLE',
            awsStatus: 'AVAILABLE',
            baseCapacity: 32,
            maxCapacity: 128,
            publiclyAccessible: false,
            createdAt: '2026-12-01T10:00:00Z',
          },
        ],
        meta: {
          requestId: 'r-wg',
          timestamp: '2026-12-18T00:00:00Z',
          observedAt: '2026-12-18T00:00:00Z',
        },
      });
    }

    if (url.includes('/catalog')) {
      return jsonResponse({
        data: [{ id: 'db:warehouse', name: 'warehouse', type: 'DATABASE', hasChildren: true }],
        meta: { requestId: 'r-cat', timestamp: '2026-12-18T00:00:00Z' },
      });
    }

    if (url.includes('/query-history') || url.includes('/saved-queries')) {
      return jsonResponse({
        data: [],
        meta: { requestId: 'r-q', timestamp: '2026-12-18T00:00:00Z' },
      });
    }

    if (url.endsWith('/queries') && method === 'POST') {
      return jsonResponse(
        {
          data: { queryId: 'q-101', status: 'SUBMITTED' },
          meta: { requestId: 'r-qsub', timestamp: '2026-12-18T00:00:00Z' },
        },
        202,
      );
    }

    if (url.endsWith('/queries/q-101')) {
      return jsonResponse({
        data: {
          queryId: 'q-101',
          workgroupName: 'analytics-workgroup',
          database: 'warehouse',
          status: 'FINISHED',
          durationMs: 42,
          rowCount: 1,
          hasResultSet: true,
          submittedAt: '2026-12-18T00:00:00Z',
          finishedAt: '2026-12-18T00:00:01Z',
        },
        meta: { requestId: 'r-qstat', timestamp: '2026-12-18T00:00:01Z' },
      });
    }

    if (url.includes('/queries/q-101/results')) {
      return jsonResponse({
        data: {
          columns: [{ name: 'result', type: 'INTEGER' }],
          rows: [[1]],
          rowCount: 1,
          durationMs: 42,
        },
        meta: { requestId: 'r-qres', timestamp: '2026-12-18T00:00:01Z' },
      });
    }

    return jsonResponse({
      data: [],
      meta: { requestId: 'r-default', timestamp: '2026-12-18T00:00:00Z' },
    });
  });
}

describe('Console application workflows', () => {
  it('loads workgroups for the authorized account and clears scoped cache when switching accounts', async () => {
    const user = userEvent.setup();
    const fetchMock = createMockFetch();
    const client = createApiClient({ fetchImpl: fetchMock });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/redshift/workgroups']}>
          <ConsoleProvider client={client}>
            <AppRoutes />
          </ConsoleProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('analytics-workgroup')).toBeInTheDocument();

    // Verify account-scoped request was made
    expect(
      fetchMock.mock.calls.some(([u]) =>
        String(u).includes('/accounts/acc-1/regions/us-east-1/workgroups'),
      ),
    ).toBe(true);

    // Switch AWS account to staging (acc-2)
    const accountSelectTrigger = screen.getByRole('button', {
      name: /AWS account selector/i,
    });
    await user.click(accountSelectTrigger);
    await user.click(await screen.findByText('staging (987654321098)'));

    // Scoped cache is cleared and new account's workgroups are fetched
    expect(await screen.findByText('staging-wg')).toBeInTheDocument();
    expect(screen.queryByText('analytics-workgroup')).not.toBeInTheDocument();
    const authCalls = fetchMock.mock.calls.filter(([u]) =>
      String(u).endsWith('/auth/me'),
    );
    expect(authCalls.length).toBeGreaterThanOrEqual(2);
  });

  it('executes SELECT 1 in the SQL query editor and renders results', async () => {
    const user = userEvent.setup();
    const fetchMock = createMockFetch();
    const client = createApiClient({ fetchImpl: fetchMock });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={['/redshift/query-editor']}>
          <ConsoleProvider client={client}>
            <AppRoutes />
          </ConsoleProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole('heading', { level: 1, name: 'SQL Query Editor' }),
    ).toBeInTheDocument();

    // Wait for workgroup auto-selection so Run button becomes enabled
    const runBtn = await waitFor(() => {
      const btn = screen.getByRole('button', { name: 'Run' });
      expect(btn).toBeEnabled();
      return btn;
    });

    await user.click(runBtn);

    expect(await screen.findByText('Execution time: 42 ms')).toBeInTheDocument();
    expect(screen.getByText('result')).toBeInTheDocument();
  });
});
