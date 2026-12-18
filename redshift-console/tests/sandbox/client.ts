/**
 * Live HTTP driver for the deployed console API. It authenticates with a pre-established session
 * (normal OIDC login), sends CSRF tokens and per-request X-Request-ID values, uses stable
 * Idempotency-Keys for mutations, and retries only requests that are safe to repeat.
 *
 * Mutations are refused until the shared MutationGate is unlocked by a passing preflight, so a
 * misconfigured run cannot create, change or delete anything.
 */
import { redact } from '@redshift-console/domain';
import { createHash } from 'node:crypto';
import { Clock, realClock, withRetry } from './polling';

export const API_PREFIX = '/api/v1';

export interface HttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string | FormData;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
}

export type Transport = (req: HttpRequest) => Promise<HttpResponse>;

export const fetchTransport =
  (timeoutMs = 60_000): Transport =>
  async (req) => {
    const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
    return { status: res.status, headers, text: await res.text() };
  };

/** Thrown for an error response; carries only sanitized, evidence-safe fields. */
export class ApiError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly status: number,
    readonly code: string,
    readonly requestId: string,
    readonly retryable: boolean,
    readonly retryAfterMs?: number,
  ) {
    super(`${method} ${path} → ${status} ${code} (request ${requestId})`);
    this.name = 'ApiError';
  }
}

/**
 * The request may or may not have reached the server (network failure or timeout on a
 * non-idempotent mutation). The caller must reconcile through the API before resubmitting.
 */
export class UncertainOutcomeError extends Error {
  constructor(readonly method: string, readonly path: string, readonly requestId: string, cause: unknown) {
    super(`${method} ${path}: outcome unknown (request ${requestId}): ${(cause as Error)?.message ?? cause}`);
    this.name = 'UncertainOutcomeError';
  }
}

export class MutationBlockedError extends Error {
  constructor(method: string, path: string) {
    super(`${method} ${path} refused: the sandbox preflight has not passed`);
    this.name = 'MutationBlockedError';
  }
}

/** POST endpoints that only validate input and never change state; allowed during preflight. */
const VALIDATION_ONLY = [/\/network\/validate$/, /\/iam\/validate$/, /\/provisioning\/validate$/];

export class MutationGate {
  private unlockedBy?: string;

  unlock(reason: string): void {
    this.unlockedBy = reason;
  }

  lock(): void {
    this.unlockedBy = undefined;
  }

  get unlocked(): boolean {
    return this.unlockedBy !== undefined;
  }

  assertAllowed(method: string, path: string): void {
    if (method === 'GET' || method === 'HEAD') return;
    const bare = path.split('?')[0];
    if (method === 'POST' && VALIDATION_ONLY.some((re) => re.test(bare))) return;
    if (!this.unlocked) throw new MutationBlockedError(method, bare);
  }
}

/** Stable key per run and logical mutation: retries of the same stage reuse it. */
export function idempotencyKey(runId: string, stage: string): string {
  return `sbx-${runId}-${createHash('sha256').update(stage).digest('hex').slice(0, 32)}`;
}

export interface ApiResponse<T> {
  status: number;
  data: T;
  meta: Record<string, unknown>;
  requestId: string;
}

export interface RequestLogEntry {
  identity: string;
  method: string;
  /** Path without query string (query strings may carry confirmation ids). */
  path: string;
  status: number | 'NETWORK_ERROR';
  requestId: string;
  durationMs: number;
}

export interface Identity {
  userId: string;
  email: string;
  roles: string[];
  permissions: string[];
  accountPermissions: Record<string, string[]>;
}

export interface ClientOptions {
  name: string;
  baseUrl: string;
  sessionCookie: string;
  runId: string;
  gate: MutationGate;
  transport?: Transport;
  clock?: Clock;
  maxAttempts?: number;
  /** Shared sanitized request log for evidence. */
  log?: RequestLogEntry[];
}

interface RequestOptions {
  body?: unknown;
  headers?: Record<string, string>;
  idempotencyKey?: string;
  /** Accepted status codes; anything else throws ApiError. Default: any 2xx. */
  expect?: number[];
}

const TRANSIENT_STATUS = new Set([429, 502, 503, 504]);

export class SandboxClient {
  readonly name: string;
  private csrf?: string;
  private me?: Identity;
  private seq = 0;
  private readonly transport: Transport;
  private readonly clock: Clock;
  readonly log: RequestLogEntry[];

  constructor(private readonly opts: ClientOptions) {
    this.name = opts.name;
    this.transport = opts.transport ?? fetchTransport();
    this.clock = opts.clock ?? realClock;
    this.log = opts.log ?? [];
  }

  get identity(): Identity {
    if (!this.me) throw new Error(`${this.name}: init() has not been called`);
    return this.me;
  }

  /** Resolves the session (GET /auth/me) and its CSRF token. */
  async init(): Promise<Identity> {
    const res = await this.get<{ user: { id: string; email: string }; roles: string[]; permissions: string[]; accountPermissions: Record<string, string[]>; csrfToken: string }>(`${API_PREFIX}/auth/me`);
    this.csrf = res.data.csrfToken;
    this.me = { userId: res.data.user.id, email: res.data.user.email, roles: res.data.roles, permissions: res.data.permissions, accountPermissions: res.data.accountPermissions };
    return this.me;
  }

  /** Account-scoped API prefix. */
  static scope(accountId: string, region: string): string {
    return `${API_PREFIX}/accounts/${accountId}/regions/${region}`;
  }

  get<T>(path: string, opts: RequestOptions = {}) {
    return this.request<T>('GET', path, opts);
  }
  post<T>(path: string, body?: unknown, opts: RequestOptions = {}) {
    return this.request<T>('POST', path, { ...opts, body });
  }
  patch<T>(path: string, body?: unknown, opts: RequestOptions = {}) {
    return this.request<T>('PATCH', path, { ...opts, body });
  }
  del<T>(path: string, body?: unknown, opts: RequestOptions = {}) {
    return this.request<T>('DELETE', path, { ...opts, body });
  }

  async request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<ApiResponse<T>> {
    this.opts.gate.assertAllowed(method, path);
    // Repeating is safe for reads and for mutations protected by an Idempotency-Key.
    const repeatable = method === 'GET' || opts.idempotencyKey !== undefined;
    return withRetry(
      async () => {
        const requestId = `sbx-${this.opts.runId}-${this.name}-${++this.seq}`;
        const headers: Record<string, string> = {
          Accept: 'application/json',
          Cookie: `rc_session=${this.opts.sessionCookie}`,
          'X-Request-ID': requestId,
          ...(opts.headers ?? {}),
        };
        if (method !== 'GET') {
          if (!this.csrf && !path.endsWith('/auth/me')) throw new Error(`${this.name}: init() must run before mutations`);
          if (this.csrf) headers['X-CSRF-Token'] = this.csrf;
        }
        if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
        let body: string | undefined;
        if (opts.body !== undefined) {
          headers['Content-Type'] = 'application/json';
          body = JSON.stringify(opts.body);
        }
        const started = this.clock.now();
        const bare = path.split('?')[0];
        let res: HttpResponse;
        try {
          res = await this.transport({ method, url: `${this.opts.baseUrl}${path}`, headers, body });
        } catch (err) {
          this.log.push({ identity: this.name, method, path: bare, status: 'NETWORK_ERROR', requestId, durationMs: this.clock.now() - started });
          if (!repeatable) throw new UncertainOutcomeError(method, bare, requestId, err);
          throw err;
        }
        const echoed = res.headers['x-request-id'] ?? requestId;
        this.log.push({ identity: this.name, method, path: bare, status: res.status, requestId: echoed, durationMs: this.clock.now() - started });
        const parsed = parseJson(res.text);
        const ok = opts.expect ? opts.expect.includes(res.status) : res.status >= 200 && res.status < 300;
        if (!ok) {
          const error = (parsed as { error?: { code?: string; retryable?: boolean } } | undefined)?.error;
          const retryAfter = Number(res.headers['retry-after']);
          throw new ApiError(method, bare, res.status, error?.code ?? 'UNKNOWN', echoed, error?.retryable ?? TRANSIENT_STATUS.has(res.status), Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined);
        }
        const envelope = (parsed ?? {}) as { data?: T; meta?: Record<string, unknown> };
        return { status: res.status, data: envelope.data as T, meta: envelope.meta ?? {}, requestId: echoed };
      },
      {
        maxAttempts: repeatable ? (this.opts.maxAttempts ?? 5) : 1,
        clock: this.clock,
        initialDelayMs: 500,
        maxDelayMs: 20_000,
        isRetryable: (err) => (err instanceof ApiError ? TRANSIENT_STATUS.has(err.status) : !(err instanceof MutationBlockedError)),
        retryAfterMs: (err) => (err instanceof ApiError ? err.retryAfterMs : undefined),
      },
    );
  }

  /**
   * Uploads to a presigned POST URL (S3, or the mock S3 endpoint offline). Console cookies are
   * never sent to the storage endpoint; the signed form fields authorize the upload.
   */
  async uploadPresigned(url: string, fields: Record<string, string>, content: string, contentType: string): Promise<void> {
    this.opts.gate.assertAllowed('POST', '/s3-presigned-post');
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    form.append('file', new Blob([content], { type: contentType }), 'upload');
    const res = await this.transport({ method: 'POST', url, headers: {}, body: form });
    if (res.status < 200 || res.status >= 300) throw new ApiError('POST', 'presigned-upload', res.status, 'UPLOAD_FAILED', res.headers['x-amz-request-id'] ?? 'n/a', false);
  }
}

function parseJson(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Evidence-safe copy of arbitrary data (redacts tokens, signed URLs, SQL and secret fields). */
export const sanitize = <T>(value: T): T => redact(value);
