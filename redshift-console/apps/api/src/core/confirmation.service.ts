import { Inject, Injectable } from '@nestjs/common';
import { ConfirmableAction, CONFIRMABLE_ACTIONS, ConfirmationRequest, ConfirmationToken, ErrorCodes } from '@redshift-console/api-contract';
import { AwsProvider, isNotFound } from '@redshift-console/aws-provider';
import { Prisma, PrismaClient } from '@redshift-console/database';
import { canonicalJson, sha256 } from '@redshift-console/domain';
import type { Request } from 'express';
import { APP_CONFIG, AppConfig } from '../config';
import { AppError, conflict, notFound } from '../common/errors';
import type { RegionScope } from '../common/types';
import { AWS_PROVIDER, PRISMA } from './tokens';

interface Target {
  fingerprint: Record<string, unknown>;
  impact: string[];
}

export interface ConfirmationOptions {
  createFinalSnapshot?: boolean;
  finalSnapshotName?: string;
  keys?: string[];
  sourceType?: 'SNAPSHOT' | 'RECOVERY_POINT';
  sourceId?: string;
}

/**
 * Destructive-action confirmations. A confirmation is bound to the actor, the account/region,
 * the action, the typed resource name and a fingerprint of the reviewed AWS configuration.
 * It is short-lived and single-use; if the resource changed since review the action fails (412).
 */
@Injectable()
export class ConfirmationService {
  constructor(
    @Inject(PRISMA) private readonly prisma: PrismaClient,
    @Inject(AWS_PROVIDER) private readonly provider: AwsProvider,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private async describe(scope: RegionScope, action: ConfirmableAction, name: string, options: ConfirmationOptions): Promise<Target> {
    const { redshift, s3, network } = this.provider;
    const ctx = scope.aws;
    const missing = () => notFound(`${CONFIRMABLE_ACTIONS[action].toLowerCase().replace('_', ' ')} ${name} was not found.`);
    try {
      switch (action) {
        case 'DELETE_WORKGROUP': {
          const wg = await redshift.getWorkgroup(ctx, name);
          const limits = await redshift.listUsageLimits(ctx, { resourceArn: wg.arn });
          return {
            fingerprint: { arn: wg.arn, namespace: wg.namespaceName, base: wg.baseCapacity, subnets: [...wg.subnetIds].sort() },
            impact: [
              `Workgroup ${wg.name} (${wg.baseCapacity} RPU base capacity) will be deleted.`,
              `Its endpoint ${wg.endpoint?.address ?? ''} will stop accepting connections.`.replace('  ', ' '),
              `${limits.items.length} usage limit(s) attached to the workgroup will be deleted.`,
              `Namespace ${wg.namespaceName} and its data are retained.`,
            ],
          };
        }
        case 'DELETE_NAMESPACE': {
          const ns = await redshift.getNamespace(ctx, name);
          const { items } = await redshift.listWorkgroups(ctx, {});
          const dependents = items.filter((w) => w.namespaceName === name).map((w) => w.name);
          if (dependents.length) throw conflict(`Delete workgroup ${dependents.join(', ')} before deleting namespace ${name}.`, ErrorCodes.DEPENDENT_RESOURCES_EXIST);
          return {
            fingerprint: { arn: ns.arn, db: ns.databaseName, roles: [...ns.iamRoles].sort() },
            impact: [
              `Namespace ${ns.name} and database ${ns.databaseName} will be deleted.`,
              options.createFinalSnapshot ? `A final snapshot named ${options.finalSnapshotName} will be created first.` : 'No final snapshot will be created; all data will be permanently lost.',
              'Recovery points for the namespace will no longer be available.',
            ],
          };
        }
        case 'DELETE_SNAPSHOT': {
          const s = await redshift.getSnapshot(ctx, name);
          return { fingerprint: { arn: s.arn, namespace: s.namespaceName }, impact: [`Snapshot ${s.name} of namespace ${s.namespaceName} will be permanently deleted.`] };
        }
        case 'DELETE_S3_OBJECTS': {
          const keys = [...new Set(options.keys ?? [])].sort();
          let bytes = 0;
          let found = 0;
          for (const key of keys.slice(0, 50)) {
            try {
              bytes += (await s3.headObject(ctx, name, key)).size;
              found++;
            } catch (err) {
              if (!isNotFound(err)) throw err;
            }
          }
          return {
            fingerprint: { bucket: name, keys },
            impact: [`${keys.length} object(s) in bucket ${name} will be permanently deleted${keys.length <= 50 ? ` (${found} found, ${bytes} bytes)` : ''}.`, 'Deleted objects cannot be recovered unless bucket versioning is enabled.'],
          };
        }
        case 'DELETE_SECURITY_GROUP_RULE': {
          const [groupId, ruleId] = name.split('/');
          const [group] = await network.describeSecurityGroups(ctx, { groupIds: [groupId] });
          const rule = group?.rules.find((r) => r.ruleId === ruleId);
          if (!rule) throw missing();
          return {
            fingerprint: { groupId, rule },
            impact: [`${rule.direction} rule ${rule.protocol} ${rule.fromPort}-${rule.toPort} ${rule.cidr ?? rule.referencedGroupId} will be removed from ${group.groupName}.`, 'Connections relying on this rule will be refused.'],
          };
        }
        case 'DELETE_RDS_INTEGRATION': {
          const integration = await this.prisma.rdsIntegration.findFirst({ where: { id: /^[0-9a-f-]{36}$/i.test(name) ? name : undefined, accountId: scope.account.id, region: scope.region, status: { not: 'DELETED' } } });
          if (!integration) throw missing();
          return {
            fingerprint: { id: integration.id, version: integration.version },
            impact: [`External schema ${integration.externalSchema} in ${integration.databaseName} will be dropped.`, 'Federated queries using this schema will fail.'],
          };
        }
        case 'RESTORE_NAMESPACE': {
          const ns = await redshift.getNamespace(ctx, name);
          return {
            fingerprint: { arn: ns.arn, sourceType: options.sourceType, sourceId: options.sourceId },
            impact: [`All current data in namespace ${ns.name} will be replaced by ${options.sourceType === 'SNAPSHOT' ? 'snapshot' : 'recovery point'} ${options.sourceId}.`, 'Changes made after the restore point will be lost.'],
          };
        }
      }
    } catch (err) {
      if (isNotFound(err)) throw missing();
      throw err;
    }
  }

  private hash(req: Request, scope: RegionScope, action: string, name: string, target: Target, options: ConfirmationOptions): string {
    return sha256(canonicalJson({ actor: req.principal!.userId, account: scope.account.id, region: scope.region, action, name, fingerprint: target.fingerprint, options }));
  }

  private optionsOf(body: ConfirmationRequest): ConfirmationOptions {
    return {
      createFinalSnapshot: body.createFinalSnapshot || undefined,
      finalSnapshotName: body.createFinalSnapshot ? body.finalSnapshotName : undefined,
      keys: body.keys ? [...new Set(body.keys)].sort() : undefined,
      sourceType: body.sourceType,
      sourceId: body.sourceId,
    };
  }

  async create(req: Request, scope: RegionScope, body: ConfirmationRequest): Promise<ConfirmationToken> {
    const options = this.optionsOf(body);
    const target = await this.describe(scope, body.action, body.resourceName, options);
    const expiresAt = new Date(Date.now() + this.config.CONFIRMATION_TTL_SECONDS * 1000);
    const row = await this.prisma.confirmation.create({
      data: {
        organizationId: req.principal!.organizationId,
        actorId: req.principal!.userId,
        accountId: scope.account.id,
        region: scope.region,
        action: body.action,
        resourceType: CONFIRMABLE_ACTIONS[body.action],
        resourceName: body.resourceName,
        targetHash: this.hash(req, scope, body.action, body.resourceName, target, options),
        impact: target.impact as Prisma.InputJsonValue,
        options: options as Prisma.InputJsonValue,
        expiresAt,
      },
    });
    return { confirmationId: row.id, expiresAt: expiresAt.toISOString(), resourceName: body.resourceName, action: body.action, impactSummary: target.impact };
  }

  /**
   * Validates and atomically consumes a confirmation for the action being executed.
   * Returns the options captured at review time (e.g. final snapshot name).
   */
  async consume(req: Request, scope: RegionScope, confirmationId: string | undefined, action: ConfirmableAction, resourceName: string, expected: Partial<ConfirmationOptions> = {}): Promise<ConfirmationOptions> {
    if (!confirmationId) {
      throw new AppError(412, ErrorCodes.CONFIRMATION_REQUIRED, 'This destructive action requires a confirmation. Create one with POST /confirmations after reviewing the impact.');
    }
    const invalid = (msg: string) => new AppError(412, ErrorCodes.CONFIRMATION_INVALID, msg);
    if (!/^[0-9a-f-]{36}$/i.test(confirmationId)) throw invalid('The confirmation is invalid.');
    const row = await this.prisma.confirmation.findUnique({ where: { id: confirmationId } });
    if (!row || row.actorId !== req.principal!.userId || row.accountId !== scope.account.id || row.region !== scope.region || row.action !== action || row.resourceName !== resourceName) {
      throw invalid('The confirmation does not match this action, resource or user.');
    }
    if (row.consumedAt) throw invalid('The confirmation has already been used.');
    if (row.expiresAt <= new Date()) throw invalid('The confirmation has expired. Review the impact again.');
    const options = row.options as ConfirmationOptions;
    if (expected.keys && canonicalJson([...new Set(expected.keys)].sort()) !== canonicalJson(options.keys ?? [])) throw invalid('The confirmed objects differ from the request.');
    if (expected.sourceId && (expected.sourceId !== options.sourceId || expected.sourceType !== options.sourceType)) throw invalid('The confirmed restore source differs from the request.');

    const current = await this.describe(scope, action, resourceName, options);
    if (this.hash(req, scope, action, resourceName, current, options) !== row.targetHash) {
      throw new AppError(412, ErrorCodes.STALE_CONFIGURATION, 'The resource changed since it was reviewed. Review the impact and confirm again.');
    }
    const consumed = await this.prisma.confirmation.updateMany({ where: { id: row.id, consumedAt: null }, data: { consumedAt: new Date() } });
    if (consumed.count !== 1) throw invalid('The confirmation has already been used.');
    return options;
  }
}
