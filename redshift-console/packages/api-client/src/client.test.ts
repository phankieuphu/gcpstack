import { describe, expect, it, vi } from 'vitest';
import { ApiClientError, createApiClient, scopePath } from './index';

describe('RedshiftConsoleApiClient contract', () => {
  it('constructs account- and region-scoped paths safely', () => {
    expect(
      scopePath({ accountId: 'acc-1', region: 'us-east-1' }, '/workgroups'),
    ).toBe('/accounts/acc-1/regions/us-east-1/workgroups');
  });

  it('sends cookies, X-Request-ID, X-CSRF-Token, and Idempotency-Key on retryable mutations', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            operationId: 'op-123',
            status: 'PENDING',
            type: 'PROVISION_REDSHIFT',
            submittedAt: '2026-12-01T10:00:00Z',
          },
          meta: { requestId: 'req-002', timestamp: '2026-12-01T10:00:00Z' },
        }),
        { status: 202, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = createApiClient({
      baseUrl: '/api/v1',
      fetchImpl: fetchMock,
      getCsrfToken: () => 'csrf-secret-token',
    });

    const res = await client.redshift.startProvisioning(
      { accountId: 'acc-1', region: 'us-east-1' },
      {
        namespace: {
          mode: 'CREATE',
          name: 'analytics',
          databaseName: 'warehouse',
          adminUsername: 'warehouse_admin',
          credentialMode: 'AWS_MANAGED',
          iamRoleArns: [],
        },
        workgroup: { name: 'analytics-wg', baseCapacity: 32, maxCapacity: 128 },
        network: {
          vpcId: 'vpc-1',
          subnetIds: ['subnet-1', 'subnet-2', 'subnet-3'],
          securityGroupIds: ['sg-1'],
          publiclyAccessible: false,
        },
        security: {
          encryptionMode: 'AWS_MANAGED',
          requireSsl: true,
          auditLogging: true,
        },
        tags: { Environment: 'development' },
        costAcknowledged: true,
      },
    );

    expect(res.data.operationId).toBe('op-123');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/v1/accounts/acc-1/regions/us-east-1/provisioning');
    expect(init.credentials).toBe('include');
    const headers = init.headers as Record<string, string>;
    expect(headers['X-CSRF-Token']).toBe('csrf-secret-token');
    expect(headers['Idempotency-Key']).toBeTruthy();
    expect(headers['X-Request-ID']).toBeTruthy();
  });

  it('normalizes 422 validation errors into ApiClientError with fieldErrors', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: 'NETWORK_CONFIGURATION_INVALID',
            message: 'The selected network configuration is incompatible.',
            retryable: false,
            fieldErrors: [
              {
                field: 'network.subnetIds',
                code: 'SUBNET_VPC_MISMATCH',
                message: 'Select subnets belonging to the selected VPC.',
              },
            ],
          },
          meta: { requestId: 'req-003', timestamp: '2026-12-01T10:01:00Z' },
        }),
        { status: 422, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = createApiClient({ fetchImpl: fetchMock });

    await expect(
      client.network.validateNetwork(
        { accountId: 'acc-1', region: 'us-east-1' },
        {
          vpcId: 'vpc-1',
          subnetIds: ['subnet-other'],
          securityGroupIds: ['sg-1'],
          publiclyAccessible: false,
        },
      ),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ApiClientError);
      const apiErr = err as ApiClientError;
      expect(apiErr.status).toBe(422);
      expect(apiErr.isValidationError).toBe(true);
      expect(apiErr.code).toBe('NETWORK_CONFIGURATION_INVALID');
      expect(apiErr.fieldErrors).toHaveLength(1);
      expect(apiErr.fieldErrors[0].field).toBe('network.subnetIds');
      expect(apiErr.requestId).toBe('req-003');
      return true;
    });
  });

  it('serializes list query parameters for resource collections', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [],
          meta: { requestId: 'req-1', timestamp: '2026-12-01T10:05:00Z' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const client = createApiClient({ fetchImpl: fetchMock });
    await client.redshift.listWorkgroups(
      { accountId: 'acc-1', region: 'us-east-1' },
      { limit: 25, sort: 'name', order: 'asc', search: 'analytics', status: 'AVAILABLE' },
    );

    const [url] = fetchMock.mock.calls[0];
    expect(url).toBe(
      '/api/v1/accounts/acc-1/regions/us-east-1/workgroups?limit=25&search=analytics&sort=name&order=asc&status=AVAILABLE',
    );
  });

  it('sends destructive-action confirmations in the X-Confirmation-Id header', async () => {
    const fetchMock = vi.fn().mockImplementation(
      async () => new Response(null, { status: 204 }),
    );
    const client = createApiClient({
      baseUrl: '/api/v1',
      fetchImpl: fetchMock,
      getCsrfToken: () => 'csrf',
    });
    const scope = { accountId: 'acc-1', region: 'us-east-1' };
    await client.redshift.deleteWorkgroup(scope, 'wg-1', 'conf-1');
    await client.network.removeSecurityGroupRule(scope, 'sg-1', 'sgr-1', 'conf-2');
    await client.redshift.startRestoration(
      scope,
      {
        sourceType: 'SNAPSHOT',
        sourceId: 'snap-1',
        targetNamespaceName: 'analytics',
        workgroupName: 'analytics-wg',
      },
      'conf-3',
    );
    const sent = fetchMock.mock.calls.map(([url, init]) => ({
      url,
      method: init.method,
      confirmation: init.headers['X-Confirmation-Id'],
      body: init.body,
    }));
    expect(sent[0]).toMatchObject({
      url: '/api/v1/accounts/acc-1/regions/us-east-1/workgroups/wg-1',
      method: 'DELETE',
      confirmation: 'conf-1',
      body: undefined,
    });
    expect(sent[1]).toMatchObject({
      url: '/api/v1/accounts/acc-1/regions/us-east-1/security-groups/sg-1/rules/sgr-1',
      confirmation: 'conf-2',
    });
    expect(sent[2]).toMatchObject({ method: 'POST', confirmation: 'conf-3' });
  });

  it('serializes OpenAPI operations and audit-log filter query parameters', async () => {
    const fetchMock = vi.fn().mockImplementation(async () =>
      new Response(
        JSON.stringify({
          data: [],
          meta: { requestId: 'req-ops-audit', timestamp: '2026-12-18T00:00:00Z' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );
    const client = createApiClient({ fetchImpl: fetchMock });
    const scope = { accountId: 'acc-1', region: 'us-east-1' };

    await client.operations.list(scope, {
      limit: 25,
      status: 'FAILED',
      type: 'PROVISION_REDSHIFT',
    });
    await client.audit.listLogs(scope, {
      limit: 50,
      action: 'AUTHORIZATION_DENIED',
      outcome: 'DENIED',
      resourceRef: 'workgroup:sbx-wg',
      actorId: '11111111-1111-4111-8111-111111111111',
      from: '2026-12-18T00:00:00Z',
      to: '2026-12-18T01:00:00Z',
    });

    const [opsUrl] = fetchMock.mock.calls[0];
    expect(opsUrl).toBe(
      '/api/v1/accounts/acc-1/regions/us-east-1/operations?limit=25&status=FAILED&type=PROVISION_REDSHIFT',
    );

    const [auditUrl] = fetchMock.mock.calls[1];
    expect(auditUrl).toBe(
      '/api/v1/accounts/acc-1/regions/us-east-1/audit-logs?limit=50&action=AUTHORIZATION_DENIED&outcome=DENIED&resourceRef=workgroup%3Asbx-wg&actorId=11111111-1111-4111-8111-111111111111&from=2026-12-18T00%3A00%3A00Z&to=2026-12-18T01%3A00%3A00Z',
    );
  });
});
