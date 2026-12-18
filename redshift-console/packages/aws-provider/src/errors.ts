/** Normalized AWS errors. Raw AWS exceptions never leave the provider layer. */
export type AwsErrorKind =
  | 'NOT_FOUND'
  | 'ACCESS_DENIED'
  | 'THROTTLED'
  | 'CONFLICT'
  | 'VALIDATION'
  | 'QUOTA_EXCEEDED'
  | 'TIMEOUT'
  | 'CREDENTIALS'
  | 'UNAVAILABLE'
  | 'UNKNOWN';

const RETRYABLE: ReadonlySet<AwsErrorKind> = new Set(['THROTTLED', 'TIMEOUT', 'UNAVAILABLE', 'CREDENTIALS']);

export class AwsProviderError extends Error {
  readonly kind: AwsErrorKind;
  readonly retryable: boolean;
  readonly awsCode?: string;
  readonly awsRequestId?: string;
  readonly service: string;
  readonly operation: string;

  constructor(params: {
    kind: AwsErrorKind;
    message: string;
    service: string;
    operation: string;
    awsCode?: string;
    awsRequestId?: string;
    retryable?: boolean;
  }) {
    super(params.message);
    this.name = 'AwsProviderError';
    this.kind = params.kind;
    this.service = params.service;
    this.operation = params.operation;
    this.awsCode = params.awsCode;
    this.awsRequestId = params.awsRequestId;
    this.retryable = params.retryable ?? RETRYABLE.has(params.kind);
  }
}

export function isAwsProviderError(err: unknown): err is AwsProviderError {
  return err instanceof AwsProviderError;
}

export function isNotFound(err: unknown): boolean {
  return isAwsProviderError(err) && err.kind === 'NOT_FOUND';
}

const CODE_KIND: Array<[RegExp, AwsErrorKind]> = [
  [/^(Throttling|ThrottlingException|TooManyRequestsException|RequestLimitExceeded|SlowDown|ProvisionedThroughputExceeded|RequestThrottled|ActiveStatementsExceededException)$/, 'THROTTLED'],
  [/(NotFound|NoSuch|DoesNotExist|ResourceNotFoundException|InvalidVpcID\.NotFound|InvalidSubnetID\.NotFound|InvalidGroup\.NotFound)/, 'NOT_FOUND'],
  [/^(AccessDenied|AccessDeniedException|UnauthorizedOperation|UnauthorizedException|AuthorizationError|Forbidden|InvalidClientTokenId)$/, 'ACCESS_DENIED'],
  [/^(ExpiredToken|ExpiredTokenException|RequestExpired|CredentialsProviderError)$/, 'CREDENTIALS'],
  [/(Conflict|AlreadyExists|EntityAlreadyExists|BucketAlreadyOwnedByYou|BucketAlreadyExists|InvalidPermission\.Duplicate|DependencyViolation|InvalidStateException|ResourceInUse)/, 'CONFLICT'],
  [/(LimitExceeded|ServiceQuotaExceeded|QuotaExceeded|TooManyTags)/, 'QUOTA_EXCEEDED'],
  [/(Validation|InvalidParameter|InvalidInput|MalformedPolicy|InvalidArgument|BadRequest|MissingParameter)/, 'VALIDATION'],
  [/(TimeoutError|RequestTimeout|ETIMEDOUT|TimeoutException)/, 'TIMEOUT'],
  [/(ServiceUnavailable|InternalFailure|InternalServer|InternalError|ServiceFailure|ECONNRESET|ECONNREFUSED|EPIPE|NetworkingError)/, 'UNAVAILABLE'],
];

interface SdkLikeError {
  name?: string;
  code?: string;
  Code?: string;
  message?: string;
  $metadata?: { httpStatusCode?: number; requestId?: string; extendedRequestId?: string };
  $retryable?: unknown;
}

export function classifyAwsCode(code: string, httpStatus?: number): AwsErrorKind {
  for (const [pattern, kind] of CODE_KIND) if (pattern.test(code)) return kind;
  if (httpStatus === 404) return 'NOT_FOUND';
  if (httpStatus === 403) return 'ACCESS_DENIED';
  if (httpStatus === 409) return 'CONFLICT';
  if (httpStatus === 429) return 'THROTTLED';
  if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500) return 'VALIDATION';
  if (httpStatus !== undefined && httpStatus >= 500) return 'UNAVAILABLE';
  return 'UNKNOWN';
}

/** Safe, user-facing message per error kind. AWS messages can include ARNs and are kept only in logs. */
const SAFE_MESSAGES: Record<AwsErrorKind, string> = {
  NOT_FOUND: 'The requested AWS resource was not found.',
  ACCESS_DENIED: 'The assumed AWS role is not authorized to perform this operation.',
  THROTTLED: 'AWS is throttling requests. Retry shortly.',
  CONFLICT: 'The AWS resource is in a conflicting state.',
  VALIDATION: 'AWS rejected the request parameters.',
  QUOTA_EXCEEDED: 'An AWS service quota would be exceeded.',
  TIMEOUT: 'The AWS request timed out.',
  CREDENTIALS: 'Temporary AWS credentials could not be obtained or have expired.',
  UNAVAILABLE: 'The AWS service is temporarily unavailable.',
  UNKNOWN: 'The AWS request failed.',
};

export function safeMessage(kind: AwsErrorKind): string {
  return SAFE_MESSAGES[kind];
}

export function normalizeAwsError(err: unknown, service: string, operation: string): AwsProviderError {
  if (err instanceof AwsProviderError) return err;
  const e = (err ?? {}) as SdkLikeError;
  const code = e.name && e.name !== 'Error' ? e.name : e.code ?? e.Code ?? 'UnknownError';
  const kind = classifyAwsCode(code, e.$metadata?.httpStatusCode);
  // AWS validation messages are useful to operators (e.g. "capacity must be a multiple of 8"),
  // but can reference resource identifiers. Keep the code-level message; ARNs are scrubbed.
  const raw = typeof e.message === 'string' ? e.message : '';
  const message = kind === 'VALIDATION' || kind === 'CONFLICT' || kind === 'QUOTA_EXCEEDED' ? scrub(raw) || SAFE_MESSAGES[kind] : SAFE_MESSAGES[kind];
  return new AwsProviderError({
    kind,
    message,
    service,
    operation,
    awsCode: code,
    awsRequestId: e.$metadata?.requestId,
  });
}

/** Removes ARNs, account numbers and access keys from AWS-provided text. */
export function scrub(text: string): string {
  return text
    .replace(/arn:aws[a-z-]*:[^\s"',]+/g, '[arn]')
    .replace(/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, '[access-key]')
    .replace(/\b\d{12}\b/g, '[account]')
    .slice(0, 500);
}
