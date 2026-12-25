import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';
import {
  DATABASE_SSL_MODES,
  isLocalConnectionString,
  resolvePgSsl,
  type DatabaseSslMode,
} from '../db/client.js';

const DEV_ADMIN_API_KEY_FALLBACK = 'dev-only-admin-key-do-not-use-in-production-32ch';
const DEV_HEALTH_READY_TOKEN_FALLBACK = 'dev-only-health-ready-token-do-not-use-in-prod-32';
const DEV_IP_HASH_SALT_FALLBACK = 'dev-only-ip-hash-salt-do-not-use-prod';
const LEGACY_DEV_ENCRYPTION_KEY_FALLBACK =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

export const PUBLISHED_PLACEHOLDER_SECRETS: ReadonlySet<string> = new Set(
  [
    // Current local dev/test fallback constants
    DEV_ADMIN_API_KEY_FALLBACK,
    DEV_HEALTH_READY_TOKEN_FALLBACK,
    DEV_IP_HASH_SALT_FALLBACK,
    // Legacy fallback constants
    LEGACY_DEV_ENCRYPTION_KEY_FALLBACK,
    // Current & legacy .env.example placeholder values
    'dev-admin-key-change-me-in-production-32chars',
    'dev-health-ready-token-change-me-in-production-32chars',
    'dev-ip-hash-salt-change-me-in-production',
    // CI dummy tokens
    'ci-test-admin-api-key-0123456789abcdef',
    'ci-test-health-ready-token-0123456789abcdef',
    'ci-test-ip-hash-salt-0123456789',
  ].map((secret) => secret.toLowerCase()),
);

const PLACEHOLDER_SECRET_PATTERN =
  /(change[-_]?me|do[-_]?not[-_]?use|placeholder|example[-_]?secret|replace[-_]?me)/i;
const PLACEHOLDER_PREFIX_PATTERN = /^(dev|test|ci|local|dummy|sample|default)[-_]/i;
const MIN_SECRET_DISTINCT_CHARS = 10;

const optionalBlankToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim().length === 0 ? undefined : value;

const booleanFlagSchema = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((value) => {
    if (typeof value === 'boolean') return value;
    if (typeof value !== 'string') return false;
    return value.trim().toLowerCase() === 'true';
  });

const rawEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_ENV: z.preprocess(
    optionalBlankToUndefined,
    z.enum(['development', 'test', 'staging', 'production']).optional(),
  ),
  HOST: z.string().trim().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  LOG_LEVEL: z.preprocess(
    optionalBlankToUndefined,
    z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional(),
  ),
  DATABASE_URL: z.string().trim().min(1, 'DATABASE_URL is required'),
  DATABASE_URL_UNPOOLED: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : null)),
  DATABASE_SSL: z.preprocess(
    (v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim().toLowerCase() : undefined),
    z.enum(DATABASE_SSL_MODES).default('auto'),
  ),
  ADMIN_API_KEY: z.string().optional(),
  HEALTH_READY_TOKEN: z.string().optional(),
  IP_HASH_SALT: z.string().optional(),
  // Hard environment kill switch: ONLY Heroku Production should set ALLOW_LIVE_DELIVERY=true.
  ALLOW_LIVE_DELIVERY: booleanFlagSchema,
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(1),
  EXTRA_ALLOWED_ORIGINS: z.string().optional().default(''),
  ADMIN_ALLOWED_ORIGINS: z.string().optional().default(''),
  RATE_LIMIT_PUBLIC_MAX: z.coerce.number().int().min(1).max(1000).default(10),
  RATE_LIMIT_ADMIN_MAX: z.coerce.number().int().min(1).max(1000).default(60),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
});

export interface AppEnv {
  nodeEnv: 'development' | 'test' | 'production';
  appEnv: 'development' | 'test' | 'staging' | 'production';
  isLocalDevOrTest: boolean;
  host: string;
  port: number;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  databaseUrl: string;
  databaseUrlUnpooled: string | null;
  databaseSsl: DatabaseSslMode;
  adminApiKey: string;
  healthReadyToken: string;
  ipHashSalt: string;
  allowLiveDelivery: boolean;
  trustProxyHops: number;
  extraAllowedOrigins: string[];
  adminAllowedOrigins: string[];
  rateLimitPublicMax: number;
  rateLimitAdminMax: number;
  rateLimitWindowMs: number;
  usedDevSecretFallback: boolean;
}

let supportedTimeZonesCache: ReadonlySet<string> | null = null;

function getSupportedTimeZones(): ReadonlySet<string> {
  if (supportedTimeZonesCache === null) {
    const zones = new Set(Intl.supportedValuesOf('timeZone'));
    zones.add('UTC');
    supportedTimeZonesCache = zones;
  }
  return supportedTimeZonesCache;
}

export function isValidIanaTimeZone(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
    return false;
  }
  return getSupportedTimeZones().has(value);
}

export function normalizeOrigin(raw: string, options: { allowHttp?: boolean } = {}): string | null {
  try {
    const parsed = new URL(raw.trim());
    const allowHttp = options.allowHttp ?? true;
    if (parsed.protocol === 'https:') return parsed.origin.toLowerCase();
    if (allowHttp && parsed.protocol === 'http:') return parsed.origin.toLowerCase();
    return null;
  } catch {
    return null;
  }
}

export function normalizeHostname(raw: string): string | null {
  let candidate = raw.trim().toLowerCase();
  if (candidate.endsWith('.')) candidate = candidate.slice(0, -1);
  if (candidate.includes('://') || candidate.includes('/') || candidate.includes(':')) {
    return null;
  }
  if (
    !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(candidate)
  ) {
    return null;
  }
  return candidate;
}

function parseOriginList(raw: string, allowHttp: boolean): string[] {
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => normalizeOrigin(entry, { allowHttp }))
    .filter((origin): origin is string => origin !== null);
}

function assertStrongSecret(name: string, value: string, minLength: number): void {
  if (value.length < minLength) {
    throw new Error(
      `${name} must be set and at least ${minLength} characters outside local development/test.`,
    );
  }
  if (
    PUBLISHED_PLACEHOLDER_SECRETS.has(value.toLowerCase()) ||
    PLACEHOLDER_SECRET_PATTERN.test(value) ||
    PLACEHOLDER_PREFIX_PATTERN.test(value)
  ) {
    throw new Error(
      `${name} must not use a published placeholder or dev/test secret outside local development/test.`,
    );
  }
  if (new Set(value).size < MIN_SECRET_DISTINCT_CHARS) {
    throw new Error(
      `${name} has insufficient entropy (must contain at least ${MIN_SECRET_DISTINCT_CHARS} distinct characters) outside local development/test.`,
    );
  }
}

export function parseEnv(source: NodeJS.ProcessEnv): AppEnv {
  const parsed = rawEnvSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const raw = parsed.data;
  const effectiveAppEnv = raw.APP_ENV ?? raw.NODE_ENV;

  if (raw.NODE_ENV === 'production' && (raw.APP_ENV === 'development' || raw.APP_ENV === 'test')) {
    throw new Error(
      `Contradictory environment configuration: NODE_ENV="production" cannot be combined with APP_ENV="${raw.APP_ENV}".`,
    );
  }

  if (raw.ALLOW_LIVE_DELIVERY && effectiveAppEnv === 'staging') {
    throw new Error(
      'Contradictory environment configuration: ALLOW_LIVE_DELIVERY=true is forbidden when APP_ENV="staging".',
    );
  }

  const isLocalDevOrTest =
    (raw.NODE_ENV === 'development' || raw.NODE_ENV === 'test') &&
    (raw.APP_ENV === undefined || raw.APP_ENV === 'development' || raw.APP_ENV === 'test') &&
    !raw.ALLOW_LIVE_DELIVERY &&
    !(source.DYNO && source.DYNO.trim().length > 0);

  let usedDevSecretFallback = false;
  let adminApiKey = raw.ADMIN_API_KEY?.trim() ?? '';
  let healthReadyToken = raw.HEALTH_READY_TOKEN?.trim() ?? '';
  let ipHashSalt = raw.IP_HASH_SALT?.trim() ?? '';

  if (!isLocalDevOrTest) {
    assertStrongSecret('ADMIN_API_KEY', adminApiKey, 32);
    assertStrongSecret('HEALTH_READY_TOKEN', healthReadyToken, 32);
    assertStrongSecret('IP_HASH_SALT', ipHashSalt, 16);

    if (healthReadyToken === adminApiKey) {
      throw new Error(
        'HEALTH_READY_TOKEN must be distinct from ADMIN_API_KEY outside local development/test.',
      );
    }

    if (raw.EXTRA_ALLOWED_ORIGINS.trim().length > 0) {
      throw new Error(
        'EXTRA_ALLOWED_ORIGINS is only permitted in local development/test environments.',
      );
    }
  } else {
    if (adminApiKey.length === 0) {
      adminApiKey = DEV_ADMIN_API_KEY_FALLBACK;
      usedDevSecretFallback = true;
    }
    if (healthReadyToken.length === 0) {
      healthReadyToken = DEV_HEALTH_READY_TOKEN_FALLBACK;
      usedDevSecretFallback = true;
    }
    if (ipHashSalt.length === 0) {
      ipHashSalt = DEV_IP_HASH_SALT_FALLBACK;
      usedDevSecretFallback = true;
    }
  }

  if (
    (raw.DATABASE_SSL === 'disable' || raw.DATABASE_SSL === 'no-verify') &&
    (!isLocalDevOrTest ||
      !isLocalConnectionString(raw.DATABASE_URL) ||
      (raw.DATABASE_URL_UNPOOLED !== null && !isLocalConnectionString(raw.DATABASE_URL_UNPOOLED)))
  ) {
    throw new Error(
      `Insecure DATABASE_SSL="${raw.DATABASE_SSL}" is only permitted for local PostgreSQL hosts in local development/test.`,
    );
  }

  // Fail fast on insecure URL sslmode query parameters for non-local hosts
  resolvePgSsl(raw.DATABASE_URL, raw.DATABASE_SSL);
  if (raw.DATABASE_URL_UNPOOLED !== null) {
    resolvePgSsl(raw.DATABASE_URL_UNPOOLED, raw.DATABASE_SSL);
  }

  const extraAllowedOrigins = isLocalDevOrTest
    ? parseOriginList(raw.EXTRA_ALLOWED_ORIGINS, true)
    : [];
  const adminAllowedOrigins = parseOriginList(raw.ADMIN_ALLOWED_ORIGINS, isLocalDevOrTest);
  const defaultLogLevel = raw.NODE_ENV === 'test' ? 'silent' : 'info';

  return {
    nodeEnv: raw.NODE_ENV,
    appEnv: effectiveAppEnv,
    isLocalDevOrTest,
    host: raw.HOST,
    port: raw.PORT,
    logLevel: raw.LOG_LEVEL ?? defaultLogLevel,
    databaseUrl: raw.DATABASE_URL,
    databaseUrlUnpooled: raw.DATABASE_URL_UNPOOLED,
    databaseSsl: raw.DATABASE_SSL,
    adminApiKey,
    healthReadyToken,
    ipHashSalt,
    allowLiveDelivery: raw.ALLOW_LIVE_DELIVERY,
    trustProxyHops: raw.TRUST_PROXY_HOPS,
    extraAllowedOrigins,
    adminAllowedOrigins,
    rateLimitPublicMax: raw.RATE_LIMIT_PUBLIC_MAX,
    rateLimitAdminMax: raw.RATE_LIMIT_ADMIN_MAX,
    rateLimitWindowMs: raw.RATE_LIMIT_WINDOW_MS,
    usedDevSecretFallback,
  };
}

export function loadEnv(): AppEnv {
  loadDotenv({ path: '.env.local' });
  loadDotenv({ path: '.env' });
  return parseEnv(process.env);
}
