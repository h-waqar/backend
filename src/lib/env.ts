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
const LEGACY_V1_HEX_PLACEHOLDER =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

// Published Cloudflare Turnstile testing secret keys (never permitted outside local dev/test)
const CLOUDFLARE_TURNSTILE_TEST_SECRETS = [
  '1x0000000000000000000000000000000AA',
  '2x0000000000000000000000000000000AA',
  '3x0000000000000000000000000000000AA',
] as const;

export const PUBLISHED_PLACEHOLDER_SECRETS: ReadonlySet<string> = new Set(
  [
    // Current local dev/test fallback constants
    DEV_ADMIN_API_KEY_FALLBACK,
    DEV_HEALTH_READY_TOKEN_FALLBACK,
    DEV_IP_HASH_SALT_FALLBACK,
    // Legacy v1 hex placeholder constant
    LEGACY_V1_HEX_PLACEHOLDER,
    // Cloudflare Turnstile published testing secret keys
    ...CLOUDFLARE_TURNSTILE_TEST_SECRETS,
    // Current & legacy .env.example placeholder values
    'dev-admin-key-change-me-in-production-32chars',
    'dev-health-ready-token-change-me-in-production-32chars',
    'dev-ip-hash-salt-change-me-in-production',
    're_dev_placeholder_change_me_1234567890',
    'dev-turnstile-secret-change-me-1234567890',
    // CI dummy tokens
    'ci-test-admin-api-key-0123456789abcdef',
    'ci-test-health-ready-token-0123456789abcdef',
    'ci-test-ip-hash-salt-0123456789',
    'ci-test-resend-api-key-0123456789abcdef',
    'ci-test-turnstile-secret-0123456789abcdef',
  ].map((secret) => secret.toLowerCase()),
);

const PLACEHOLDER_SECRET_PATTERN =
  /(change[-_]?me|do[-_]?not[-_]?use|placeholder|example[-_]?secret|replace[-_]?me)/i;
const PLACEHOLDER_PREFIX_PATTERN = /^(dev|test|ci|local|dummy|sample|default)[-_]/i;
const MIN_SECRET_DISTINCT_CHARS = 10;
const IANA_TIMEZONE_SHAPE = /^[A-Z][A-Za-z_]+(\/[A-Za-z0-9_+.-]+){1,2}$/;
const IPV4_LITERAL_PATTERN = /^\d+(\.\d+){3}$/;
const SINGLE_EMAIL_PATTERN = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const UNSAFE_FROM_NAME_PATTERN = /[<>"]/;
const CANONICAL_IANA_MODERN_ALIASES: ReadonlySet<string> = new Set([
  'Etc/UTC',
  'America/Argentina/Buenos_Aires',
  'America/Argentina/Catamarca',
  'America/Argentina/Cordoba',
  'America/Argentina/Jujuy',
  'America/Argentina/Mendoza',
  'America/Indiana/Indianapolis',
  'America/Kentucky/Louisville',
  'America/Nuuk',
  'Asia/Ho_Chi_Minh',
  'Asia/Kathmandu',
  'Asia/Kolkata',
  'Asia/Yangon',
  'Atlantic/Faroe',
  'Europe/Kyiv',
  'Pacific/Kanton',
]);
const CANONICAL_IANA_AREAS: ReadonlySet<string> = new Set([
  'Africa',
  'America',
  'Antarctica',
  'Arctic',
  'Asia',
  'Atlantic',
  'Australia',
  'Etc',
  'Europe',
  'Indian',
  'Pacific',
]);

const optionalBlankToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim().length === 0 ? undefined : value;

const booleanFlagSchema = z
  .union([z.boolean(), z.string()])
  .optional()
  .superRefine((value, ctx) => {
    if (value === undefined || typeof value === 'boolean') return;
    const normalized = value.trim().toLowerCase();
    if (normalized !== '' && normalized !== 'true' && normalized !== 'false') {
      ctx.addIssue({
        code: 'custom',
        message: 'Must be "true" or "false".',
      });
    }
  })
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
  HOST: z.preprocess(optionalBlankToUndefined, z.string().trim().min(1).default('0.0.0.0')),
  PORT: z.preprocess(
    optionalBlankToUndefined,
    z.coerce.number().int().min(1).max(65535).default(3001),
  ),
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
  RESEND_API_KEY: z.string().optional(),
  RESEND_FROM_EMAIL: z.string().optional(),
  RESEND_FROM_NAME: z.preprocess(
    optionalBlankToUndefined,
    z
      .string()
      .trim()
      .min(1)
      .max(100)
      .refine(
        (v) => !CONTROL_CHAR_PATTERN.test(v) && !UNSAFE_FROM_NAME_PATTERN.test(v),
        'Must not contain control characters, quotes, or angle brackets.',
      )
      .default('Site Notifications'),
  ),
  TURNSTILE_SECRET_KEY: z.string().optional(),
  TURNSTILE_EXPECTED_ACTION: z.preprocess(
    optionalBlankToUndefined,
    z
      .string()
      .trim()
      .regex(
        /^[A-Za-z0-9_-]{1,32}$/,
        'Must be 1-32 alphanumeric, underscore, or hyphen characters.',
      )
      .default('form_submit'),
  ),
  // Global rolling-24h cap for demo emails (strictly below Resend Free's 100/day ceiling so live mail keeps headroom).
  DEMO_EMAIL_GLOBAL_DAILY_LIMIT: z.preprocess(
    optionalBlankToUndefined,
    z.coerce.number().int().min(1).max(90).default(25),
  ),
  // Sliding-window payload fingerprint dedup window (0 disables sliding-window fallback).
  SUBMISSION_DEDUP_WINDOW_MS: z.preprocess(
    optionalBlankToUndefined,
    z.coerce.number().int().min(0).max(3_600_000).default(300_000),
  ),
  // Hard environment kill switch: ONLY Heroku Production (NODE_ENV=production & APP_ENV=production) may set true.
  ALLOW_LIVE_DELIVERY: booleanFlagSchema,
  TRUST_PROXY_HOPS: z.preprocess(
    optionalBlankToUndefined,
    z.coerce.number().int().min(0).max(10).default(1),
  ),
  EXTRA_ALLOWED_ORIGINS: z.string().optional().default(''),
  ADMIN_ALLOWED_ORIGINS: z.string().optional().default(''),
  RATE_LIMIT_PUBLIC_MAX: z.preprocess(
    optionalBlankToUndefined,
    z.coerce.number().int().min(1).max(1000).default(10),
  ),
  RATE_LIMIT_ADMIN_MAX: z.preprocess(
    optionalBlankToUndefined,
    z.coerce.number().int().min(1).max(1000).default(60),
  ),
  RATE_LIMIT_WINDOW_MS: z.preprocess(
    optionalBlankToUndefined,
    z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
  ),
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
  resendApiKey: string | null;
  resendFromEmail: string;
  resendFromName: string;
  turnstileSecretKey: string | null;
  turnstileExpectedAction: string;
  demoEmailGlobalDailyLimit: number;
  submissionDedupWindowMs: number;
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

/**
 * Validates canonical IANA timezone names (e.g. `UTC`, `Asia/Karachi`, `Asia/Kolkata`,
 * `America/Indiana/Indianapolis`, `Europe/Kyiv`) while rejecting legacy abbreviations
 * such as `CST`, `GMT`, or `EST5EDT`.
 */
export function isValidIanaTimeZone(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
    return false;
  }
  if (value !== 'UTC' && !IANA_TIMEZONE_SHAPE.test(value)) {
    return false;
  }
  if (getSupportedTimeZones().has(value)) {
    return true;
  }
  if (CANONICAL_IANA_MODERN_ALIASES.has(value)) {
    try {
      // Handles modern IANA canonical names (e.g. Asia/Kolkata, Europe/Kyiv) that V8's
      // CLDR-backed Intl.supportedValuesOf lists under legacy aliases.
      new Intl.DateTimeFormat('en-US', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }
  const area = value.split('/')[0] ?? '';
  if (!CANONICAL_IANA_AREAS.has(area)) {
    return false;
  }
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions()
      .timeZone;
    return resolved === value;
  } catch {
    return false;
  }
}

/**
 * Normalizes and validates a single email address, rejecting control characters,
 * commas, consecutive dots, or multi-address strings (matching Postgres CHECK constraints).
 */
export function normalizeSingleEmail(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  if (CONTROL_CHAR_PATTERN.test(raw)) return null;
  const normalized = raw.trim().toLowerCase();
  if (
    normalized.length === 0 ||
    normalized.length > 254 ||
    normalized.includes('..') ||
    !SINGLE_EMAIL_PATTERN.test(normalized)
  ) {
    return null;
  }
  if (!z.email().safeParse(normalized).success) {
    return null;
  }
  return normalized;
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
  if (
    candidate.length === 0 ||
    candidate.length > 253 ||
    candidate.includes('://') ||
    candidate.includes('/') ||
    candidate.includes(':') ||
    IPV4_LITERAL_PATTERN.test(candidate)
  ) {
    return null;
  }
  if (
    !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(candidate)
  ) {
    return null;
  }
  return candidate;
}

/**
 * Strict validator for persisted `site_origins.origin` rows: lowercase `https://<fqdn>`
 * with no port, credentials, query, fragment, path, or IPv4 literal.
 */
export function normalizeSiteOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 261) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.port !== '' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    (parsed.pathname !== '' && parsed.pathname !== '/')
  ) {
    return null;
  }
  const hostname = normalizeHostname(parsed.hostname);
  if (!hostname) return null;
  const origin = `https://${hostname}`;
  return origin.length <= 261 ? origin : null;
}

function parseOriginList(envName: string, raw: string, allowHttp: boolean): string[] {
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  const normalizedOrigins: string[] = [];
  for (const entry of entries) {
    const normalized = normalizeOrigin(entry, { allowHttp });
    if (!normalized) {
      throw new Error(
        `Invalid origin "${entry}" in ${envName}. Expected ${allowHttp ? 'http(s)://' : 'https://'} origin.`,
      );
    }
    normalizedOrigins.push(normalized);
  }
  return normalizedOrigins;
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

  if (
    raw.NODE_ENV !== 'production' &&
    (raw.APP_ENV === 'staging' || raw.APP_ENV === 'production')
  ) {
    throw new Error(
      `Contradictory environment configuration: APP_ENV="${raw.APP_ENV}" requires NODE_ENV="production".`,
    );
  }

  if (
    raw.ALLOW_LIVE_DELIVERY &&
    (raw.NODE_ENV !== 'production' || effectiveAppEnv !== 'production')
  ) {
    throw new Error(
      'ALLOW_LIVE_DELIVERY=true is only permitted when NODE_ENV="production" and APP_ENV="production".',
    );
  }

  const isLocalDevOrTest =
    (raw.NODE_ENV === 'development' || raw.NODE_ENV === 'test') &&
    (raw.APP_ENV === undefined || raw.APP_ENV === 'development' || raw.APP_ENV === 'test') &&
    !raw.ALLOW_LIVE_DELIVERY &&
    !(source.DYNO && source.DYNO.trim().length > 0);

  const hasRemoteDb =
    !isLocalConnectionString(raw.DATABASE_URL) ||
    (raw.DATABASE_URL_UNPOOLED !== null && !isLocalConnectionString(raw.DATABASE_URL_UNPOOLED));

  if (
    (raw.DATABASE_SSL === 'disable' || raw.DATABASE_SSL === 'no-verify') &&
    (!isLocalDevOrTest || hasRemoteDb)
  ) {
    throw new Error(
      `Insecure DATABASE_SSL="${raw.DATABASE_SSL}" is only permitted for local PostgreSQL hosts in local development/test.`,
    );
  }

  // Fail fast on insecure URL sslmode/ssl/host query parameters and forbid unverified TLS outside local dev/test
  const resolvedPrimarySsl = resolvePgSsl(raw.DATABASE_URL, raw.DATABASE_SSL);
  const resolvedUnpooledSsl =
    raw.DATABASE_URL_UNPOOLED !== null
      ? resolvePgSsl(raw.DATABASE_URL_UNPOOLED, raw.DATABASE_SSL)
      : null;

  if (!isLocalDevOrTest && (resolvedPrimarySsl === false || resolvedUnpooledSsl === false)) {
    throw new Error(
      'Unencrypted PostgreSQL connections are forbidden outside local development/test.',
    );
  }

  let usedDevSecretFallback = false;
  let adminApiKey = raw.ADMIN_API_KEY?.trim() ?? '';
  let healthReadyToken = raw.HEALTH_READY_TOKEN?.trim() ?? '';
  let ipHashSalt = raw.IP_HASH_SALT?.trim() ?? '';
  const rawResendApiKey = raw.RESEND_API_KEY?.trim() ?? '';
  const rawTurnstileSecretKey = raw.TURNSTILE_SECRET_KEY?.trim() ?? '';
  const rawResendFromEmail = raw.RESEND_FROM_EMAIL?.trim() ?? '';

  const resendApiKey: string | null = rawResendApiKey.length > 0 ? rawResendApiKey : null;
  const turnstileSecretKey: string | null =
    rawTurnstileSecretKey.length > 0 ? rawTurnstileSecretKey : null;
  let resendFromEmail: string;

  // Refuse dev/placeholder/weak/reused secrets outside local dev/test OR whenever targeting any remote database
  if (!isLocalDevOrTest || hasRemoteDb) {
    assertStrongSecret('ADMIN_API_KEY', adminApiKey, 32);
    assertStrongSecret('HEALTH_READY_TOKEN', healthReadyToken, 32);
    assertStrongSecret('IP_HASH_SALT', ipHashSalt, 16);
    assertStrongSecret('RESEND_API_KEY', rawResendApiKey, 16);
    assertStrongSecret('TURNSTILE_SECRET_KEY', rawTurnstileSecretKey, 16);

    const normalizedFrom = normalizeSingleEmail(rawResendFromEmail);
    if (!normalizedFrom) {
      throw new Error(
        'RESEND_FROM_EMAIL must be a valid single email address outside local development/test.',
      );
    }
    resendFromEmail = normalizedFrom;

    if (healthReadyToken === adminApiKey) {
      throw new Error(
        'HEALTH_READY_TOKEN must be distinct from ADMIN_API_KEY outside local development/test.',
      );
    }

    if (ipHashSalt === adminApiKey || ipHashSalt === healthReadyToken) {
      throw new Error(
        'IP_HASH_SALT must be distinct from ADMIN_API_KEY and HEALTH_READY_TOKEN outside local development/test.',
      );
    }

    const secretPairs: ReadonlyArray<[string, string]> = [
      ['ADMIN_API_KEY', adminApiKey],
      ['HEALTH_READY_TOKEN', healthReadyToken],
      ['IP_HASH_SALT', ipHashSalt],
      ['RESEND_API_KEY', rawResendApiKey],
      ['TURNSTILE_SECRET_KEY', rawTurnstileSecretKey],
    ];
    for (let i = 0; i < secretPairs.length; i += 1) {
      for (let j = i + 1; j < secretPairs.length; j += 1) {
        if (secretPairs[i]![1] === secretPairs[j]![1]) {
          throw new Error(
            `${secretPairs[j]![0]} must be distinct from ${secretPairs[i]![0]} outside local development/test.`,
          );
        }
      }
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
    if (rawResendFromEmail.length === 0) {
      resendFromEmail = 'notifications@example.test';
    } else {
      const normalizedFrom = normalizeSingleEmail(rawResendFromEmail);
      if (!normalizedFrom) {
        throw new Error('Invalid RESEND_FROM_EMAIL address.');
      }
      resendFromEmail = normalizedFrom;
    }
  }

  if (!isLocalDevOrTest && raw.EXTRA_ALLOWED_ORIGINS.trim().length > 0) {
    throw new Error(
      'EXTRA_ALLOWED_ORIGINS is only permitted in local development/test environments.',
    );
  }

  const extraAllowedOrigins = isLocalDevOrTest
    ? parseOriginList('EXTRA_ALLOWED_ORIGINS', raw.EXTRA_ALLOWED_ORIGINS, true)
    : [];
  const adminAllowedOrigins = parseOriginList(
    'ADMIN_ALLOWED_ORIGINS',
    raw.ADMIN_ALLOWED_ORIGINS,
    isLocalDevOrTest,
  );
  const defaultLogLevel = raw.NODE_ENV === 'test' && isLocalDevOrTest ? 'silent' : 'info';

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
    resendApiKey,
    resendFromEmail,
    resendFromName: raw.RESEND_FROM_NAME,
    turnstileSecretKey,
    turnstileExpectedAction: raw.TURNSTILE_EXPECTED_ACTION,
    demoEmailGlobalDailyLimit: raw.DEMO_EMAIL_GLOBAL_DAILY_LIMIT,
    submissionDedupWindowMs: raw.SUBMISSION_DEDUP_WINDOW_MS,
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
