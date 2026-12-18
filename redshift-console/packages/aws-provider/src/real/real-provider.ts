/**
 * AWS SDK v3 implementation of the provider interfaces. Every call:
 *  - runs with STS temporary credentials for the account role in AwsContext,
 *  - is scoped to the context region,
 *  - has connection/request timeouts and adaptive retries,
 *  - normalizes errors into AwsProviderError (raw AWS exceptions never escape).
 */
import * as cw from '@aws-sdk/client-cloudwatch';
import * as ec2 from '@aws-sdk/client-ec2';
import * as iam from '@aws-sdk/client-iam';
import * as kms from '@aws-sdk/client-kms';
import * as rds from '@aws-sdk/client-rds';
import * as rsd from '@aws-sdk/client-redshift-data';
import * as rss from '@aws-sdk/client-redshift-serverless';
import * as s3 from '@aws-sdk/client-s3';
import * as sm from '@aws-sdk/client-secrets-manager';
import * as sts from '@aws-sdk/client-sts';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { normalizeAwsError } from '../errors';
import type {
  AwsContext,
  AwsProvider,
  BucketEncryption,
  CloudWatchProvider,
  DataApiProvider,
  IamProvider,
  KmsKey,
  KmsProvider,
  Namespace,
  NetworkProvider,
  PolicyDocument,
  RdsDatabase,
  RdsProvider,
  RedshiftProvider,
  ResultField,
  S3Provider,
  SecretsProvider,
  SecurityGroup,
  SecurityGroupRule,
  Snapshot,
  StsProvider,
  Subnet,
  Tags,
  UsageLimit,
  Vpc,
  Workgroup,
} from '../types';
import { ClientFactory, RealProviderOptions } from './clients';

async function call<T>(service: string, operation: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw normalizeAwsError(err, service, operation);
  }
}

const iso = (d?: Date) => (d ? d.toISOString() : undefined);
const toTagList = (tags: Tags) => Object.entries(tags).map(([key, value]) => ({ key, value }));
const toEc2Tags = (tags: Tags) => Object.entries(tags).map(([Key, Value]) => ({ Key, Value }));
const nameTag = (tags?: Array<{ Key?: string; Value?: string }>) => tags?.find((t) => t.Key === 'Name')?.Value;

function mapNamespace(n: rss.Namespace | undefined): Namespace {
  return {
    name: n?.namespaceName ?? '',
    id: n?.namespaceId ?? '',
    arn: n?.namespaceArn ?? '',
    status: n?.status ?? 'UNKNOWN',
    databaseName: n?.dbName ?? '',
    adminUsername: n?.adminUsername,
    kmsKeyId: n?.kmsKeyId,
    iamRoles: (n?.iamRoles ?? []).map((r) => /iamRoleArn=([^,)]+)/.exec(r)?.[1] ?? r),
    defaultIamRoleArn: n?.defaultIamRoleArn,
    logExports: (n?.logExports ?? []) as string[],
    adminPasswordSecretArn: n?.adminPasswordSecretArn,
    createdAt: iso(n?.creationDate),
  };
}

function mapWorkgroup(w: rss.Workgroup | undefined): Workgroup {
  return {
    name: w?.workgroupName ?? '',
    id: w?.workgroupId ?? '',
    arn: w?.workgroupArn ?? '',
    namespaceName: w?.namespaceName ?? '',
    status: w?.status ?? 'UNKNOWN',
    baseCapacity: w?.baseCapacity ?? 0,
    maxCapacity: w?.maxCapacity,
    publiclyAccessible: w?.publiclyAccessible ?? false,
    enhancedVpcRouting: w?.enhancedVpcRouting ?? false,
    subnetIds: w?.subnetIds ?? [],
    securityGroupIds: w?.securityGroupIds ?? [],
    configParameters: Object.fromEntries((w?.configParameters ?? []).map((p) => [p.parameterKey ?? '', p.parameterValue ?? ''])),
    endpoint: w?.endpoint?.address
      ? {
          address: w.endpoint.address,
          port: w.endpoint.port ?? 5439,
          vpcEndpoints: (w.endpoint.vpcEndpoints ?? []).map((v) => ({
            vpcEndpointId: v.vpcEndpointId ?? '',
            vpcId: v.vpcId ?? '',
            networkInterfaces: (v.networkInterfaces ?? []).map((ni) => ({
              availabilityZone: ni.availabilityZone ?? '',
              privateIpAddress: ni.privateIpAddress ?? '',
              subnetId: ni.subnetId ?? '',
            })),
          })),
        }
      : undefined,
    port: w?.port,
    createdAt: iso(w?.creationDate),
  };
}

function mapUsageLimit(l: rss.UsageLimit | undefined): UsageLimit {
  return {
    id: l?.usageLimitId ?? '',
    arn: l?.usageLimitArn ?? '',
    resourceArn: l?.resourceArn ?? '',
    usageType: l?.usageType ?? '',
    amount: l?.amount ?? 0,
    period: l?.period ?? '',
    breachAction: l?.breachAction ?? '',
  };
}

function mapSnapshot(s: rss.Snapshot | undefined): Snapshot {
  return {
    name: s?.snapshotName ?? '',
    arn: s?.snapshotArn ?? '',
    namespaceName: s?.namespaceName ?? '',
    status: s?.status ?? 'UNKNOWN',
    totalBackupSizeInMegaBytes: s?.totalBackupSizeInMegaBytes,
    retentionPeriodDays: s?.snapshotRetentionPeriod,
    createdAt: iso(s?.snapshotCreateTime),
  };
}

function mapField(f: rsd.Field): ResultField {
  if (f.isNull) return { isNull: true };
  if (f.booleanValue !== undefined) return { booleanValue: f.booleanValue };
  if (f.longValue !== undefined) return { longValue: f.longValue };
  if (f.doubleValue !== undefined) return { doubleValue: f.doubleValue };
  if (f.stringValue !== undefined) return { stringValue: f.stringValue };
  if (f.blobValue !== undefined) return { blobValue: f.blobValue };
  return { isNull: true };
}

function mapRule(r: ec2.SecurityGroupRule): SecurityGroupRule {
  return {
    ruleId: r.SecurityGroupRuleId ?? '',
    direction: r.IsEgress ? 'EGRESS' : 'INGRESS',
    protocol: r.IpProtocol ?? '-1',
    fromPort: r.FromPort ?? -1,
    toPort: r.ToPort ?? -1,
    cidr: r.CidrIpv4,
    referencedGroupId: r.ReferencedGroupInfo?.GroupId,
    description: r.Description,
  };
}

export class RealAwsProvider implements AwsProvider {
  readonly mode = 'real' as const;
  readonly redshift: RedshiftProvider;
  readonly dataApi: DataApiProvider;
  readonly iam: IamProvider;
  readonly sts: StsProvider;
  readonly s3: S3Provider;
  readonly network: NetworkProvider;
  readonly kms: KmsProvider;
  readonly secrets: SecretsProvider;
  readonly cloudWatch: CloudWatchProvider;
  readonly rds: RdsProvider;
  private readonly clients: ClientFactory;

  constructor(options: RealProviderOptions = {}) {
    this.clients = new ClientFactory(options);
    this.redshift = this.buildRedshift();
    this.dataApi = this.buildDataApi();
    this.iam = this.buildIam();
    this.sts = {
      getCallerIdentity: (ctx) =>
        call('sts', 'GetCallerIdentity', async () => {
          const out = await this.clients.get(sts.STSClient, 'sts', ctx).send(new sts.GetCallerIdentityCommand({}));
          return { account: out.Account ?? '', arn: out.Arn ?? '', userId: out.UserId ?? '' };
        }),
    };
    this.s3 = this.buildS3();
    this.network = this.buildNetwork();
    this.kms = this.buildKms();
    this.secrets = this.buildSecrets();
    this.cloudWatch = {
      getMetricData: (ctx, input) =>
        call('cloudwatch', 'GetMetricData', async () => {
          const client = this.clients.get(cw.CloudWatchClient, 'cloudwatch', ctx);
          const results = new Map<string, { timestamps: string[]; values: number[]; status: string }>();
          let NextToken: string | undefined;
          do {
            const out = await client.send(
              new cw.GetMetricDataCommand({
                StartTime: input.startTime,
                EndTime: input.endTime,
                NextToken,
                ScanBy: 'TimestampAscending',
                MetricDataQueries: input.queries.map((q) => ({
                  Id: q.id,
                  MetricStat: {
                    Metric: { Namespace: q.namespace, MetricName: q.metricName, Dimensions: Object.entries(q.dimensions).map(([Name, Value]) => ({ Name, Value })) },
                    Period: q.periodSeconds,
                    Stat: q.stat,
                  },
                })),
              }),
            );
            for (const r of out.MetricDataResults ?? []) {
              const acc = results.get(r.Id ?? '') ?? { timestamps: [], values: [], status: r.StatusCode ?? 'Complete' };
              acc.timestamps.push(...(r.Timestamps ?? []).map((t) => t.toISOString()));
              acc.values.push(...(r.Values ?? []));
              acc.status = r.StatusCode ?? acc.status;
              results.set(r.Id ?? '', acc);
            }
            NextToken = out.NextToken;
          } while (NextToken);
          return input.queries.map((q) => {
            const r = results.get(q.id);
            return { id: q.id, timestamps: r?.timestamps ?? [], values: r?.values ?? [], status: (r?.status ?? 'Complete') as 'Complete' };
          });
        }),
    };
    this.rds = this.buildRds();
  }

  private rs(ctx: AwsContext) {
    return this.clients.get(rss.RedshiftServerlessClient, 'redshift-serverless', ctx);
  }

  private buildRedshift(): RedshiftProvider {
    const svc = 'redshift-serverless';
    return {
      listNamespaces: (ctx, input) =>
        call(svc, 'ListNamespaces', async () => {
          const out = await this.rs(ctx).send(new rss.ListNamespacesCommand({ nextToken: input?.nextToken, maxResults: input?.maxResults }));
          return { items: (out.namespaces ?? []).map(mapNamespace), nextToken: out.nextToken };
        }),
      getNamespace: (ctx, name) =>
        call(svc, 'GetNamespace', async () => mapNamespace((await this.rs(ctx).send(new rss.GetNamespaceCommand({ namespaceName: name }))).namespace)),
      createNamespace: (ctx, input) =>
        call(svc, 'CreateNamespace', async () => {
          const out = await this.rs(ctx).send(
            new rss.CreateNamespaceCommand({
              namespaceName: input.name,
              dbName: input.databaseName,
              adminUsername: input.adminUsername,
              manageAdminPassword: input.manageAdminPassword || undefined,
              adminPasswordSecretKmsKeyId: input.adminPasswordSecretKmsKeyId,
              kmsKeyId: input.kmsKeyId,
              iamRoles: input.iamRoles,
              defaultIamRoleArn: input.defaultIamRoleArn,
              logExports: input.logExports as rss.LogExport[],
              tags: toTagList(input.tags),
            }),
          );
          return mapNamespace(out.namespace);
        }),
      updateNamespace: (ctx, name, input) =>
        call(svc, 'UpdateNamespace', async () => {
          const out = await this.rs(ctx).send(
            new rss.UpdateNamespaceCommand({
              namespaceName: name,
              kmsKeyId: input.kmsKeyId,
              iamRoles: input.iamRoles,
              defaultIamRoleArn: input.defaultIamRoleArn,
              logExports: input.logExports as rss.LogExport[] | undefined,
            }),
          );
          return mapNamespace(out.namespace);
        }),
      deleteNamespace: (ctx, name, input) =>
        call(svc, 'DeleteNamespace', async () =>
          mapNamespace((await this.rs(ctx).send(new rss.DeleteNamespaceCommand({ namespaceName: name, finalSnapshotName: input?.finalSnapshotName }))).namespace),
        ),
      listWorkgroups: (ctx, input) =>
        call(svc, 'ListWorkgroups', async () => {
          const out = await this.rs(ctx).send(new rss.ListWorkgroupsCommand({ nextToken: input?.nextToken, maxResults: input?.maxResults }));
          return { items: (out.workgroups ?? []).map(mapWorkgroup), nextToken: out.nextToken };
        }),
      getWorkgroup: (ctx, name) =>
        call(svc, 'GetWorkgroup', async () => mapWorkgroup((await this.rs(ctx).send(new rss.GetWorkgroupCommand({ workgroupName: name }))).workgroup)),
      createWorkgroup: (ctx, input) =>
        call(svc, 'CreateWorkgroup', async () => {
          const out = await this.rs(ctx).send(
            new rss.CreateWorkgroupCommand({
              workgroupName: input.name,
              namespaceName: input.namespaceName,
              baseCapacity: input.baseCapacity,
              maxCapacity: input.maxCapacity,
              subnetIds: input.subnetIds,
              securityGroupIds: input.securityGroupIds,
              publiclyAccessible: input.publiclyAccessible,
              enhancedVpcRouting: input.enhancedVpcRouting,
              configParameters: Object.entries(input.configParameters).map(([parameterKey, parameterValue]) => ({ parameterKey, parameterValue })),
              tags: toTagList(input.tags),
            }),
          );
          return mapWorkgroup(out.workgroup);
        }),
      updateWorkgroup: (ctx, name, input) =>
        call(svc, 'UpdateWorkgroup', async () => {
          const out = await this.rs(ctx).send(
            new rss.UpdateWorkgroupCommand({
              workgroupName: name,
              baseCapacity: input.baseCapacity,
              maxCapacity: input.maxCapacity,
              publiclyAccessible: input.publiclyAccessible,
              enhancedVpcRouting: input.enhancedVpcRouting,
              subnetIds: input.subnetIds,
              securityGroupIds: input.securityGroupIds,
              configParameters: input.configParameters
                ? Object.entries(input.configParameters).map(([parameterKey, parameterValue]) => ({ parameterKey, parameterValue }))
                : undefined,
            }),
          );
          return mapWorkgroup(out.workgroup);
        }),
      deleteWorkgroup: (ctx, name) =>
        call(svc, 'DeleteWorkgroup', async () => mapWorkgroup((await this.rs(ctx).send(new rss.DeleteWorkgroupCommand({ workgroupName: name }))).workgroup)),
      listUsageLimits: (ctx, input) =>
        call(svc, 'ListUsageLimits', async () => {
          const out = await this.rs(ctx).send(new rss.ListUsageLimitsCommand({ resourceArn: input?.resourceArn, nextToken: input?.nextToken, maxResults: input?.maxResults }));
          return { items: (out.usageLimits ?? []).map(mapUsageLimit), nextToken: out.nextToken };
        }),
      getUsageLimit: (ctx, id) =>
        call(svc, 'GetUsageLimit', async () => mapUsageLimit((await this.rs(ctx).send(new rss.GetUsageLimitCommand({ usageLimitId: id }))).usageLimit)),
      createUsageLimit: (ctx, input) =>
        call(svc, 'CreateUsageLimit', async () =>
          mapUsageLimit(
            (
              await this.rs(ctx).send(
                new rss.CreateUsageLimitCommand({
                  resourceArn: input.resourceArn,
                  usageType: input.usageType as rss.UsageLimitUsageType,
                  amount: input.amount,
                  period: input.period as rss.UsageLimitPeriod,
                  breachAction: input.breachAction as rss.UsageLimitBreachAction,
                }),
              )
            ).usageLimit,
          ),
        ),
      updateUsageLimit: (ctx, id, input) =>
        call(svc, 'UpdateUsageLimit', async () =>
          mapUsageLimit(
            (
              await this.rs(ctx).send(
                new rss.UpdateUsageLimitCommand({ usageLimitId: id, amount: input.amount, breachAction: input.breachAction as rss.UsageLimitBreachAction | undefined }),
              )
            ).usageLimit,
          ),
        ),
      deleteUsageLimit: (ctx, id) =>
        call(svc, 'DeleteUsageLimit', async () => {
          await this.rs(ctx).send(new rss.DeleteUsageLimitCommand({ usageLimitId: id }));
        }),
      listSnapshots: (ctx, input) =>
        call(svc, 'ListSnapshots', async () => {
          const out = await this.rs(ctx).send(new rss.ListSnapshotsCommand({ namespaceName: input?.namespaceName, nextToken: input?.nextToken, maxResults: input?.maxResults }));
          return { items: (out.snapshots ?? []).map(mapSnapshot), nextToken: out.nextToken };
        }),
      getSnapshot: (ctx, name) =>
        call(svc, 'GetSnapshot', async () => mapSnapshot((await this.rs(ctx).send(new rss.GetSnapshotCommand({ snapshotName: name }))).snapshot)),
      createSnapshot: (ctx, input) =>
        call(svc, 'CreateSnapshot', async () =>
          mapSnapshot(
            (
              await this.rs(ctx).send(
                new rss.CreateSnapshotCommand({
                  snapshotName: input.name,
                  namespaceName: input.namespaceName,
                  retentionPeriod: input.retentionPeriodDays,
                  tags: Object.entries(input.tags).map(([key, value]) => ({ key, value })),
                }),
              )
            ).snapshot,
          ),
        ),
      deleteSnapshot: (ctx, name) =>
        call(svc, 'DeleteSnapshot', async () => {
          await this.rs(ctx).send(new rss.DeleteSnapshotCommand({ snapshotName: name }));
        }),
      listRecoveryPoints: (ctx, input) =>
        call(svc, 'ListRecoveryPoints', async () => {
          const out = await this.rs(ctx).send(new rss.ListRecoveryPointsCommand({ namespaceName: input?.namespaceName, nextToken: input?.nextToken, maxResults: input?.maxResults }));
          return {
            items: (out.recoveryPoints ?? []).map((r) => ({
              id: r.recoveryPointId ?? '',
              namespaceName: r.namespaceName ?? '',
              workgroupName: r.workgroupName,
              totalSizeInMegaBytes: r.totalSizeInMegaBytes,
              createdAt: iso(r.recoveryPointCreateTime),
            })),
            nextToken: out.nextToken,
          };
        }),
      restoreFromSnapshot: (ctx, input) =>
        call(svc, 'RestoreFromSnapshot', async () =>
          mapNamespace(
            (await this.rs(ctx).send(new rss.RestoreFromSnapshotCommand({ namespaceName: input.namespaceName, workgroupName: input.workgroupName, snapshotName: input.snapshotName })))
              .namespace,
          ),
        ),
      restoreFromRecoveryPoint: (ctx, input) =>
        call(svc, 'RestoreFromRecoveryPoint', async () =>
          mapNamespace(
            (
              await this.rs(ctx).send(
                new rss.RestoreFromRecoveryPointCommand({ namespaceName: input.namespaceName, workgroupName: input.workgroupName, recoveryPointId: input.recoveryPointId }),
              )
            ).namespace,
          ),
        ),
      listTags: (ctx, arn) =>
        call(svc, 'ListTagsForResource', async () => {
          const out = await this.rs(ctx).send(new rss.ListTagsForResourceCommand({ resourceArn: arn }));
          return Object.fromEntries((out.tags ?? []).map((t) => [t.key ?? '', t.value ?? '']));
        }),
      tagResource: (ctx, arn, tags) =>
        call(svc, 'TagResource', async () => {
          await this.rs(ctx).send(new rss.TagResourceCommand({ resourceArn: arn, tags: toTagList(tags) }));
        }),
    };
  }

  private buildDataApi(): DataApiProvider {
    const svc = 'redshift-data';
    const client = (ctx: AwsContext) => this.clients.get(rsd.RedshiftDataClient, svc, ctx);
    return {
      executeStatement: (ctx, input) =>
        call(svc, 'ExecuteStatement', async () => {
          const out = await client(ctx).send(
            new rsd.ExecuteStatementCommand({
              WorkgroupName: input.workgroupName,
              Database: input.database,
              Sql: input.sql,
              SecretArn: input.secretArn,
              StatementName: input.statementName,
              ClientToken: input.clientToken,
              WithEvent: false,
            }),
          );
          return { statementId: out.Id ?? '' };
        }),
      describeStatement: (ctx, id) =>
        call(svc, 'DescribeStatement', async () => {
          const out = await client(ctx).send(new rsd.DescribeStatementCommand({ Id: id }));
          return {
            id: out.Id ?? id,
            status: (out.Status ?? 'SUBMITTED') as 'SUBMITTED',
            durationNs: out.Duration !== undefined && out.Duration >= 0 ? out.Duration : undefined,
            resultRows: out.ResultRows !== undefined && out.ResultRows >= 0 ? out.ResultRows : undefined,
            hasResultSet: out.HasResultSet,
            error: out.Error,
            createdAt: iso(out.CreatedAt),
            updatedAt: iso(out.UpdatedAt),
          };
        }),
      cancelStatement: (ctx, id) =>
        call(svc, 'CancelStatement', async () => (await client(ctx).send(new rsd.CancelStatementCommand({ Id: id }))).Status ?? false),
      getStatementResult: (ctx, id, nextToken) =>
        call(svc, 'GetStatementResult', async () => {
          const out = await client(ctx).send(new rsd.GetStatementResultCommand({ Id: id, NextToken: nextToken }));
          return {
            columns: (out.ColumnMetadata ?? []).map((c) => ({ name: c.label ?? c.name ?? '', typeName: c.typeName ?? 'unknown', nullable: c.nullable !== 0, precision: c.precision, scale: c.scale })),
            records: (out.Records ?? []).map((r) => r.map(mapField)),
            totalNumRows: out.TotalNumRows ?? 0,
            nextToken: out.NextToken,
          };
        }),
      listDatabases: (ctx, input) =>
        call(svc, 'ListDatabases', async () => {
          const out = await client(ctx).send(new rsd.ListDatabasesCommand({ WorkgroupName: input.workgroupName, Database: input.database, NextToken: input.nextToken, MaxResults: input.maxResults }));
          return { items: out.Databases ?? [], nextToken: out.NextToken };
        }),
      listSchemas: (ctx, input) =>
        call(svc, 'ListSchemas', async () => {
          const out = await client(ctx).send(new rsd.ListSchemasCommand({ WorkgroupName: input.workgroupName, Database: input.database, NextToken: input.nextToken, MaxResults: input.maxResults }));
          return { items: out.Schemas ?? [], nextToken: out.NextToken };
        }),
      listTables: (ctx, input) =>
        call(svc, 'ListTables', async () => {
          const out = await client(ctx).send(
            new rsd.ListTablesCommand({ WorkgroupName: input.workgroupName, Database: input.database, SchemaPattern: input.schema, NextToken: input.nextToken, MaxResults: input.maxResults }),
          );
          return { items: (out.Tables ?? []).map((t) => ({ name: t.name ?? '', schema: t.schema ?? input.schema, type: t.type ?? 'TABLE' })), nextToken: out.NextToken };
        }),
      describeTable: (ctx, input) =>
        call(svc, 'DescribeTable', async () => {
          const out = await client(ctx).send(
            new rsd.DescribeTableCommand({ WorkgroupName: input.workgroupName, Database: input.database, Schema: input.schema, Table: input.table, NextToken: input.nextToken, MaxResults: input.maxResults }),
          );
          return { items: (out.ColumnList ?? []).map((c) => ({ name: c.name ?? '', typeName: c.typeName ?? 'unknown', nullable: c.nullable !== 0 })), nextToken: out.NextToken };
        }),
    };
  }

  private buildIam(): IamProvider {
    const svc = 'iam';
    // IAM is a global service; the client region only selects the endpoint partition.
    const client = (ctx: AwsContext) => this.clients.get(iam.IAMClient, svc, ctx);
    const decode = (doc?: string): PolicyDocument | undefined => (doc ? (JSON.parse(decodeURIComponent(doc)) as PolicyDocument) : undefined);
    const mapRole = (r: iam.Role | undefined) => ({
      id: r?.RoleId ?? '',
      name: r?.RoleName ?? '',
      arn: r?.Arn ?? '',
      path: r?.Path ?? '/',
      description: r?.Description,
      trustPolicy: decode(r?.AssumeRolePolicyDocument),
      tags: Object.fromEntries((r?.Tags ?? []).map((t) => [t.Key ?? '', t.Value ?? ''])),
      createdAt: iso(r?.CreateDate),
    });
    return {
      listRoles: (ctx, input) =>
        call(svc, 'ListRoles', async () => {
          const out = await client(ctx).send(new iam.ListRolesCommand({ Marker: input?.nextToken, MaxItems: input?.maxResults }));
          return { items: (out.Roles ?? []).map(mapRole), nextToken: out.IsTruncated ? out.Marker : undefined };
        }),
      getRole: (ctx, name) =>
        call(svc, 'GetRole', async () => {
          const out = await client(ctx).send(new iam.GetRoleCommand({ RoleName: name }));
          const attached = await client(ctx).send(new iam.ListAttachedRolePoliciesCommand({ RoleName: name }));
          return { ...mapRole(out.Role), attachedPolicyArns: (attached.AttachedPolicies ?? []).map((p) => p.PolicyArn ?? '') };
        }),
      createRole: (ctx, input) =>
        call(svc, 'CreateRole', async () => {
          const out = await client(ctx).send(
            new iam.CreateRoleCommand({
              RoleName: input.name,
              Description: input.description,
              AssumeRolePolicyDocument: JSON.stringify(input.trustPolicy),
              Tags: Object.entries(input.tags).map(([Key, Value]) => ({ Key, Value })),
            }),
          );
          return mapRole(out.Role);
        }),
      attachRolePolicy: (ctx, roleName, policyArn) =>
        call(svc, 'AttachRolePolicy', async () => {
          await client(ctx).send(new iam.AttachRolePolicyCommand({ RoleName: roleName, PolicyArn: policyArn }));
        }),
      listAttachedRolePolicies: (ctx, roleName) =>
        call(svc, 'ListAttachedRolePolicies', async () =>
          ((await client(ctx).send(new iam.ListAttachedRolePoliciesCommand({ RoleName: roleName }))).AttachedPolicies ?? []).map((p) => p.PolicyArn ?? ''),
        ),
      listPolicies: (ctx, input) =>
        call(svc, 'ListPolicies', async () => {
          const out = await client(ctx).send(new iam.ListPoliciesCommand({ Scope: 'Local', Marker: input?.nextToken, MaxItems: input?.maxResults }));
          return {
            items: (out.Policies ?? []).map((p) => ({
              arn: p.Arn ?? '',
              name: p.PolicyName ?? '',
              description: p.Description,
              tags: Object.fromEntries((p.Tags ?? []).map((t) => [t.Key ?? '', t.Value ?? ''])),
              createdAt: iso(p.CreateDate),
            })),
            nextToken: out.IsTruncated ? out.Marker : undefined,
          };
        }),
      getPolicy: (ctx, arn) =>
        call(svc, 'GetPolicy', async () => {
          const p = (await client(ctx).send(new iam.GetPolicyCommand({ PolicyArn: arn }))).Policy;
          return { arn: p?.Arn ?? arn, name: p?.PolicyName ?? '', description: p?.Description, tags: Object.fromEntries((p?.Tags ?? []).map((t) => [t.Key ?? '', t.Value ?? ''])), createdAt: iso(p?.CreateDate) };
        }),
      createPolicy: (ctx, input) =>
        call(svc, 'CreatePolicy', async () => {
          const p = (
            await client(ctx).send(
              new iam.CreatePolicyCommand({
                PolicyName: input.name,
                Description: input.description,
                PolicyDocument: JSON.stringify(input.document),
                Tags: Object.entries(input.tags).map(([Key, Value]) => ({ Key, Value })),
              }),
            )
          ).Policy;
          return { arn: p?.Arn ?? '', name: p?.PolicyName ?? input.name, description: p?.Description, tags: input.tags, createdAt: iso(p?.CreateDate) };
        }),
      simulatePrincipalPolicy: (ctx, input) =>
        call(svc, 'SimulatePrincipalPolicy', async () => {
          const out = await client(ctx).send(
            new iam.SimulatePrincipalPolicyCommand({ PolicySourceArn: input.policySourceArn, ActionNames: input.actionNames, ResourceArns: input.resourceArns }),
          );
          return (out.EvaluationResults ?? []).map((r) => ({
            action: r.EvalActionName ?? '',
            resource: r.EvalResourceName ?? '*',
            decision: (r.EvalDecision ?? 'implicitDeny') as 'allowed' | 'explicitDeny' | 'implicitDeny',
          }));
        }),
    };
  }

  private buildS3(): S3Provider {
    const svc = 's3';
    const client = (ctx: AwsContext, region?: string) => this.clients.get(s3.S3Client, svc, ctx, region);
    const regionOf = async (ctx: AwsContext, bucket: string) => {
      const out = await client(ctx).send(new s3.GetBucketLocationCommand({ Bucket: bucket }));
      return out.LocationConstraint ?? 'us-east-1';
    };
    return {
      listBuckets: (ctx) =>
        call(svc, 'ListBuckets', async () => {
          const items: Array<{ name: string; region?: string; createdAt?: string }> = [];
          let ContinuationToken: string | undefined;
          do {
            const out = await client(ctx).send(new s3.ListBucketsCommand({ BucketRegion: ctx.region, ContinuationToken, MaxBuckets: 1000 }));
            for (const b of out.Buckets ?? []) items.push({ name: b.Name ?? '', region: b.BucketRegion ?? ctx.region, createdAt: iso(b.CreationDate) });
            ContinuationToken = out.ContinuationToken;
          } while (ContinuationToken);
          return items;
        }),
      getBucketRegion: (ctx, bucket) => call(svc, 'GetBucketLocation', () => regionOf(ctx, bucket)),
      createBucket: (ctx, input) =>
        call(svc, 'CreateBucket', async () => {
          await client(ctx).send(
            new s3.CreateBucketCommand({
              Bucket: input.name,
              CreateBucketConfiguration: ctx.region === 'us-east-1' ? undefined : { LocationConstraint: ctx.region as s3.BucketLocationConstraint },
              ObjectOwnership: 'BucketOwnerEnforced',
            }),
          );
          if (Object.keys(input.tags).length) {
            await client(ctx).send(new s3.PutBucketTaggingCommand({ Bucket: input.name, Tagging: { TagSet: Object.entries(input.tags).map(([Key, Value]) => ({ Key, Value })) } }));
          }
          return { name: input.name, region: ctx.region };
        }),
      getBucketEncryption: (ctx, bucket) =>
        call(svc, 'GetBucketEncryption', async () => {
          try {
            const out = await client(ctx).send(new s3.GetBucketEncryptionCommand({ Bucket: bucket }));
            const rule = out.ServerSideEncryptionConfiguration?.Rules?.[0]?.ApplyServerSideEncryptionByDefault;
            const type = rule?.SSEAlgorithm === 'aws:kms' || rule?.SSEAlgorithm === 'aws:kms:dsse' ? 'aws:kms' : rule?.SSEAlgorithm === 'AES256' ? 'AES256' : 'NONE';
            return { type, kmsKeyId: rule?.KMSMasterKeyID } as BucketEncryption;
          } catch (err) {
            if ((err as { name?: string }).name === 'ServerSideEncryptionConfigurationNotFoundError') return { type: 'NONE' } as BucketEncryption;
            throw err;
          }
        }),
      putBucketEncryption: (ctx, bucket, enc) =>
        call(svc, 'PutBucketEncryption', async () => {
          await client(ctx).send(
            new s3.PutBucketEncryptionCommand({
              Bucket: bucket,
              ServerSideEncryptionConfiguration: {
                Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: enc.type === 'aws:kms' ? 'aws:kms' : 'AES256', KMSMasterKeyID: enc.kmsKeyId }, BucketKeyEnabled: enc.type === 'aws:kms' }],
              },
            }),
          );
        }),
      getPublicAccessBlock: (ctx, bucket) =>
        call(svc, 'GetPublicAccessBlock', async () => {
          try {
            const c = (await client(ctx).send(new s3.GetPublicAccessBlockCommand({ Bucket: bucket }))).PublicAccessBlockConfiguration;
            return !!(c?.BlockPublicAcls && c.BlockPublicPolicy && c.IgnorePublicAcls && c.RestrictPublicBuckets);
          } catch (err) {
            if ((err as { name?: string }).name === 'NoSuchPublicAccessBlockConfiguration') return false;
            throw err;
          }
        }),
      putPublicAccessBlock: (ctx, bucket, blockAll) =>
        call(svc, 'PutPublicAccessBlock', async () => {
          await client(ctx).send(
            new s3.PutPublicAccessBlockCommand({
              Bucket: bucket,
              PublicAccessBlockConfiguration: { BlockPublicAcls: blockAll, BlockPublicPolicy: blockAll, IgnorePublicAcls: blockAll, RestrictPublicBuckets: blockAll },
            }),
          );
        }),
      getTlsEnforced: (ctx, bucket) =>
        call(svc, 'GetBucketPolicy', async () => {
          try {
            const policy = JSON.parse((await client(ctx).send(new s3.GetBucketPolicyCommand({ Bucket: bucket }))).Policy ?? '{}') as PolicyDocument;
            return (policy.Statement ?? []).some((s) => s.Effect === 'Deny' && JSON.stringify(s.Condition ?? {}).includes('aws:SecureTransport'));
          } catch (err) {
            if ((err as { name?: string }).name === 'NoSuchBucketPolicy') return false;
            throw err;
          }
        }),
      enforceTls: (ctx, bucket) =>
        call(svc, 'PutBucketPolicy', async () => {
          let policy: PolicyDocument = { Version: '2012-10-17', Statement: [] };
          try {
            policy = JSON.parse((await client(ctx).send(new s3.GetBucketPolicyCommand({ Bucket: bucket }))).Policy ?? '{}') as PolicyDocument;
          } catch (err) {
            if ((err as { name?: string }).name !== 'NoSuchBucketPolicy') throw err;
          }
          policy.Statement = (policy.Statement ?? []).filter((s) => s.Sid !== 'RedshiftConsoleDenyInsecureTransport');
          policy.Statement.push({
            Sid: 'RedshiftConsoleDenyInsecureTransport',
            Effect: 'Deny',
            Principal: '*',
            Action: 's3:*',
            Resource: [`arn:aws:s3:::${bucket}`, `arn:aws:s3:::${bucket}/*`],
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          });
          await client(ctx).send(new s3.PutBucketPolicyCommand({ Bucket: bucket, Policy: JSON.stringify(policy) }));
        }),
      listObjects: (ctx, input) =>
        call(svc, 'ListObjectsV2', async () => {
          const out = await client(ctx).send(
            new s3.ListObjectsV2Command({ Bucket: input.bucket, Prefix: input.prefix, Delimiter: input.delimiter, ContinuationToken: input.continuationToken, MaxKeys: input.maxKeys }),
          );
          return {
            objects: (out.Contents ?? []).map((o) => ({ key: o.Key ?? '', size: o.Size ?? 0, lastModified: iso(o.LastModified), storageClass: o.StorageClass, eTag: o.ETag })),
            prefixes: (out.CommonPrefixes ?? []).map((p) => p.Prefix ?? ''),
            nextToken: out.NextContinuationToken,
          };
        }),
      headObject: (ctx, bucket, key) =>
        call(svc, 'HeadObject', async () => {
          const out = await client(ctx).send(new s3.HeadObjectCommand({ Bucket: bucket, Key: key }));
          return { size: out.ContentLength ?? 0, contentType: out.ContentType, lastModified: iso(out.LastModified), eTag: out.ETag, serverSideEncryption: out.ServerSideEncryption, kmsKeyId: out.SSEKMSKeyId };
        }),
      createPresignedPost: (ctx, input) =>
        call(svc, 'CreatePresignedPost', async () => {
          const sse = input.encryption.type === 'aws:kms' ? 'aws:kms' : 'AES256';
          const fields: Record<string, string> = { 'Content-Type': input.contentType, 'x-amz-server-side-encryption': sse };
          if (input.encryption.type === 'aws:kms' && input.encryption.kmsKeyId) fields['x-amz-server-side-encryption-aws-kms-key-id'] = input.encryption.kmsKeyId;
          const out = await createPresignedPost(client(ctx), {
            Bucket: input.bucket,
            Key: input.key,
            Expires: input.expiresSeconds,
            Fields: fields,
            Conditions: [
              ['content-length-range', 1, input.maxBytes],
              ['eq', '$Content-Type', input.contentType],
              ['eq', '$x-amz-server-side-encryption', sse],
            ],
          });
          return { url: out.url, fields: out.fields };
        }),
      putObject: (ctx, input) =>
        call(svc, 'PutObject', async () => {
          await client(ctx).send(new s3.PutObjectCommand({ Bucket: input.bucket, Key: input.key, Body: input.body, ContentType: input.contentType }));
        }),
      deleteObjects: (ctx, bucket, keys) =>
        call(svc, 'DeleteObjects', async () => {
          const out = await client(ctx).send(new s3.DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: false } }));
          return {
            deleted: (out.Deleted ?? []).map((d) => d.Key ?? ''),
            errors: (out.Errors ?? []).map((e) => ({ key: e.Key ?? '', code: e.Code ?? 'Error', message: e.Code === 'AccessDenied' ? 'Access denied' : 'Delete failed' })),
          };
        }),
    };
  }

  private buildNetwork(): NetworkProvider {
    const svc = 'ec2';
    const client = (ctx: AwsContext) => this.clients.get(ec2.EC2Client, svc, ctx);
    const rulesFor = async (ctx: AwsContext, groupIds: string[]) => {
      const rules: ec2.SecurityGroupRule[] = [];
      if (!groupIds.length) return rules;
      let NextToken: string | undefined;
      do {
        const out = await client(ctx).send(new ec2.DescribeSecurityGroupRulesCommand({ Filters: [{ Name: 'group-id', Values: groupIds }], NextToken }));
        rules.push(...(out.SecurityGroupRules ?? []));
        NextToken = out.NextToken;
      } while (NextToken);
      return rules;
    };
    return {
      describeVpcs: (ctx, input) =>
        call(svc, 'DescribeVpcs', async () => {
          const out = await client(ctx).send(new ec2.DescribeVpcsCommand({ VpcIds: input?.vpcIds }));
          return (out.Vpcs ?? []).map((v): Vpc => ({ vpcId: v.VpcId ?? '', name: nameTag(v.Tags), cidrBlock: v.CidrBlock ?? '', state: v.State ?? 'unknown', isDefault: v.IsDefault ?? false }));
        }),
      createVpc: (ctx, input) =>
        call(svc, 'CreateVpc', async () => {
          const out = await client(ctx).send(
            new ec2.CreateVpcCommand({ CidrBlock: input.cidrBlock, TagSpecifications: [{ ResourceType: 'vpc', Tags: toEc2Tags({ ...input.tags, Name: input.name }) }] }),
          );
          const vpcId = out.Vpc?.VpcId ?? '';
          await client(ctx).send(new ec2.ModifyVpcAttributeCommand({ VpcId: vpcId, EnableDnsSupport: { Value: input.enableDnsSupport } }));
          await client(ctx).send(new ec2.ModifyVpcAttributeCommand({ VpcId: vpcId, EnableDnsHostnames: { Value: input.enableDnsHostnames } }));
          return { vpcId, name: input.name, cidrBlock: input.cidrBlock, state: out.Vpc?.State ?? 'pending', isDefault: false, dnsHostnamesEnabled: input.enableDnsHostnames, dnsSupportEnabled: input.enableDnsSupport };
        }),
      describeSubnets: (ctx, input) =>
        call(svc, 'DescribeSubnets', async () => {
          const out = await client(ctx).send(
            new ec2.DescribeSubnetsCommand({ SubnetIds: input?.subnetIds, Filters: input?.vpcId ? [{ Name: 'vpc-id', Values: [input.vpcId] }] : undefined }),
          );
          const subnets = out.Subnets ?? [];
          // A subnet is public when its route table has a route to an internet gateway.
          const vpcIds = [...new Set(subnets.map((s) => s.VpcId ?? ''))].filter(Boolean);
          const routeTables = vpcIds.length
            ? ((await client(ctx).send(new ec2.DescribeRouteTablesCommand({ Filters: [{ Name: 'vpc-id', Values: vpcIds }] }))).RouteTables ?? [])
            : [];
          const isPublicTable = (t: ec2.RouteTable) => (t.Routes ?? []).some((r) => r.GatewayId?.startsWith('igw-'));
          return subnets.map((s): Subnet => {
            const explicit = routeTables.find((t) => (t.Associations ?? []).some((a) => a.SubnetId === s.SubnetId));
            const main = routeTables.find((t) => t.VpcId === s.VpcId && (t.Associations ?? []).some((a) => a.Main));
            const table = explicit ?? main;
            return {
              subnetId: s.SubnetId ?? '',
              vpcId: s.VpcId ?? '',
              name: nameTag(s.Tags),
              availabilityZone: s.AvailabilityZone ?? '',
              cidrBlock: s.CidrBlock ?? '',
              availableIpAddressCount: s.AvailableIpAddressCount ?? 0,
              isPublic: table ? isPublicTable(table) : false,
            };
          });
        }),
      createSubnet: (ctx, input) =>
        call(svc, 'CreateSubnet', async () => {
          const out = await client(ctx).send(
            new ec2.CreateSubnetCommand({
              VpcId: input.vpcId,
              CidrBlock: input.cidrBlock,
              AvailabilityZone: input.availabilityZone,
              TagSpecifications: [{ ResourceType: 'subnet', Tags: toEc2Tags({ ...input.tags, Name: input.name }) }],
            }),
          );
          const s = out.Subnet;
          return { subnetId: s?.SubnetId ?? '', vpcId: input.vpcId, name: input.name, availabilityZone: s?.AvailabilityZone ?? input.availabilityZone, cidrBlock: input.cidrBlock, availableIpAddressCount: s?.AvailableIpAddressCount ?? 0, isPublic: false };
        }),
      describeSecurityGroups: (ctx, input) =>
        call(svc, 'DescribeSecurityGroups', async () => {
          const out = await client(ctx).send(
            new ec2.DescribeSecurityGroupsCommand({ GroupIds: input?.groupIds, Filters: input?.vpcId ? [{ Name: 'vpc-id', Values: [input.vpcId] }] : undefined }),
          );
          const groups = out.SecurityGroups ?? [];
          const rules = await rulesFor(ctx, groups.map((g) => g.GroupId ?? ''));
          return groups.map(
            (g): SecurityGroup => ({
              groupId: g.GroupId ?? '',
              vpcId: g.VpcId ?? '',
              groupName: g.GroupName ?? '',
              description: g.Description ?? '',
              rules: rules.filter((r) => r.GroupId === g.GroupId).map(mapRule),
            }),
          );
        }),
      createSecurityGroup: (ctx, input) =>
        call(svc, 'CreateSecurityGroup', async () => {
          const out = await client(ctx).send(
            new ec2.CreateSecurityGroupCommand({
              VpcId: input.vpcId,
              GroupName: input.groupName,
              Description: input.description,
              TagSpecifications: [{ ResourceType: 'security-group', Tags: toEc2Tags(input.tags) }],
            }),
          );
          const groupId = out.GroupId ?? '';
          return { groupId, vpcId: input.vpcId, groupName: input.groupName, description: input.description, rules: (await rulesFor(ctx, [groupId])).map(mapRule) };
        }),
      addSecurityGroupRule: (ctx, groupId, rule) =>
        call(svc, rule.direction === 'INGRESS' ? 'AuthorizeSecurityGroupIngress' : 'AuthorizeSecurityGroupEgress', async () => {
          const perm: ec2.IpPermission = {
            IpProtocol: rule.protocol,
            FromPort: rule.fromPort,
            ToPort: rule.toPort,
            IpRanges: rule.cidr ? [{ CidrIp: rule.cidr, Description: rule.description }] : undefined,
            UserIdGroupPairs: rule.referencedGroupId ? [{ GroupId: rule.referencedGroupId, Description: rule.description }] : undefined,
          };
          const out =
            rule.direction === 'INGRESS'
              ? await client(ctx).send(new ec2.AuthorizeSecurityGroupIngressCommand({ GroupId: groupId, IpPermissions: [perm] }))
              : await client(ctx).send(new ec2.AuthorizeSecurityGroupEgressCommand({ GroupId: groupId, IpPermissions: [perm] }));
          const created = out.SecurityGroupRules?.[0];
          return created ? mapRule(created) : { ruleId: '', ...rule };
        }),
      removeSecurityGroupRule: (ctx, groupId, ruleId, direction) =>
        call(svc, direction === 'INGRESS' ? 'RevokeSecurityGroupIngress' : 'RevokeSecurityGroupEgress', async () => {
          if (direction === 'INGRESS') await client(ctx).send(new ec2.RevokeSecurityGroupIngressCommand({ GroupId: groupId, SecurityGroupRuleIds: [ruleId] }));
          else await client(ctx).send(new ec2.RevokeSecurityGroupEgressCommand({ GroupId: groupId, SecurityGroupRuleIds: [ruleId] }));
        }),
      describeAvailabilityZones: (ctx) =>
        call(svc, 'DescribeAvailabilityZones', async () =>
          ((await client(ctx).send(new ec2.DescribeAvailabilityZonesCommand({ Filters: [{ Name: 'state', Values: ['available'] }] }))).AvailabilityZones ?? []).map(
            (z) => z.ZoneName ?? '',
          ),
        ),
    };
  }

  private buildKms(): KmsProvider {
    const svc = 'kms';
    const client = (ctx: AwsContext) => this.clients.get(kms.KMSClient, svc, ctx);
    const describe = async (ctx: AwsContext, keyId: string, aliases: kms.AliasListEntry[]): Promise<KmsKey> => {
      const m = (await client(ctx).send(new kms.DescribeKeyCommand({ KeyId: keyId }))).KeyMetadata;
      return {
        keyId: m?.KeyId ?? keyId,
        arn: m?.Arn ?? '',
        alias: aliases.find((a) => a.TargetKeyId === m?.KeyId)?.AliasName,
        description: m?.Description,
        keyState: m?.KeyState ?? 'Unknown',
        manager: m?.KeyManager === 'AWS' ? 'AWS' : 'CUSTOMER',
        keySpec: m?.KeySpec,
        keyUsage: m?.KeyUsage,
      };
    };
    return {
      listKeys: (ctx) =>
        call(svc, 'ListKeys', async () => {
          const aliases = (await client(ctx).send(new kms.ListAliasesCommand({ Limit: 100 }))).Aliases ?? [];
          const keys: kms.KeyListEntry[] = [];
          let Marker: string | undefined;
          do {
            const out = await client(ctx).send(new kms.ListKeysCommand({ Marker, Limit: 100 }));
            keys.push(...(out.Keys ?? []));
            Marker = out.Truncated ? out.NextMarker : undefined;
          } while (Marker && keys.length < 500);
          const out: KmsKey[] = [];
          for (const k of keys) {
            try {
              out.push(await describe(ctx, k.KeyId ?? '', aliases));
            } catch {
              // Keys the role cannot describe are not usable for Redshift; skip them.
            }
          }
          return out;
        }),
      describeKey: (ctx, keyId) =>
        call(svc, 'DescribeKey', async () => describe(ctx, keyId, (await client(ctx).send(new kms.ListAliasesCommand({ Limit: 100 }))).Aliases ?? [])),
    };
  }

  private buildSecrets(): SecretsProvider {
    const svc = 'secretsmanager';
    const client = (ctx: AwsContext) => this.clients.get(sm.SecretsManagerClient, svc, ctx);
    const map = (s: { ARN?: string; Name?: string; Description?: string; KmsKeyId?: string; LastRotatedDate?: Date; CreatedDate?: Date; Tags?: sm.Tag[] }) => ({
      arn: s.ARN ?? '',
      name: s.Name ?? '',
      description: s.Description,
      kmsKeyId: s.KmsKeyId,
      lastRotatedAt: iso(s.LastRotatedDate),
      createdAt: iso(s.CreatedDate),
      tags: Object.fromEntries((s.Tags ?? []).map((t) => [t.Key ?? '', t.Value ?? ''])),
    });
    return {
      listSecrets: (ctx, input) =>
        call(svc, 'ListSecrets', async () => {
          const out = await client(ctx).send(new sm.ListSecretsCommand({ NextToken: input?.nextToken, MaxResults: input?.maxResults }));
          return { items: (out.SecretList ?? []).map(map), nextToken: out.NextToken };
        }),
      describeSecret: (ctx, id) => call(svc, 'DescribeSecret', async () => map(await client(ctx).send(new sm.DescribeSecretCommand({ SecretId: id })))),
      createDatabaseSecret: (ctx, input) =>
        call(svc, 'CreateSecret', async () => {
          // The password is generated by Secrets Manager and only transits process memory.
          const password = (
            await client(ctx).send(new sm.GetRandomPasswordCommand({ PasswordLength: 32, ExcludeCharacters: `"'\\/@ `, RequireEachIncludedType: true }))
          ).RandomPassword;
          const out = await client(ctx).send(
            new sm.CreateSecretCommand({
              Name: input.name,
              Description: input.description,
              KmsKeyId: input.kmsKeyId,
              SecretString: JSON.stringify({ username: input.username, password }),
              Tags: Object.entries(input.tags).map(([Key, Value]) => ({ Key, Value })),
            }),
          );
          return { arn: out.ARN ?? '', name: out.Name ?? input.name, description: input.description, kmsKeyId: input.kmsKeyId, tags: input.tags };
        }),
    };
  }

  private buildRds(): RdsProvider {
    const svc = 'rds';
    const client = (ctx: AwsContext) => this.clients.get(rds.RDSClient, svc, ctx);
    return {
      listDatabases: (ctx) =>
        call(svc, 'DescribeDBInstances', async () => {
          const items: RdsDatabase[] = [];
          let Marker: string | undefined;
          do {
            const out: rds.DescribeDBInstancesCommandOutput = await client(ctx).send(new rds.DescribeDBInstancesCommand({ Marker, MaxRecords: 100 }));
            for (const d of out.DBInstances ?? []) {
              if (d.DBClusterIdentifier) continue; // represented by the cluster
              items.push({
                id: d.DBInstanceIdentifier ?? '',
                arn: d.DBInstanceArn ?? '',
                kind: 'INSTANCE',
                engine: d.Engine ?? '',
                engineVersion: d.EngineVersion ?? '',
                status: d.DBInstanceStatus ?? 'unknown',
                endpoint: d.Endpoint?.Address,
                port: d.Endpoint?.Port,
                vpcId: d.DBSubnetGroup?.VpcId,
                subnetIds: (d.DBSubnetGroup?.Subnets ?? []).map((s) => s.SubnetIdentifier ?? ''),
                securityGroupIds: (d.VpcSecurityGroups ?? []).map((g) => g.VpcSecurityGroupId ?? ''),
                databaseName: d.DBName,
                publiclyAccessible: d.PubliclyAccessible,
              });
            }
            Marker = out.Marker;
          } while (Marker);
          Marker = undefined;
          do {
            const out: rds.DescribeDBClustersCommandOutput = await client(ctx).send(new rds.DescribeDBClustersCommand({ Marker, MaxRecords: 100 }));
            for (const c of out.DBClusters ?? []) {
              items.push({
                id: c.DBClusterIdentifier ?? '',
                arn: c.DBClusterArn ?? '',
                kind: 'CLUSTER',
                engine: c.Engine ?? '',
                engineVersion: c.EngineVersion ?? '',
                status: c.Status ?? 'unknown',
                endpoint: c.Endpoint,
                port: c.Port,
                vpcId: undefined,
                subnetIds: [],
                securityGroupIds: (c.VpcSecurityGroups ?? []).map((g) => g.VpcSecurityGroupId ?? ''),
                databaseName: c.DatabaseName,
                publiclyAccessible: c.PubliclyAccessible,
              });
            }
            Marker = out.Marker;
          } while (Marker);
          return items;
        }),
    };
  }
}
