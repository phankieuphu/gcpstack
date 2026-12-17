import { describe, expect, it } from 'vitest';
import { AwsProviderError, classifyAwsCode, createAwsProvider, normalizeAwsError, scrub } from '../src';

describe('AWS error normalization and retry classification', () => {
  it.each([
    ['ThrottlingException', undefined, 'THROTTLED', true],
    ['ResourceNotFoundException', undefined, 'NOT_FOUND', false],
    ['NoSuchBucket', undefined, 'NOT_FOUND', false],
    ['AccessDeniedException', undefined, 'ACCESS_DENIED', false],
    ['ExpiredTokenException', undefined, 'CREDENTIALS', true],
    ['ConflictException', undefined, 'CONFLICT', false],
    ['ValidationException', undefined, 'VALIDATION', false],
    ['ServiceQuotaExceededException', undefined, 'QUOTA_EXCEEDED', false],
    ['TimeoutError', undefined, 'TIMEOUT', true],
    ['InternalServerException', undefined, 'UNAVAILABLE', true],
    ['SomethingNew', 503, 'UNAVAILABLE', true],
    ['SomethingNew', 400, 'VALIDATION', false],
  ])('%s (%s) → %s retryable=%s', (code, status, kind, retryable) => {
    const err = normalizeAwsError({ name: code, message: 'm', $metadata: { httpStatusCode: status, requestId: 'req-1' } }, 'svc', 'Op');
    expect(err).toBeInstanceOf(AwsProviderError);
    expect(err.kind).toBe(kind);
    expect(err.retryable).toBe(retryable);
    expect(err.awsRequestId).toBe('req-1');
    expect(classifyAwsCode(code, status)).toBe(kind);
  });

  it('never exposes raw AWS messages for access/credential errors and scrubs identifiers', () => {
    const denied = normalizeAwsError({ name: 'AccessDeniedException', message: 'User arn:aws:sts::123456789012:assumed-role/X is not authorized' }, 'iam', 'GetRole');
    expect(denied.message).not.toContain('123456789012');
    const validation = normalizeAwsError({ name: 'ValidationException', message: 'Base capacity for arn:aws:redshift-serverless:us-east-1:123456789012:workgroup/abc must be a multiple of 8' }, 'rs', 'Create');
    expect(validation.message).toContain('multiple of 8');
    expect(validation.message).not.toContain('123456789012');
    expect(scrub('key AKIAABCDEFGHIJKLMNOP acct 123456789012')).toBe('key [access-key] acct [account]');
  });

  it('refuses the mock provider in production', () => {
    expect(() => createAwsProvider({ mode: 'mock', environment: 'production' })).toThrow(/production/);
    expect(createAwsProvider({ mode: 'mock', environment: 'test' }).mode).toBe('mock');
    expect(createAwsProvider({ mode: 'real', environment: 'production' }).mode).toBe('real');
  });
});
