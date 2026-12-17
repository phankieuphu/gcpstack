import { isNotFound } from '@redshift-console/aws-provider';
import { pollDelayMs } from '../../operations/state';
import type { JobDefinition, StepContext } from '../types';

export interface DeleteWorkgroupInput {
  workgroupName: string;
}

export interface DeleteNamespaceInput {
  namespaceName: string;
  finalSnapshotName?: string;
}

export interface RestoreInput {
  sourceType: 'SNAPSHOT' | 'RECOVERY_POINT';
  sourceId: string;
  targetNamespaceName: string;
  workgroupName: string;
}

async function markDeleted(ctx: StepContext<unknown>, type: string, name: string): Promise<void> {
  await ctx.deps.prisma.resourceReference.updateMany({
    where: { accountId: ctx.job.accountId, region: ctx.job.region, resourceType: type, resourceName: name, deletedAt: null },
    data: { deletedAt: new Date(), awsStatus: 'DELETED', observedAt: new Date() },
  });
}

export const deleteWorkgroup: JobDefinition<DeleteWorkgroupInput> = {
  type: 'DELETE_WORKGROUP',
  deadlineMs: 60 * 60 * 1000,
  steps: () => [
    {
      key: 'DELETE_WORKGROUP',
      async run(ctx) {
        const { redshift } = ctx.deps.provider;
        try {
          const wg = await redshift.getWorkgroup(ctx.aws, ctx.input.workgroupName);
          if (wg.status === 'DELETING') return { kind: 'done', output: { alreadyDeleting: true } };
          if (wg.status === 'CREATING' || wg.status === 'MODIFYING') {
            return { kind: 'wait', delayMs: pollDelayMs(ctx.step.attempts), message: `Workgroup is ${wg.status}; deletion will start when it settles` };
          }
          await redshift.deleteWorkgroup(ctx.aws, ctx.input.workgroupName);
          return { kind: 'done', output: { arn: wg.arn } };
        } catch (err) {
          if (isNotFound(err)) return { kind: 'done', output: { alreadyDeleted: true } };
          throw err;
        }
      },
    },
    {
      key: 'WAIT_WORKGROUP_DELETED',
      async run(ctx) {
        try {
          const wg = await ctx.deps.provider.redshift.getWorkgroup(ctx.aws, ctx.input.workgroupName);
          return { kind: 'wait', delayMs: pollDelayMs(ctx.step.attempts), output: { status: wg.status } };
        } catch (err) {
          if (!isNotFound(err)) throw err;
          await markDeleted(ctx, 'WORKGROUP', ctx.input.workgroupName);
          return { kind: 'done', output: { verified: true } };
        }
      },
    },
  ],
};

export const deleteNamespace: JobDefinition<DeleteNamespaceInput> = {
  type: 'DELETE_NAMESPACE',
  deadlineMs: 60 * 60 * 1000,
  steps: () => [
    {
      key: 'CHECK_DEPENDENCIES',
      async run(ctx) {
        const { items } = await ctx.deps.provider.redshift.listWorkgroups(ctx.aws, {});
        const dependents = items.filter((w) => w.namespaceName === ctx.input.namespaceName);
        if (dependents.length) {
          return {
            kind: 'fail',
            code: 'DEPENDENT_RESOURCES_EXIST',
            message: `Delete workgroup ${dependents.map((d) => d.name).join(', ')} before deleting the namespace.`,
            retryable: true,
          };
        }
        return { kind: 'done' };
      },
    },
    {
      key: 'DELETE_NAMESPACE',
      async run(ctx) {
        const { redshift } = ctx.deps.provider;
        try {
          const ns = await redshift.getNamespace(ctx.aws, ctx.input.namespaceName);
          if (ns.status === 'DELETING') return { kind: 'done', output: { alreadyDeleting: true } };
          if (ns.status === 'MODIFYING') return { kind: 'wait', delayMs: pollDelayMs(ctx.step.attempts), message: 'Namespace is MODIFYING' };
          await redshift.deleteNamespace(ctx.aws, ctx.input.namespaceName, { finalSnapshotName: ctx.input.finalSnapshotName });
          return { kind: 'done', output: { arn: ns.arn, finalSnapshotName: ctx.input.finalSnapshotName } };
        } catch (err) {
          if (isNotFound(err)) return { kind: 'done', output: { alreadyDeleted: true } };
          throw err;
        }
      },
    },
    {
      key: 'WAIT_NAMESPACE_DELETED',
      async run(ctx) {
        try {
          const ns = await ctx.deps.provider.redshift.getNamespace(ctx.aws, ctx.input.namespaceName);
          return { kind: 'wait', delayMs: pollDelayMs(ctx.step.attempts), output: { status: ns.status } };
        } catch (err) {
          if (!isNotFound(err)) throw err;
          await markDeleted(ctx, 'NAMESPACE', ctx.input.namespaceName);
          if (ctx.input.finalSnapshotName) ctx.result.finalSnapshotName = ctx.input.finalSnapshotName;
          return { kind: 'done', output: { verified: true } };
        }
      },
    },
  ],
};

export const restoreSnapshot: JobDefinition<RestoreInput> = {
  type: 'RESTORE_SNAPSHOT',
  deadlineMs: 6 * 60 * 60 * 1000,
  steps: () => [
    {
      key: 'START_RESTORE',
      async run(ctx) {
        const { redshift } = ctx.deps.provider;
        if (ctx.step.output.started) return { kind: 'done', output: ctx.step.output };
        const ns = await redshift.getNamespace(ctx.aws, ctx.input.targetNamespaceName);
        if (ns.status !== 'AVAILABLE') return { kind: 'wait', delayMs: pollDelayMs(ctx.step.attempts), message: `Namespace is ${ns.status}` };
        if (ctx.input.sourceType === 'SNAPSHOT') {
          await redshift.restoreFromSnapshot(ctx.aws, { namespaceName: ctx.input.targetNamespaceName, workgroupName: ctx.input.workgroupName, snapshotName: ctx.input.sourceId });
        } else {
          await redshift.restoreFromRecoveryPoint(ctx.aws, { namespaceName: ctx.input.targetNamespaceName, workgroupName: ctx.input.workgroupName, recoveryPointId: ctx.input.sourceId });
        }
        return { kind: 'done', output: { started: true } };
      },
    },
    {
      key: 'WAIT_NAMESPACE_AVAILABLE',
      async run(ctx) {
        const ns = await ctx.deps.provider.redshift.getNamespace(ctx.aws, ctx.input.targetNamespaceName);
        if (ns.status === 'AVAILABLE') return { kind: 'done' };
        return { kind: 'wait', delayMs: pollDelayMs(ctx.step.attempts, { maxMs: 60_000 }), output: { status: ns.status } };
      },
    },
  ],
};
