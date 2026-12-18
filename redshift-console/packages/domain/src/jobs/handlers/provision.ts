import { isNotFound, Namespace, Workgroup } from '@redshift-console/aws-provider';
import type { ProvisioningRequest } from '@redshift-console/api-contract';
import { Prisma } from '@redshift-console/database';
import { pollDelayMs } from '../../operations/state';
import { validateProvisioning } from '../../validation/provisioning';
import type { JobDefinition, StepContext, StepDefinition, StepOutcome } from '../types';

export type ProvisionInput = ProvisioningRequest & { actorId?: string };

const LOG_EXPORTS = ['userlog', 'connectionlog', 'useractivitylog'];

export function managedTags(ctx: StepContext<ProvisionInput>): Record<string, string> {
  return { ...ctx.input.tags, ManagedBy: 'redshift-console', OperationId: ctx.job.id, CreatedBy: ctx.job.actorId };
}

export async function recordResource(
  ctx: StepContext<unknown>,
  r: { type: string; name: string; arn: string; status?: string; attributes?: Record<string, unknown>; managed?: boolean },
): Promise<void> {
  const { prisma } = ctx.deps;
  await prisma.resourceReference.upsert({
    where: { accountId_region_resourceType_arn: { accountId: ctx.job.accountId, region: ctx.job.region, resourceType: r.type, arn: r.arn } },
    create: {
      organizationId: ctx.job.organizationId,
      accountId: ctx.job.accountId,
      region: ctx.job.region,
      resourceType: r.type,
      resourceName: r.name,
      arn: r.arn,
      awsStatus: r.status,
      attributes: (r.attributes ?? {}) as Prisma.InputJsonValue,
      managed: r.managed ?? true,
      createdByJobId: ctx.job.id,
    },
    update: { awsStatus: r.status, observedAt: new Date(), attributes: (r.attributes ?? {}) as Prisma.InputJsonValue, deletedAt: null },
  });
}

async function ownedBy(ctx: StepContext<ProvisionInput>, arn: string): Promise<boolean> {
  const tags = await ctx.deps.provider.redshift.listTags(ctx.aws, arn);
  return tags.OperationId === ctx.job.id;
}

function waitFor(kind: 'namespace' | 'workgroup', key: string): StepDefinition<ProvisionInput> {
  return {
    key,
    async run(ctx): Promise<StepOutcome> {
      const { redshift } = ctx.deps.provider;
      const r: Namespace | Workgroup =
        kind === 'namespace' ? await redshift.getNamespace(ctx.aws, ctx.input.namespace.name) : await redshift.getWorkgroup(ctx.aws, ctx.input.workgroup.name);
      if (r.status === 'AVAILABLE') return { kind: 'done', output: { status: r.status } };
      if (['CREATING', 'MODIFYING'].includes(r.status)) {
        return { kind: 'wait', delayMs: pollDelayMs(ctx.step.attempts), output: { status: r.status }, message: `Waiting for ${kind} to become available (${r.status})` };
      }
      return { kind: 'fail', code: 'UNEXPECTED_RESOURCE_STATE', message: `The ${kind} entered state ${r.status}.`, retryable: false };
    },
  };
}

export const provisionRedshift: JobDefinition<ProvisionInput> = {
  type: 'PROVISION_REDSHIFT',
  deadlineMs: 2 * 60 * 60 * 1000,
  steps: () => [
    {
      key: 'VALIDATE_CONFIGURATION',
      async run(ctx) {
        // Re-validate against current AWS state: it may have changed since submission.
        const report = await validateProvisioning(ctx.deps.provider, ctx.aws, ctx.input, ctx.deps.provisioningPolicy, { operationId: ctx.job.id });
        if (!report.valid) {
          return { kind: 'fail', code: 'PROVISIONING_CONFIGURATION_INVALID', message: report.errors.map((e) => e.message).join(' '), details: { errors: report.errors } };
        }
        ctx.result.warnings = report.warnings.map((w) => w.message);
        return { kind: 'done', output: { warnings: report.warnings.length } };
      },
    },
    {
      key: 'CREATE_NAMESPACE',
      async run(ctx) {
        const { redshift } = ctx.deps.provider;
        const ns = ctx.input.namespace;
        if (ns.mode === 'REUSE') {
          const existing = await redshift.getNamespace(ctx.aws, ns.name);
          ctx.addCreatedResource({ type: 'NAMESPACE', name: existing.name, arn: existing.arn, reused: true });
          return { kind: 'skip', output: { reused: true, arn: existing.arn }, reason: 'Existing namespace reused' };
        }
        // Reconcile uncertain outcomes: a namespace tagged with this operation was created by us.
        try {
          const existing = await redshift.getNamespace(ctx.aws, ns.name);
          if (await ownedBy(ctx, existing.arn)) {
            ctx.addCreatedResource({ type: 'NAMESPACE', name: existing.name, arn: existing.arn });
            return { kind: 'done', output: { arn: existing.arn, reconciled: true } };
          }
          return { kind: 'fail', code: 'RESOURCE_EXISTS', message: `Namespace ${ns.name} already exists and was not created by this operation.` };
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
        const customerKey = ctx.input.security.encryptionMode === 'CUSTOMER_MANAGED' ? ctx.input.security.kmsKeyId : undefined;
        const created = await redshift.createNamespace(ctx.aws, {
          name: ns.name,
          databaseName: ns.databaseName!,
          adminUsername: ns.adminUsername,
          manageAdminPassword: true,
          adminPasswordSecretKmsKeyId: ns.credentialMode === 'SECRETS_MANAGER' ? customerKey : undefined,
          kmsKeyId: customerKey,
          iamRoles: ns.iamRoleArns,
          defaultIamRoleArn: ns.defaultIamRoleArn,
          logExports: ctx.input.security.auditLogging ? LOG_EXPORTS : [],
          tags: managedTags(ctx),
        });
        ctx.addCreatedResource({ type: 'NAMESPACE', name: created.name, arn: created.arn });
        await recordResource(ctx, { type: 'NAMESPACE', name: created.name, arn: created.arn, status: created.status });
        return { kind: 'done', output: { arn: created.arn } };
      },
    },
    waitFor('namespace', 'WAIT_NAMESPACE_AVAILABLE'),
    {
      key: 'CREATE_WORKGROUP',
      async run(ctx) {
        const { redshift } = ctx.deps.provider;
        const wg = ctx.input.workgroup;
        try {
          const existing = await redshift.getWorkgroup(ctx.aws, wg.name);
          if (await ownedBy(ctx, existing.arn)) {
            ctx.addCreatedResource({ type: 'WORKGROUP', name: existing.name, arn: existing.arn });
            return { kind: 'done', output: { arn: existing.arn, reconciled: true } };
          }
          return { kind: 'fail', code: 'RESOURCE_EXISTS', message: `Workgroup ${wg.name} already exists and was not created by this operation.` };
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
        const created = await redshift.createWorkgroup(ctx.aws, {
          name: wg.name,
          namespaceName: ctx.input.namespace.name,
          baseCapacity: wg.baseCapacity,
          maxCapacity: wg.maxCapacity,
          subnetIds: ctx.input.network.subnetIds,
          securityGroupIds: ctx.input.network.securityGroupIds,
          publiclyAccessible: ctx.input.network.publiclyAccessible,
          enhancedVpcRouting: ctx.input.network.enhancedVpcRouting ?? false,
          configParameters: { require_ssl: String(ctx.input.security.requireSsl) },
          tags: managedTags(ctx),
        });
        ctx.addCreatedResource({ type: 'WORKGROUP', name: created.name, arn: created.arn });
        await recordResource(ctx, { type: 'WORKGROUP', name: created.name, arn: created.arn, status: created.status });
        return { kind: 'done', output: { arn: created.arn } };
      },
    },
    waitFor('workgroup', 'WAIT_WORKGROUP_AVAILABLE'),
    {
      key: 'APPLY_SETTINGS',
      async run(ctx) {
        const wg = ctx.input.workgroup;
        if (wg.usageLimitRpuHours === undefined) return { kind: 'skip', reason: 'No usage limit requested' };
        const { redshift } = ctx.deps.provider;
        const workgroup = await redshift.getWorkgroup(ctx.aws, wg.name);
        const period = wg.usageLimitPeriod ?? 'monthly';
        const existing = await redshift.listUsageLimits(ctx.aws, { resourceArn: workgroup.arn });
        const match = existing.items.find((l) => l.usageType === 'serverless-compute' && l.period === period);
        const limit = match
          ? await redshift.updateUsageLimit(ctx.aws, match.id, { amount: wg.usageLimitRpuHours, breachAction: wg.usageLimitBreachAction ?? 'log' })
          : await redshift.createUsageLimit(ctx.aws, {
              resourceArn: workgroup.arn,
              usageType: 'serverless-compute',
              amount: wg.usageLimitRpuHours,
              period,
              breachAction: wg.usageLimitBreachAction ?? 'log',
            });
        return { kind: 'done', output: { usageLimitId: limit.id } };
      },
    },
    {
      key: 'VERIFY_CONFIGURATION',
      async run(ctx) {
        const { redshift } = ctx.deps.provider;
        const [ns, wg] = await Promise.all([redshift.getNamespace(ctx.aws, ctx.input.namespace.name), redshift.getWorkgroup(ctx.aws, ctx.input.workgroup.name)]);
        const drift: string[] = [];
        if (wg.namespaceName !== ns.name) drift.push('workgroup is not attached to the expected namespace');
        if (wg.baseCapacity !== ctx.input.workgroup.baseCapacity) drift.push(`base capacity is ${wg.baseCapacity}`);
        if (ctx.input.workgroup.maxCapacity !== undefined && wg.maxCapacity !== ctx.input.workgroup.maxCapacity) drift.push(`max capacity is ${wg.maxCapacity}`);
        if (wg.publiclyAccessible !== ctx.input.network.publiclyAccessible) drift.push('public accessibility differs');
        if ([...wg.subnetIds].sort().join() !== [...ctx.input.network.subnetIds].sort().join()) drift.push('subnets differ');
        if (ctx.input.namespace.mode === 'CREATE' && [...ns.iamRoles].sort().join() !== [...ctx.input.namespace.iamRoleArns].sort().join()) drift.push('IAM roles differ');
        if (drift.length) return { kind: 'fail', code: 'CONFIGURATION_VERIFICATION_FAILED', message: `AWS configuration does not match the request: ${drift.join('; ')}.`, retryable: true };
        return { kind: 'done', output: { verified: true } };
      },
    },
    {
      key: 'PUBLISH_ENDPOINT',
      async run(ctx) {
        const wg = await ctx.deps.provider.redshift.getWorkgroup(ctx.aws, ctx.input.workgroup.name);
        if (!wg.endpoint) return { kind: 'wait', delayMs: pollDelayMs(ctx.step.attempts), message: 'Waiting for the workgroup endpoint' };
        const db = ctx.input.namespace.databaseName ?? 'dev';
        ctx.result.endpoint = {
          address: wg.endpoint.address,
          port: wg.endpoint.port,
          jdbcUrl: `jdbc:redshift://${wg.endpoint.address}:${wg.endpoint.port}/${db}`,
        };
        await recordResource(ctx, { type: 'WORKGROUP', name: wg.name, arn: wg.arn, status: wg.status, attributes: { endpoint: wg.endpoint.address } });
        return { kind: 'done', output: { address: wg.endpoint.address } };
      },
    },
  ],
};
