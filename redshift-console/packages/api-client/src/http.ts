import type { ApiErrorEnvelope, ApiFieldError, ApiResponse, AwsScope, ListParams } from './types';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly fieldErrors: ApiFieldError[];
  readonly operationId?: string;
  readonly requestId?: string;
  readonly timestamp?: string;

  constructor(params: {
    status: number;
    code: string;
    message: string;
    retryable?: boolean;
    fieldErrors?: ApiFieldError[];
    operationId?: string;
    requestId?: string;
    timestamp?: string;
  }) {
    super(params.message);
    this.name = 'ApiClientError';
    this.status = params.status;
    this.code = params.code;
    this.retryable = params.retryable ?? false;
    this.fieldErrors = params.fieldErrors ?? [];
    this.operationId = params.operationId;
    this.requestId = params.requestId;
    this.timestamp = params.timestamp;
  }

  get isUnauthorized(): boolean {
    return this.status === 401;
  }

  get isForbidden(): boolean {
    return this.status === 403;
  }

  get isValidationError(): boolean {
    return this.status === 422 || this.status === 400;
  }

  get isThrottled(): boolean {
    return this.status === 429;
  }

  get isStaleConfiguration(): boolean {
    return this.status === 412;
  }

  get isTimeout(): boolean {
    return this.status === 504;
  }
}

export interface HttpClientConfig {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  getCsrfToken?: () => string | undefined;
}

export interface RequestOptions {
  signal?: AbortSignal;
  idempotencyKey?: string;
  headers?: Record<string, string>;
  query?: Record<string, string | number | boolean | undefined>;
}

const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function generateRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function readCsrfCookie(): string | undefined {
  if (typeof document === 'undefined' || !document.cookie) {
    return undefined;
  }
  const match = document.cookie.match(/(?:^|;\s*)(?:csrf_token|XSRF-TOKEN)=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : undefined;
}

export function scopePath(scope: AwsScope, suffix: string): string {
  const accountId = encodeURIComponent(scope.accountId);
  const region = encodeURIComponent(scope.region);
  const normalizedSuffix = suffix.startsWith('/') ? suffix : `/${suffix}`;
  return `/accounts/${accountId}/regions/${region}${normalizedSuffix}`;
}

export function listParamsToQuery(
  params?: ListParams,
): Record<string, string | number | boolean | undefined> | undefined {
  if (!params) return undefined;
  return {
    limit: params.limit,
    cursor: params.cursor,
    search: params.search || undefined,
    sort: params.sort || undefined,
    order: params.order,
    status: params.status || undefined,
    tagKey: params.tagKey || undefined,
    tagValue: params.tagValue || undefined,
  };
}

export class HttpClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly getCsrfToken: () => string | undefined;
  private csrfTokenOverride?: string;

  constructor(config: HttpClientConfig = {}) {
    this.baseUrl = (config.baseUrl ?? '/api/v1').replace(/\/$/, '');
    this.fetchImpl = config.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.getCsrfToken = config.getCsrfToken ?? readCsrfCookie;
  }

  setCsrfToken(token?: string): void {
    this.csrfTokenOverride = token;
  }

  buildUrl(path: string, query?: Record<string, string | number | boolean | undefined>): string {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const url = `${this.baseUrl}${normalizedPath}`;
    if (!query) return url;
    const searchParams = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== '') {
        searchParams.set(key, String(value));
      }
    }
    const qs = searchParams.toString();
    return qs ? `${url}?${qs}` : url;
  }

  async request<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    options: RequestOptions = {},
  ): Promise<ApiResponse<T>> {
    const url = this.buildUrl(path, options.query);
    const requestId = generateRequestId();
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'X-Request-ID': requestId,
      ...options.headers,
    };

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    if (MUTATION_METHODS.has(method)) {
      const csrf = this.csrfTokenOverride ?? this.getCsrfToken();
      if (csrf) {
        headers['X-CSRF-Token'] = csrf;
      }
      if (options.idempotencyKey) {
        headers['Idempotency-Key'] = options.idempotencyKey;
      }
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        credentials: 'include',
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: options.signal,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      throw new ApiClientError({
        status: 0,
        code: 'NETWORK_ERROR',
        message: 'Unable to reach the management API. Verify connectivity and try again.',
        retryable: true,
        requestId,
      });
    }

    if (response.status === 204) {
      return {
        data: undefined as T,
        meta: {
          requestId: response.headers.get('X-Request-ID') ?? requestId,
          timestamp: new Date().toISOString(),
        },
      };
    }

    const text = await response.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }

    if (!response.ok) {
      const envelope = parsed as Partial<ApiErrorEnvelope> | undefined;
      const errBody = envelope?.error;
      throw new ApiClientError({
        status: response.status,
        code: errBody?.code ?? `HTTP_${response.status}`,
        message: errBody?.message ?? (response.statusText || 'Request failed'),
        retryable:
          errBody?.retryable ?? (response.status === 429 || response.status >= 502),
        fieldErrors: errBody?.fieldErrors ?? [],
        operationId: errBody?.operationId,
        requestId: envelope?.meta?.requestId ?? response.headers.get('X-Request-ID') ?? requestId,
        timestamp: envelope?.meta?.timestamp,
      });
    }

    return parsed as ApiResponse<T>;
  }

  get<T>(path: string, options?: RequestOptions): Promise<ApiResponse<T>> {
    return this.request<T>('GET', path, undefined, options);
  }

  post<T>(path: string, body?: unknown, options?: RequestOptions): Promise<ApiResponse<T>> {
    return this.request<T>('POST', path, body, options);
  }

  put<T>(path: string, body?: unknown, options?: RequestOptions): Promise<ApiResponse<T>> {
    return this.request<T>('PUT', path, body, options);
  }

  patch<T>(path: string, body?: unknown, options?: RequestOptions): Promise<ApiResponse<T>> {
    return this.request<T>('PATCH', path, body, options);
  }

  delete<T>(path: string, body?: unknown, options?: RequestOptions): Promise<ApiResponse<T>> {
    return this.request<T>('DELETE', path, body, options);
  }
}

export function createIdempotencyKey(): string {
  return generateRequestId();
}
