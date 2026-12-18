import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createApiClient } from '@redshift-console/api-client';
import { ConsoleProvider } from '../../contexts/ConsoleContext';
import { AppRoutes } from '../../App';

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createOperationsMockFetch() {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();

    if (url.endsWith('/auth/me')) {
      return jsonResponse({
        data: {
          user: {
            id: 'user-1',
            email: 'auditor@example.com',
            displayName: 'Release Reviewer',
            issuer: 'https://idp.example.com',
            subject: 'sub-1',
            status: 'ACTIVE',
            organizationId: 'org-1',
            organizationName: 'Acme Analytics',
          },
          roles: ['Administrator'],
          permissions: ['operations:read', 'operations:retry', 'audit:read', 'redshift:read'],
          accountPermissions: {},
          csrfToken: 'csrf-ops',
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
            alias: 'primary',
            roleArn: 'arn:aws:iam::123456789012:role/Console',
            status: 'ACTIVE',
            defaultRegion: 'us-east-1',
            createdAt: '2026-12-01T00:00:00Z',
          },
          {
            id: 'acc-2',
            accountNumber: '987654321098',
            alias: 'sandbox',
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

    if (url.includes('/operations/op-missing')) {
      return jsonResponse(
        {
          error: {
            code: 'NOT_FOUND',
            message: 'Operation op-missing was not found in this scope.',
            retryable: false,
          },
          meta: { requestId: 'r-404', timestamp: '2026-12-18T00:00:00Z' },
        },
        404,
      );
    }

    if (url.includes('/operations/op-sbx-1')) {
      return jsonResponse({
        data: {
          id: 'op-sbx-1',
          type: 'PROVISION_REDSHIFT',
          resourceName: 'sbx-wg-1',
          status: 'SUCCEEDED',
          currentStep: 'VERIFY_WORKGROUP_AVAILABLE',
          canRetry: false,
          canCancel: false,
          steps: [
            {
              name: 'CREATE_NAMESPACE',
              status: 'SUCCEEDED',
              startedAt: '2026-12-18T02:00:00.000Z',
              finishedAt: '2026-12-18T02:00:03.200Z',
              awsRequestId: 'aws-ns-123',
            },
          ],
          createdAt: '2026-12-18T02:00:00Z',
        },
        meta: { requestId: 'r-op-detail', timestamp: '2026-12-18T02:00:04Z' },
      });
    }

    if (url.includes('/operations')) {
      return jsonResponse({
        data: [
          {
            id: 'op-sbx-1',
            type: 'PROVISION_REDSHIFT',
            resourceName: 'sbx-wg-1',
            status: 'SUCCEEDED',
            currentStep: 'VERIFY_WORKGROUP_AVAILABLE',
            canRetry: false,
            canCancel: false,
            steps: [],
            createdAt: '2026-12-18T02:00:00Z',
          },
        ],
        meta: { requestId: 'r-ops', timestamp: '2026-12-18T02:00:04Z' },
      });
    }

    if (url.includes('/audit-logs')) {
      return jsonResponse({
        data: [
          {
            id: 'audit-1',
            actorEmail: 'tester@example.com',
            action: 'AUTHORIZATION_DENIED',
            resourceRef: 'workgroup:sbx-wg-1',
            operationId: 'op-sbx-1',
            outcome: 'DENIED',
            requestId: 'req-audit-99',
            createdAt: '2026-12-18T02:01:00Z',
          },
        ],
        meta: { requestId: 'r-audit', timestamp: '2026-12-18T02:01:01Z' },
      });
    }

    return jsonResponse({
      data: [],
      meta: { requestId: 'r-default', timestamp: '2026-12-18T00:00:00Z' },
    });
  });
}

function renderAt(initialEntry: string, fetchMock: ReturnType<typeof createOperationsMockFetch>) {
  const client = createApiClient({ fetchImpl: fetchMock });
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <ConsoleProvider client={client}>
          <AppRoutes />
        </ConsoleProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Activity and Audit operator investigation workflows', () => {
  it('deep-links authorized scope and operationId on ActivityPage and cross-links to AuditLogsPage', async () => {
    const user = userEvent.setup();
    const fetchMock = createOperationsMockFetch();

    renderAt('/activity?accountId=acc-2&region=us-west-2&operationId=op-sbx-1', fetchMock);

    // Wait for deep-linked operation progress panel
    expect(await screen.findByText('Operation ID: op-sbx-1')).toBeInTheDocument();
    expect(screen.getByText(/Duration: 3\.2 s/)).toBeInTheDocument();
    expect(screen.getByText(/AWS Request ID: aws-ns-123/)).toBeInTheDocument();

    // Verify request targeted authorized URL scope acc-2 / us-west-2
    expect(
      fetchMock.mock.calls.some(([u]) =>
        String(u).includes('/accounts/acc-2/regions/us-west-2/operations/op-sbx-1'),
      ),
    ).toBe(true);

    // Cross-link from OperationProgress to Audit Logs scoped to operation:op-sbx-1
    await user.click(screen.getAllByRole('button', { name: 'View audit logs' })[0]);

    expect(await screen.findByText('AUTHORIZATION_DENIED')).toBeInTheDocument();
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.some(([u]) =>
          String(u).includes(
            '/accounts/acc-2/regions/us-west-2/audit-logs?limit=50&resourceRef=operation%3Aop-sbx-1',
          ),
        ),
      ).toBe(true);
    });
  });

  it('shows an error panel when a deep-linked operation is not found', async () => {
    const fetchMock = createOperationsMockFetch();

    renderAt('/activity?operationId=op-missing', fetchMock);

    expect(
      await screen.findByText('Unable to load operation op-missing'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Operation op-missing was not found in this scope.'),
    ).toBeInTheDocument();
  });

  it('sends OpenAPI audit-log filters from URL deep links, ignores unauthorized accountId, and links operationId to Activity', async () => {
    const user = userEvent.setup();
    const fetchMock = createOperationsMockFetch();

    renderAt(
      '/audit?accountId=unauthorized-acc&action=AUTHORIZATION_DENIED&outcome=DENIED&resourceRef=workgroup:sbx-wg-1&from=2026-12-18T02:00:00Z&to=2026-12-18T02:15:00Z',
      fetchMock,
    );

    expect(await screen.findByText('Scoped audit filters active')).toBeInTheDocument();
    expect(await screen.findByText('AUTHORIZATION_DENIED')).toBeInTheDocument();

    // Unauthorized accountId was ignored; fell back to authorized default acc-1
    const auditRequest = fetchMock.mock.calls.find(([u]) =>
      String(u).includes('/audit-logs'),
    );
    expect(auditRequest).toBeDefined();
    const auditUrl = String(auditRequest![0]);
    expect(auditUrl).toContain('/accounts/acc-1/regions/us-east-1/audit-logs');
    expect(auditUrl).toContain('action=AUTHORIZATION_DENIED');
    expect(auditUrl).toContain('outcome=DENIED');
    expect(auditUrl).toContain('resourceRef=workgroup%3Asbx-wg-1');
    expect(auditUrl).toContain('from=2026-12-18T02%3A00%3A00Z');
    expect(auditUrl).toContain('to=2026-12-18T02%3A15%3A00Z');
    expect(auditUrl).not.toContain('status=');
    expect(auditUrl).not.toContain('search=');

    // Click operationId link to jump directly into ActivityPage operation details
    await user.click(screen.getByRole('link', { name: 'op-sbx-1' }));
    expect(await screen.findByText('Operation ID: op-sbx-1')).toBeInTheDocument();
  });
});
