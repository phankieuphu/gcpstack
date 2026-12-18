/**
 * Negative security checks. Each denial is asserted with its documented status/code AND with the
 * absence of side effects (no operation enqueued, no AWS resource created).
 */
import { randomUUID } from 'node:crypto';
import { SandboxClient } from './client';
import { StageRecorder } from './evidence';
import { AwsInspector } from './inspector';
import { confirm, expectRejected, findOperation, provisioningRequestBody, SKEW_MARGIN_MS, StepContext, StepFailure } from './workflow-steps';

export interface SecurityDeps {
  ctx: StepContext;
  admin: SandboxClient;
  engineer: SandboxClient;
  restricted: SandboxClient;
  inspector: AwsInspector;
}

/** Resource-free checks; safe to run before (or without) provisioning. */
export async function runSecurityChecks(deps: SecurityDeps, recorder: StageRecorder): Promise<void> {
  const { ctx, admin, engineer, restricted, inspector } = deps;
  const { config, names, scope } = ctx;
  const since = new Date(ctx.clock.now() - SKEW_MARGIN_MS).toISOString();
  const deniedNames = { ...names, namespace: `${names.namespace}-denied`, workgroup: `${names.workgroup}-denied` };
  const opt = { required: false };

  await recorder.run(
    'security: restricted identity cannot provision',
    async () => {
      await expectRejected(() => restricted.post(`${scope}/provisioning`, provisioningRequestBody(config, deniedNames), { idempotencyKey: `sbx-${config.runId}-denied-provision` }), [403], 'PERMISSION_DENIED');
      if (await findOperation(admin, ctx, 'PROVISION_REDSHIFT', deniedNames.workgroup, since)) throw new StepFailure('a provisioning operation was enqueued for a denied request');
      if ((await inspector.workgroup(deniedNames.workgroup)).exists) throw new StepFailure('a workgroup exists for a denied request');
    },
    opt,
  );

  await recorder.run(
    'security: restricted identity cannot import or delete objects',
    async () => {
      await expectRejected(
        () =>
          restricted.post(
            `${scope}/imports`,
            { workgroupName: names.workgroup, database: config.database, target: { schema: names.schema, table: names.table }, source: { bucket: config.bucket, key: names.fixtureKey }, format: 'CSV', options: { ignoreHeader: 1 }, iamRoleArn: config.dataRoleArn },
            { idempotencyKey: `sbx-${config.runId}-denied-import` },
          ),
        [403],
        'PERMISSION_DENIED',
      );
      await expectRejected(() => restricted.del(`${scope}/s3/objects`, { bucket: config.bucket, keys: [names.fixtureKey], confirmationId: randomUUID() }), [403], 'PERMISSION_DENIED');
      if (await findOperation(admin, ctx, 'IMPORT_S3', `${names.schema}.${names.table}`, since)) throw new StepFailure('an import operation was enqueued for a denied request');
    },
    opt,
  );

  await recorder.run(
    'security: disallowed account and region scope',
    async () => {
      await expectRejected(() => admin.get(`${SandboxClient.scope(randomUUID(), config.region)}/workgroups`), [403, 404]);
      const otherRegion = config.region === 'us-east-1' ? 'ap-south-2' : 'us-east-1';
      await expectRejected(() => admin.get(`${SandboxClient.scope(config.consoleAccountId, otherRegion)}/workgroups`), [404]);
    },
    opt,
  );

  await recorder.run(
    'security: IAM query with secretArn is rejected',
    async () => {
      const secretArn = `arn:aws:secretsmanager:${config.region}:${config.awsAccountNumber}:secret:sandbox-sentinel-AbCdEf`;
      await expectRejected(() => engineer.post(`${scope}/queries`, { workgroupName: names.workgroup, database: config.database, authenticationMode: 'IAM', secretArn, sql: 'SELECT 1' }), [400]);
    },
    opt,
  );

  await recorder.run(
    'security: mismatched and reused confirmations are rejected',
    async () => {
      // Keys under the run prefix that do not exist: deleting them is a no-op in S3.
      const absent = [`${names.objectPrefix}security/absent-1.csv`];
      const other = [`${names.objectPrefix}security/absent-2.csv`];
      const del = (client: SandboxClient, keys: string[], confirmationId: string) => client.del(`${scope}/s3/objects`, { bucket: config.bucket, keys, confirmationId });
      const mismatched = await confirm(admin, ctx, { action: 'DELETE_S3_OBJECTS', resourceName: config.bucket, keys: absent });
      await expectRejected(() => del(admin, other, mismatched), [412], 'CONFIRMATION_INVALID');
      const token = await confirm(admin, ctx, { action: 'DELETE_S3_OBJECTS', resourceName: config.bucket, keys: absent });
      await del(admin, absent, token);
      await expectRejected(() => del(admin, absent, token), [412], 'CONFIRMATION_INVALID');
      // Another user cannot use an administrator's confirmation.
      const foreign = await confirm(admin, ctx, { action: 'DELETE_S3_OBJECTS', resourceName: config.bucket, keys: absent });
      await expectRejected(() => del(restricted, absent, foreign), [403]);
      await expectRejected(() => del(engineer, absent, foreign), [403, 412]);
    },
    opt,
  );

  await recorder.run(
    'security: denials are audited',
    async () => {
      const res = await admin.get<Array<{ action: string; actorId?: string; outcome: string }>>(`${scope}/audit-logs?action=AUTHORIZATION_DENIED&from=${encodeURIComponent(since)}&limit=200`);
      if (!res.data.some((e) => e.actorId === restricted.identity.userId && e.outcome === 'DENIED')) throw new StepFailure('no AUTHORIZATION_DENIED audit record for the restricted identity');
    },
    opt,
  );
}

/** Requires a finished query owned by `owner`: other users must not see its status or results. */
export async function checkQueryIsolation(scope: string, owner: SandboxClient, other: SandboxClient, queryId: string): Promise<void> {
  await owner.get(`${scope}/queries/${queryId}`);
  await expectRejected(() => other.get(`${scope}/queries/${queryId}`), [404]);
  await expectRejected(() => other.get(`${scope}/queries/${queryId}/results`), [404]);
  await expectRejected(() => other.get(`${scope}/queries/${queryId}/results.csv`), [404]);
}

