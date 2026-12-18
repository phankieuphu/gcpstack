import { z } from 'zod';

const bool = (def: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? def : v === 'true' || v === '1'));
const list = (def: string) =>
  z
    .string()
    .optional()
    .transform((v) => (v ?? def).split(',').map((s) => s.trim()).filter(Boolean));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1),
  APP_BASE_URL: z.string().url().default('http://localhost:5173'),
  AWS_PROVIDER_MODE: z.enum(['real', 'mock']).default('mock'),
  AUTH_MODE: z.enum(['oidc', 'mock']).default('mock'),
  OIDC_ISSUER: z.string().url().optional(),
  OIDC_CLIENT_ID: z.string().optional(),
  OIDC_CLIENT_SECRET: z.string().optional(),
  OIDC_REDIRECT_URI: z.string().url().optional(),
  OIDC_SCOPES: z.string().default('openid email profile'),
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),
  SESSION_TTL_HOURS: z.coerce.number().min(1).max(168).default(12),
  SESSION_IDLE_MINUTES: z.coerce.number().min(5).max(1440).default(60),
  COOKIE_SECURE: bool(true),
  /** Comma separated `keyId:base64Key` pairs; the first key encrypts. */
  ENCRYPTION_KEYS: z.string().min(1),
  ORGANIZATION_NAME: z.string().default('Default organization'),
  BOOTSTRAP_ADMIN_EMAILS: list(''),
  MAX_BASE_CAPACITY: z.coerce.number().int().default(128),
  MAX_MAX_CAPACITY: z.coerce.number().int().default(512),
  ALLOW_PUBLIC_WORKGROUPS: bool(false),
  MIN_AVAILABILITY_ZONES: z.coerce.number().int().min(1).max(6).default(3),
  SERVERLESS_REGIONS: list('us-east-1,us-east-2,us-west-2,eu-west-1,eu-central-1,ap-southeast-1,ap-southeast-2,ap-northeast-1'),
  RPU_PRICE_OVERRIDES: z.string().optional(),
  STORE_QUERY_TEXT: bool(true),
  QUERY_HISTORY_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
  CSV_MAX_ROWS: z.coerce.number().int().min(1).default(1_000_000),
  UPLOAD_MAX_BYTES: z.coerce.number().int().min(1).max(5 * 1024 ** 3).default(5 * 1024 ** 3),
  UPLOAD_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
  CONFIRMATION_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),
  IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(24),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(600),
  INVENTORY_LIMIT: z.coerce.number().int().min(10).max(10_000).default(5000),
  WORKER_MODE: z.enum(['embedded', 'external']).default('embedded'),
  WORKER_POLL_MS: z.coerce.number().int().min(100).default(2000),
  /** Due jobs left unclaimed longer than this mark the worker as STALLED in /health/ready. */
  WORKER_STALL_SECONDS: z.coerce.number().int().min(10).max(86_400).default(300),
  /** Deployed source revision (git commit SHA) reported by /health/ready for release verification. */
  APP_REVISION: z
    .string()
    .regex(/^[0-9a-f]{7,40}$/, 'APP_REVISION must be a 7-40 character lowercase hexadecimal git commit SHA')
    .optional(),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
});

export type RawConfig = z.infer<typeof schema>;

export interface AppConfig extends RawConfig {
  encryptionKeys: Array<{ id: string; key: string }>;
  rpuPriceOverrides: Record<string, string>;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
  }
  const c = parsed.data;
  if (c.NODE_ENV === 'production') {
    if (c.AWS_PROVIDER_MODE === 'mock') throw new Error('AWS_PROVIDER_MODE=mock is not allowed in production');
    if (c.AUTH_MODE === 'mock') throw new Error('AUTH_MODE=mock is not allowed in production');
    if (!c.COOKIE_SECURE) throw new Error('COOKIE_SECURE must be true in production');
  }
  if (c.AUTH_MODE === 'oidc' && (!c.OIDC_ISSUER || !c.OIDC_CLIENT_ID || !c.OIDC_REDIRECT_URI)) {
    throw new Error('OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_REDIRECT_URI are required when AUTH_MODE=oidc');
  }
  const encryptionKeys = c.ENCRYPTION_KEYS.split(',').map((pair) => {
    const idx = pair.indexOf(':');
    if (idx <= 0) throw new Error('ENCRYPTION_KEYS entries must be keyId:base64Key');
    return { id: pair.slice(0, idx).trim(), key: pair.slice(idx + 1).trim() };
  });
  const rpuPriceOverrides: Record<string, string> = {};
  for (const pair of (c.RPU_PRICE_OVERRIDES ?? '').split(',').filter(Boolean)) {
    const [region, price] = pair.split('=');
    if (!/^\d+(\.\d{1,6})?$/.test(price ?? '')) throw new Error(`Invalid RPU price override "${pair}"`);
    rpuPriceOverrides[region.trim()] = price.trim();
  }
  return { ...c, encryptionKeys, rpuPriceOverrides };
}

export const APP_CONFIG = Symbol('APP_CONFIG');
