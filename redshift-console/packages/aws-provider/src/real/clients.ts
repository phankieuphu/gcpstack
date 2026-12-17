import { fromTemporaryCredentials } from '@aws-sdk/credential-providers';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import type { AwsCredentialIdentityProvider } from '@smithy/types';
import type { AwsContext } from '../types';

export interface ProviderLogger {
  info(event: Record<string, unknown>): void;
  warn(event: Record<string, unknown>): void;
}

export interface RealProviderOptions {
  /** Socket connection timeout. Default 3s. */
  connectionTimeoutMs?: number;
  /** Per-request timeout. Default 20s. */
  requestTimeoutMs?: number;
  /** SDK retry attempts (adaptive mode with jittered backoff). Default 3. */
  maxAttempts?: number;
  /** Assumed role session duration. Default 3600s. */
  sessionDurationSeconds?: number;
  logger?: ProviderLogger;
}

type ClientCtor<C> = new (config: Record<string, unknown>) => C;

interface MiddlewareCapable {
  middlewareStack: {
    add(
      mw: (next: (args: unknown) => Promise<unknown>, context: { commandName?: string; clientName?: string }) => (args: unknown) => Promise<unknown>,
      options: { step: 'initialize'; name: string; priority?: 'high' | 'low' },
    ): void;
  };
}

/**
 * Creates and caches SDK clients per (service, region, role). Credentials come from STS
 * AssumeRole and are refreshed automatically by the credential provider before expiry.
 * Access keys and session tokens are never persisted or logged.
 */
export class ClientFactory {
  private readonly clients = new Map<string, unknown>();
  private readonly credentials = new Map<string, AwsCredentialIdentityProvider>();
  private readonly handler: NodeHttpHandler;

  constructor(private readonly opts: RealProviderOptions = {}) {
    this.handler = new NodeHttpHandler({
      connectionTimeout: opts.connectionTimeoutMs ?? 3000,
      requestTimeout: opts.requestTimeoutMs ?? 20000,
    });
  }

  credentialsFor(ctx: AwsContext): AwsCredentialIdentityProvider {
    const key = `${ctx.roleArn}|${ctx.externalId ?? ''}|${ctx.sessionName ?? ''}`;
    let provider = this.credentials.get(key);
    if (!provider) {
      provider = fromTemporaryCredentials({
        params: {
          RoleArn: ctx.roleArn,
          RoleSessionName: sanitizeSessionName(ctx.sessionName ?? 'redshift-console'),
          ExternalId: ctx.externalId,
          DurationSeconds: this.opts.sessionDurationSeconds ?? 3600,
        },
        clientConfig: { region: ctx.region },
      });
      this.credentials.set(key, provider);
    }
    return provider;
  }

  get<C>(ctor: ClientCtor<C>, service: string, ctx: AwsContext, regionOverride?: string): C {
    const region = regionOverride ?? ctx.region;
    const key = `${service}|${region}|${ctx.roleArn}|${ctx.externalId ?? ''}|${ctx.sessionName ?? ''}`;
    let client = this.clients.get(key) as C | undefined;
    if (!client) {
      client = new ctor({
        region,
        credentials: this.credentialsFor(ctx),
        requestHandler: this.handler,
        maxAttempts: this.opts.maxAttempts ?? 3,
        retryMode: 'adaptive',
      });
      this.addLogging(client as unknown as MiddlewareCapable, service);
      this.clients.set(key, client);
    }
    return client;
  }

  /** Sanitized operational logging: service, operation, latency and AWS request ID only. */
  private addLogging(client: MiddlewareCapable, service: string): void {
    const logger = this.opts.logger;
    if (!logger || !client.middlewareStack) return;
    client.middlewareStack.add(
      (next, context) => async (args) => {
        const started = Date.now();
        try {
          const out = (await next(args)) as { output?: { $metadata?: { requestId?: string } } };
          logger.info({ msg: 'aws.call', service, operation: context.commandName, durationMs: Date.now() - started, awsRequestId: out?.output?.$metadata?.requestId });
          return out;
        } catch (err) {
          const e = err as { name?: string; $metadata?: { requestId?: string; httpStatusCode?: number } };
          logger.warn({ msg: 'aws.call.failed', service, operation: context.commandName, durationMs: Date.now() - started, errorCode: e.name, httpStatus: e.$metadata?.httpStatusCode, awsRequestId: e.$metadata?.requestId });
          throw err;
        }
      },
      { step: 'initialize', name: 'redshiftConsoleLogging', priority: 'high' },
    );
  }
}

export function sanitizeSessionName(name: string): string {
  return name.replace(/[^\w+=,.@-]/g, '-').slice(0, 64) || 'redshift-console';
}
