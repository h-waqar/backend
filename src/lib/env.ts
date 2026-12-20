import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';
import type { DatabaseSslMode } from '../db/client.js';
import { isValidDiscordWebhookUrl } from './webhook-url.js';

const DEV_ADMIN_API_KEY_FALLBACK = 'dev-only-admin-key-do-not-use-in-production-32ch';
const DEV_IP_HASH_SALT_FALLBACK = 'dev-only-ip-hash-salt-do-not-use-prod';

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

const rawEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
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
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(1),
  EXTRA_ALLOWED_ORIGINS: z.string().optional().default(''),
  DISCORD_SANDBOX_WEBHOOK_URL: optionalDiscordUrlSchema,
  DISCORD_INTERNAL_AUDIT_WEBHOOK_URL: optionalDiscordUrlSchema,
  RATE_LIMIT_LEADS_MAX: z.coerce.number().int().min(1).max(1000).default(10),
  RATE_LIMIT_ADMIN_MAX: z.coerce.number().int().min(1).max(1000).default(60),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
});

export interface AppEnv {
  nodeEnv: 'development' | 'test' | 'production';
  host: string;
  port: number;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  databaseUrl: string;
  databaseUrlUnpooled: string | null;
  databaseSsl: DatabaseSslMode;
  adminApiKey: string;
  ipHashSalt: string;
  trustProxyHops: number;
  extraAllowedOrigins: string[];
  discordSandboxWebhookUrl: string | null;
  discordInternalAuditWebhookUrl: string | null;
  rateLimitLeadsMax: number;
  rateLimitAdminMax: number;
  rateLimitWindowMs: number;
  usedDevSecretFallback: boolean;
}

export function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin.toLowerCase();
  } catch {
    return null;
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
  const isProd = raw.NODE_ENV === 'production';

  let usedDevSecretFallback = false;
  let adminApiKey = raw.ADMIN_API_KEY?.trim() ?? '';
  let ipHashSalt = raw.IP_HASH_SALT?.trim() ?? '';

  if (isProd) {
    if (adminApiKey.length < 32) {
      throw new Error('ADMIN_API_KEY must be set and at least 32 characters in production.');
    }
    if (ipHashSalt.length < 16) {
      throw new Error('IP_HASH_SALT must be set and at least 16 characters in production.');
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
  }

  const extraAllowedOrigins = raw.EXTRA_ALLOWED_ORIGINS.split(',')
    .map((entry) => normalizeOrigin(entry))
    .filter((origin): origin is string => origin !== null);

  const defaultLogLevel = raw.NODE_ENV === 'test' ? 'silent' : 'info';

  return {
    nodeEnv: raw.NODE_ENV,
    host: raw.HOST,
    port: raw.PORT,
    logLevel: raw.LOG_LEVEL ?? defaultLogLevel,
    databaseUrl: raw.DATABASE_URL,
    databaseUrlUnpooled: raw.DATABASE_URL_UNPOOLED,
    databaseSsl: raw.DATABASE_SSL,
    adminApiKey,
    ipHashSalt,
    trustProxyHops: raw.TRUST_PROXY_HOPS,
    extraAllowedOrigins,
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
