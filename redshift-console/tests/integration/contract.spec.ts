/**
 * Contract tests: the OpenAPI document is the authoritative contract shared with the frontend.
 *  1. Every NestJS route is documented and every documented operation is implemented.
 *  2. Live API responses validate against the documented response schemas.
 */
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { AuthController } from '../../apps/api/src/auth/auth.controller';
import { HealthController } from '../../apps/api/src/core/health.controller';
import { AccountsController } from '../../apps/api/src/modules/accounts.controller';
import { DataController } from '../../apps/api/src/modules/data.controller';
import { InfraController } from '../../apps/api/src/modules/infra.controller';
import { OperationsController } from '../../apps/api/src/modules/operations.controller';
import { QueriesController } from '../../apps/api/src/modules/queries.controller';
import { RedshiftController } from '../../apps/api/src/modules/redshift.controller';
import { Client, createHarness, Harness, provisioningBody, ROLE } from './harness';

interface OpenApi {
  paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema: unknown }>; $ref?: string }> }>>;
  components: { schemas: Record<string, unknown>; responses: Record<string, unknown> };
}

const spec = parse(readFileSync(path.resolve(__dirname, '../../packages/api-contract/openapi.yaml'), 'utf8')) as OpenApi;
const controllers = [HealthController, AuthController, AccountsController, RedshiftController, InfraController, DataController, QueriesController, OperationsController];

function implementedRoutes(): string[] {
  const out: string[] = [];
  for (const ctrl of controllers) {
    const base = String(Reflect.getMetadata(PATH_METADATA, ctrl) ?? '');
    for (const key of Object.getOwnPropertyNames(ctrl.prototype)) {
      const handler = ctrl.prototype[key];
      if (key === 'constructor' || typeof handler !== 'function') continue;
      const routePath = Reflect.getMetadata(PATH_METADATA, handler);
      const method = Reflect.getMetadata(METHOD_METADATA, handler);
      if (routePath === undefined || method === undefined) continue;
      const full = `/${[base, routePath].filter((p) => p && p !== '/').join('/')}`.replace(/:(\w+)/g, '{$1}');
      out.push(`${RequestMethod[method].toLowerCase()} ${full}`);
    }
  }
  return out.sort();
}

describe('OpenAPI route parity', () => {
  it('documents exactly the implemented routes', () => {
    const documented = Object.entries(spec.paths)
      .flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m} ${p}`))
      .sort();
    expect(implementedRoutes()).toEqual(documented);
  });

  it('covers every endpoint of the implementation plan (section 2.4)', () => {
    const S = '/accounts/{accountId}/regions/{region}';
    const plan = [
      'get /auth/login', 'get /auth/callback', 'post /auth/logout', 'get /auth/me', 'get /accounts', 'post /accounts', 'post /accounts/{accountId}/validate', 'get /accounts/{accountId}/regions', 'get /preferences', 'patch /preferences',
      `get ${S}/dashboard`, `get ${S}/namespaces`, `post ${S}/namespaces`, `get ${S}/namespaces/{name}`, `patch ${S}/namespaces/{name}`, `delete ${S}/namespaces/{name}`,
      `get ${S}/workgroups`, `post ${S}/workgroups`, `get ${S}/workgroups/{name}`, `patch ${S}/workgroups/{name}`, `delete ${S}/workgroups/{name}`, `get ${S}/workgroups/{name}/endpoint`,
      `get ${S}/usage-limits`, `post ${S}/usage-limits`, `patch ${S}/usage-limits/{id}`, `delete ${S}/usage-limits/{id}`, `post ${S}/provisioning/validate`, `post ${S}/provisioning`,
      `get ${S}/snapshots`, `post ${S}/snapshots`, `delete ${S}/snapshots/{id}`, `get ${S}/recovery-points`, `post ${S}/restorations`,
      `get ${S}/iam/roles`, `post ${S}/iam/roles`, `get ${S}/iam/roles/{id}`, `get ${S}/iam/policies`, `post ${S}/iam/policies`, `post ${S}/iam/validate`, `put ${S}/namespaces/{name}/roles`,
      `get ${S}/kms/keys`, `get ${S}/secrets`, `post ${S}/secrets`, `get ${S}/security/{namespace}`, `patch ${S}/security/{namespace}`, `get ${S}/database-principals`, `post ${S}/database-principals`, `put ${S}/database-grants`,
      `get ${S}/s3/buckets`, `post ${S}/s3/buckets`, `get ${S}/s3/buckets/{bucket}/objects`, `post ${S}/s3/uploads`, `post ${S}/s3/uploads/{id}/complete`, `delete ${S}/s3/objects`, `get ${S}/s3/buckets/{bucket}/security`, `patch ${S}/s3/buckets/{bucket}/security`, `post ${S}/imports`, `post ${S}/exports`,
      `get ${S}/vpcs`, `post ${S}/vpcs`, `get ${S}/subnets`, `post ${S}/subnets`, `get ${S}/security-groups`, `post ${S}/security-groups`, `post ${S}/security-groups/{id}/rules`, `delete ${S}/security-groups/{id}/rules/{ruleId}`, `post ${S}/network/validate`,
      `get ${S}/rds/databases`, `post ${S}/rds/connections/test`, `get ${S}/rds/integrations`, `post ${S}/rds/integrations`, `delete ${S}/rds/integrations/{id}`,
      `post ${S}/queries`, `get ${S}/queries/{id}`, `post ${S}/queries/{id}/cancel`, `get ${S}/queries/{id}/results`, `get ${S}/queries/{id}/results.csv`, `get ${S}/query-history`, `get ${S}/saved-queries`, `post ${S}/saved-queries`, `patch ${S}/saved-queries/{id}`, `delete ${S}/saved-queries/{id}`, `get ${S}/catalog`,
      `get ${S}/metrics`, `get ${S}/cost-estimates`, `get ${S}/operations`, `get ${S}/operations/{id}`, `post ${S}/operations/{id}/retry`, `get ${S}/audit-logs`, `post ${S}/confirmations`,
    ];
    expect(plan).toHaveLength(90);
    const implemented = new Set(implementedRoutes());
    expect(plan.filter((r) => !implemented.has(r))).toEqual([]);
  });
});

describe('live responses conform to the OpenAPI schemas', () => {
  let h: Harness;
  let admin: Client;
  let scope: string;
  let accountNumber: string;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  ajv.addSchema({ $id: 'openapi', components: spec.components }, 'openapi');

  const validate = (method: string, templatePath: string, status: number, body: unknown) => {
    const op = spec.paths[templatePath][method];
    let response = op.responses[String(status)];
    if (response.$ref) response = spec.components.responses[response.$ref.split('/').pop()!] as typeof response;
    const schema = response.content?.['application/json']?.schema;
    if (!schema) return;
    const rewritten = JSON.parse(JSON.stringify(schema).replace(/"#\/components\//g, '"openapi#/components/'));
    const fn = ajv.compile(rewritten);
    if (!fn(body)) throw new Error(`${method.toUpperCase()} ${templatePath} ${status}: ${ajv.errorsText(fn.errors)}`);
  };

  beforeAll(async () => {
    h = await createHarness();
    admin = await h.login('admin');
    ({ scope, accountNumber } = await h.registerAccount(admin));
  });
  afterAll(() => h.close());

  it('rejects bodies that violate the contract (validator self-check)', () => {
    expect(() => validate('get', '/accounts', 200, { data: 'not-an-array', meta: { requestId: 'r', timestamp: '2026-12-01T00:00:00Z' } })).toThrow();
    expect(() => validate('get', '/accounts', 200, { data: [] })).toThrow(/meta/);
    expect(() => validate('get', '/auth/me', 401, { error: { code: 'X', message: 'm' }, meta: { requestId: 'r', timestamp: '2026-12-01T00:00:00Z' } })).toThrow(/retryable/);
  });

  it('validates representative success and error responses', async () => {
    const S = '/accounts/{accountId}/regions/{region}';
    const check = async (method: string, template: string, res: { status: number; body: unknown }) => validate(method, template, res.status, res.body);
    await check('get', '/auth/me', await admin.get('/api/v1/auth/me'));
    await check('get', '/accounts', await admin.get('/api/v1/accounts'));
    await check('get', `${S}/workgroups`, await admin.get(`${scope}/workgroups`));
    await check('get', `${S}/namespaces/{name}`, await admin.get(`${scope}/namespaces/analytics`));
    await check('get', `${S}/workgroups/{name}/endpoint`, await admin.get(`${scope}/workgroups/analytics-workgroup/endpoint`));
    await check('get', `${S}/dashboard`, await admin.get(`${scope}/dashboard`));
    await check('post', `${S}/provisioning/validate`, await admin.post(`${scope}/provisioning/validate`, provisioningBody(accountNumber)));
    const accepted = await admin.post(`${scope}/provisioning`, provisioningBody(accountNumber), { 'Idempotency-Key': 'contract-key-0001' });
    await check('post', `${S}/provisioning`, accepted);
    await h.runJob(accepted.body.data.operationId);
    await check('get', `${S}/operations/{id}`, await admin.get(`${scope}/operations/${accepted.body.data.operationId}`));
    const invalid = await admin.post(`${scope}/provisioning`, provisioningBody(accountNumber, { costAcknowledged: false }), { 'Idempotency-Key': 'contract-key-0002' });
    expect(invalid.status).toBe(422);
    await check('post', `${S}/provisioning`, invalid);
    const q = await admin.post(`${scope}/queries`, { workgroupName: 'analytics-workgroup', database: 'warehouse', sql: 'SELECT 1 AS result' });
    await check('post', `${S}/queries`, q);
    await admin.get(`${scope}/queries/${q.body.data.queryId}`);
    await check('get', `${S}/queries/{id}`, await admin.get(`${scope}/queries/${q.body.data.queryId}`));
    await check('get', `${S}/queries/{id}/results`, await admin.get(`${scope}/queries/${q.body.data.queryId}/results`));
    await check('get', `${S}/query-history`, await admin.get(`${scope}/query-history`));
    await check('get', `${S}/iam/roles/{id}`, await admin.get(`${scope}/iam/roles/RedshiftDataRole`));
    await check('post', `${S}/iam/validate`, await admin.post(`${scope}/iam/validate`, { roleArn: ROLE(accountNumber), requiredCapabilities: ['REDSHIFT_TRUST'] }));
    await check('post', `${S}/network/validate`, await admin.post(`${scope}/network/validate`, { vpcId: 'vpc-0123456789abcdef0', subnetIds: ['subnet-0123456789abcdef0'], securityGroupIds: ['sg-0123456789abcdef0'] }));
    await check('get', `${S}/s3/buckets`, await admin.get(`${scope}/s3/buckets`));
    await check('get', `${S}/metrics`, await admin.get(`${scope}/metrics?workgroupName=analytics-workgroup`));
    await check('get', `${S}/cost-estimates`, await admin.get(`${scope}/cost-estimates`));
    await check('post', `${S}/confirmations`, await admin.post(`${scope}/confirmations`, { action: 'DELETE_WORKGROUP', resourceName: 'analytics-workgroup' }));
    await check('get', `${S}/audit-logs`, await admin.get(`${scope}/audit-logs`));
    await check('get', `${S}/rds/databases`, await admin.get(`${scope}/rds/databases`));
    await check('get', `${S}/workgroups/{name}`, await admin.get(`${scope}/workgroups/missing-wg`));
  });
});
