import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';
import type { DatabaseSslMode } from '../db/client.js';
import { buildKeyring, type SecretKeyring } from './crypto.js';
import { isValidDiscordWebhookUrl } from './webhook-url.js';

const DEV_ADMIN_API_KEY_FALLBACK = 'dev-only-admin-key-do-not-use-in-production-32ch';
const DEV_IP_HASH_SALT_FALLBACK = 'dev-only-ip-hash-salt-do-not-use-prod';
// Deterministic 32-byte dev/test key (NEVER permitted when NODE_ENV=production)
const DEV_ENCRYPTION_KEY_FALLBACK =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const optionalDiscordUrlSchema = z
  .string()
  .optional()
  .transform((v) => {
    const trimmed = v?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : null;
  })
  .refine(
    (v) => v === null || isValidDiscordWebhookUrl(v),
    'Must be a valid https://discord.com/api/webhooks/<id>/<token> URL',
  );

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
  APP_ENV: z.enum(['development', 'test', 'staging', 'production']).optional(),
  HOST: z.string().trim().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).optional(),
  DATABASE_URL: z.string().trim().min(1, 'DATABASE_URL is required'),
  DATABASE_URL_UNPOOLED: z
    .string()
    .optional()
    .transform((v) => (v && v.trim().length > 0 ? v.trim() : null)),
  DATABASE_SSL: z.enum(['auto', 'require', 'no-verify', 'disable']).default('auto'),
  ADMIN_API_KEY: z.string().optional(),
  IP_HASH_SALT: z.string().optional(),
  SECRETS_ENCRYPTION_KEY: z.string().optional(),
  SECRETS_ENCRYPTION_KEY_VERSION: z.coerce.number().int().min(1).max(32767).default(1),
  SECRETS_ENCRYPTION_PREVIOUS_KEYS: z.string().optional(),
  // Environment kill switch: ONLY Heroku Production should set ALLOW_LIVE_DELIVERY=true.
  // Staging, dev, and Neon preview branches default to false so cloned rows never alert real clients.
  ALLOW_LIVE_DELIVERY: booleanFlagSchema,
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(1),
  EXTRA_ALLOWED_ORIGINS: z.string().optional().default(''),
  ADMIN_ALLOWED_ORIGINS: z.string().optional().default(''),
  DISCORD_SANDBOX_WEBHOOK_URL: optionalDiscordUrlSchema,
  DISCORD_INTERNAL_AUDIT_WEBHOOK_URL: optionalDiscordUrlSchema,
  RATE_LIMIT_LEADS_MAX: z.coerce.number().int().min(1).max(1000).default(10),
  RATE_LIMIT_ADMIN_MAX: z.coerce.number().int().min(1).max(1000).default(60),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
});

export interface AppEnv {
  nodeEnv: 'development' | 'test' | 'production';
  appEnv: 'development' | 'test' | 'staging' | 'production';
  host: string;
  port: number;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  databaseUrl: string;
  databaseUrlUnpooled: string | null;
  databaseSsl: DatabaseSslMode;
  adminApiKey: string;
  ipHashSalt: string;
  secretsKeyring: SecretKeyring;
  allowLiveDelivery: boolean;
  trustProxyHops: number;
  extraAllowedOrigins: string[];
  adminAllowedOrigins: string[];
  discordSandboxWebhookUrl: string | null;
  discordInternalAuditWebhookUrl: string | null;
  rateLimitLeadsMax: number;
  rateLimitAdminMax: number;
  rateLimitWindowMs: number;
  usedDevSecretFallback: boolean;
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

export function parseEnv(source: NodeJS.ProcessEnv): AppEnv {
  const parsed = rawEnvSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  const raw = parsed.data;
  const isProd = raw.NODE_ENV === 'production';

  let usedDevSecretFallback = false;
  let adminApiKey = raw.ADMIN_API_KEY?.trim() ?? '';
  let ipHashSalt = raw.IP_HASH_SALT?.trim() ?? '';
  let encryptionKeyRaw = raw.SECRETS_ENCRYPTION_KEY?.trim() ?? '';

  if (isProd) {
    if (adminApiKey.length < 32) {
      throw new Error('ADMIN_API_KEY must be set and at least 32 characters in production.');
    }
    if (ipHashSalt.length < 16) {
      throw new Error('IP_HASH_SALT must be set and at least 16 characters in production.');
    }
    if (encryptionKeyRaw.length === 0) {
      throw new Error('SECRETS_ENCRYPTION_KEY must be set (32 bytes hex/base64) in production.');
    }
  } else {
    if (adminApiKey.length === 0) {
      adminApiKey = DEV_ADMIN_API_KEY_FALLBACK;
      usedDevSecretFallback = true;
    }
    if (ipHashSalt.length === 0) {
      ipHashSalt = DEV_IP_HASH_SALT_FALLBACK;
      usedDevSecretFallback = true;
    }
    if (encryptionKeyRaw.length === 0) {
      encryptionKeyRaw = DEV_ENCRYPTION_KEY_FALLBACK;
      usedDevSecretFallback = true;
    }
  }

  let previousKeysRaw: Record<string, string> | undefined;
  if (
    raw.SECRETS_ENCRYPTION_PREVIOUS_KEYS &&
    raw.SECRETS_ENCRYPTION_PREVIOUS_KEYS.trim().length > 0
  ) {
    try {
      const parsedJson = JSON.parse(raw.SECRETS_ENCRYPTION_PREVIOUS_KEYS) as unknown;
      if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
        throw new Error('must be a JSON object mapping version numbers to keys');
      }
      previousKeysRaw = parsedJson as Record<string, string>;
    } catch (err) {
      throw new Error(
        `Invalid SECRETS_ENCRYPTION_PREVIOUS_KEYS: ${err instanceof Error ? err.message : 'invalid JSON'}`,
      );
    }
  }

  const secretsKeyring = buildKeyring({
    activeVersion: raw.SECRETS_ENCRYPTION_KEY_VERSION,
    activeKeyRaw: encryptionKeyRaw,
    previousKeysRaw,
  });

  // In production, disallow plain http:// origins completely
  const extraAllowedOrigins = parseOriginList(raw.EXTRA_ALLOWED_ORIGINS, !isProd);
  const adminAllowedOrigins = parseOriginList(raw.ADMIN_ALLOWED_ORIGINS, !isProd);
  const defaultLogLevel = raw.NODE_ENV === 'test' ? 'silent' : 'info';

  return {
    nodeEnv: raw.NODE_ENV,
    appEnv: raw.APP_ENV ?? raw.NODE_ENV,
    host: raw.HOST,
    port: raw.PORT,
    logLevel: raw.LOG_LEVEL ?? defaultLogLevel,
    databaseUrl: raw.DATABASE_URL,
    databaseUrlUnpooled: raw.DATABASE_URL_UNPOOLED,
    databaseSsl: raw.DATABASE_SSL,
    adminApiKey,
    ipHashSalt,
    secretsKeyring,
    allowLiveDelivery: raw.ALLOW_LIVE_DELIVERY,
    trustProxyHops: raw.TRUST_PROXY_HOPS,
    extraAllowedOrigins,
    adminAllowedOrigins,
    discordSandboxWebhookUrl: raw.DISCORD_SANDBOX_WEBHOOK_URL,
    discordInternalAuditWebhookUrl: raw.DISCORD_INTERNAL_AUDIT_WEBHOOK_URL,
    rateLimitLeadsMax: raw.RATE_LIMIT_LEADS_MAX,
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
