/**
 * Independent, read-only view of AWS used to verify what the console reports (resource
 * readiness, exported objects, absence after cleanup). The live implementation calls AWS directly
 * with the runner's short-lived, read-only CI credentials, not through the console API.
 */
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { GetObjectCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { GetNamespaceCommand, GetSnapshotCommand, GetWorkgroupCommand, ListTagsForResourceCommand, RedshiftServerlessClient } from '@aws-sdk/client-redshift-serverless';
import type { AwsContext, MockAwsProvider } from '@redshift-console/aws-provider';
import { isNotFound } from '@redshift-console/aws-provider';

export interface ResourceObservation {
  exists: boolean;
  status?: string;
  tags?: Record<string, string>;
  /** Snapshots and workgroups: the namespace they belong to. */
  namespaceName?: string;
  publiclyAccessible?: boolean;
}

export interface AwsInspector {
  callerIdentity(): Promise<{ account: string; arn: string }>;
  workgroup(name: string): Promise<ResourceObservation>;
  namespace(name: string): Promise<ResourceObservation>;
  snapshot(name: string): Promise<ResourceObservation>;
  listObjectKeys(bucket: string, prefix: string): Promise<string[]>;
  getObjectText(bucket: string, key: string): Promise<string>;
}

const absent: ResourceObservation = { exists: false };
const notFoundName = (err: unknown) => (err as { name?: string })?.name === 'ResourceNotFoundException';

export class RealAwsInspector implements AwsInspector {
  private readonly sts: STSClient;
  private readonly s3: S3Client;
  private readonly rs: RedshiftServerlessClient;

  constructor(region: string) {
    // Credentials come from the default provider chain (CI web-identity federation).
    this.sts = new STSClient({ region });
    this.s3 = new S3Client({ region });
    this.rs = new RedshiftServerlessClient({ region });
  }

  async callerIdentity() {
    const out = await this.sts.send(new GetCallerIdentityCommand({}));
    return { account: out.Account ?? '', arn: out.Arn ?? '' };
  }

  private async tags(arn?: string): Promise<Record<string, string>> {
    if (!arn) return {};
    const out = await this.rs.send(new ListTagsForResourceCommand({ resourceArn: arn }));
    return Object.fromEntries((out.tags ?? []).map((t) => [t.key ?? '', t.value ?? '']));
  }

  async workgroup(name: string): Promise<ResourceObservation> {
    try {
      const wg = (await this.rs.send(new GetWorkgroupCommand({ workgroupName: name }))).workgroup;
      return { exists: true, status: wg?.status, namespaceName: wg?.namespaceName, publiclyAccessible: wg?.publiclyAccessible, tags: await this.tags(wg?.workgroupArn) };
    } catch (err) {
      if (notFoundName(err)) return absent;
      throw err;
    }
  }

  async namespace(name: string): Promise<ResourceObservation> {
    try {
      const ns = (await this.rs.send(new GetNamespaceCommand({ namespaceName: name }))).namespace;
      return { exists: true, status: ns?.status, tags: await this.tags(ns?.namespaceArn) };
    } catch (err) {
      if (notFoundName(err)) return absent;
      throw err;
    }
  }

  async snapshot(name: string): Promise<ResourceObservation> {
    try {
      const snap = (await this.rs.send(new GetSnapshotCommand({ snapshotName: name }))).snapshot;
      return { exists: true, status: snap?.status, namespaceName: snap?.namespaceName };
    } catch (err) {
      if (notFoundName(err)) return absent;
      throw err;
    }
  }

  async listObjectKeys(bucket: string, prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    for (let page = 0; page < 100; page++) {
      const out = await this.s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
      keys.push(...(out.Contents ?? []).map((o) => o.Key ?? '').filter(Boolean));
      token = out.NextContinuationToken;
      if (!token) break;
    }
    return keys;
  }

  async getObjectText(bucket: string, key: string): Promise<string> {
    const out = await this.s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return (await out.Body?.transformToString('utf-8')) ?? '';
  }
}

/** Offline inspector over the deterministic mock provider (same interface, same assertions). */
export class MockAwsInspector implements AwsInspector {
  constructor(
    private readonly provider: MockAwsProvider,
    private readonly ctx: AwsContext,
  ) {}

  async callerIdentity() {
    return { account: this.ctx.accountNumber, arn: `arn:aws:sts::${this.ctx.accountNumber}:assumed-role/SandboxVerifier/ci` };
  }

  private async observe<T extends { status: string; arn?: string; namespaceName?: string; publiclyAccessible?: boolean }>(fn: () => Promise<T>): Promise<ResourceObservation> {
    try {
      const r = await fn();
      const tags = r.arn ? await this.provider.redshift.listTags(this.ctx, r.arn).catch(() => ({})) : {};
      return { exists: true, status: r.status, namespaceName: r.namespaceName, publiclyAccessible: r.publiclyAccessible, tags };
    } catch (err) {
      if (isNotFound(err)) return absent;
      throw err;
    }
  }

  workgroup(name: string) {
    return this.observe(() => this.provider.redshift.getWorkgroup(this.ctx, name));
  }
  namespace(name: string) {
    return this.observe(() => this.provider.redshift.getNamespace(this.ctx, name));
  }
  snapshot(name: string) {
    return this.observe(() => this.provider.redshift.getSnapshot(this.ctx, name));
  }

  async listObjectKeys(bucket: string, prefix: string): Promise<string[]> {
    const keys: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.provider.s3.listObjects(this.ctx, { bucket, prefix, continuationToken: token });
      keys.push(...page.objects.map((o) => o.key));
      token = page.nextToken;
    } while (token);
    return keys;
  }

  async getObjectText(bucket: string, key: string): Promise<string> {
    const body = this.provider.getObject(bucket, key);
    if (body === undefined) throw new Error(`s3://${bucket}/${key} not found`);
    return body;
  }
}
