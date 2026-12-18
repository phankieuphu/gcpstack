/**
 * Redaction for logs, audit details and persisted operation metadata. Keys are matched by name,
 * string values by content (signed URLs, access keys, bearer tokens).
 */
const SENSITIVE_KEY = /^(password|passwd|secret|secretString|token|accessToken|idToken|refreshToken|sessionToken|authorization|cookie|set-cookie|x-csrf-token|credentials?|accessKeyId|secretAccessKey|signature|x-amz-signature|x-amz-security-token|x-amz-credential|policy|sql|sourceSql|queryString|code_verifier|codeVerifier|clientSecret|uploadUrl|fields)$/i;

export const REDACTED = '[REDACTED]';

export function redactString(value: string): string {
  return value
    .replace(/(X-Amz-(Signature|Credential|Security-Token)=)[^&\s"]+/gi, `$1${REDACTED}`)
    .replace(/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, REDACTED)
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`)
    .replace(/("?password"?\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi, `$1${REDACTED}`);
}

export function redact<T>(value: T, depth = 0): T {
  if (depth > 12) return REDACTED as unknown as T;
  if (typeof value === 'string') return redactString(value) as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1)) as unknown as T;
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) ? REDACTED : redact(v, depth + 1);
    }
    return out as T;
  }
  return value;
}
