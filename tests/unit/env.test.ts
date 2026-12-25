import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PUBLISHED_PLACEHOLDER_SECRETS,
  isValidIanaTimeZone,
  normalizeHostname,
  normalizeOrigin,
  parseEnv,
} from '../../src/lib/env.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

const LOCAL_DB_URL = 'postgresql://postgres:postgres@localhost:5433/backend_dev';
const REMOTE_NEON_URL =
  'postgresql://neondb_owner:secret@ep-frosty-smoke-12345-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require';
const REMOTE_NEON_UNPOOLED =
  'postgresql://neondb_owner:secret@ep-frosty-smoke-12345.us-east-1.aws.neon.tech/neondb?sslmode=require';

const STRONG_ADMIN_KEY = 'K8mP2xQ9vL4nR7tW3yZ6bC1dF5gH8jM0pN4qS7uV';
const STRONG_HEALTH_TOKEN = 'R3vN8pL2kM6xQ1wZ9cB4fG7hJ0sT5yD2eU8aK6mP';
const STRONG_IP_SALT = 'X9qM4vL7pK2wN5zR8bT1cF6g';

function buildProdEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    APP_ENV: 'production',
    DATABASE_URL: REMOTE_NEON_URL,
    DATABASE_URL_UNPOOLED: REMOTE_NEON_UNPOOLED,
    DATABASE_SSL: 'auto',
    ADMIN_API_KEY: STRONG_ADMIN_KEY,
    HEALTH_READY_TOKEN: STRONG_HEALTH_TOKEN,
    IP_HASH_SALT: STRONG_IP_SALT,
    ALLOW_LIVE_DELIVERY: 'false',
    ...overrides,
  };
}

function parseDotenvExample(): Record<string, string> {
  const raw = fs.readFileSync(path.join(REPO_ROOT, '.env.example'), 'utf8');
  const entries: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) continue;
    entries[trimmed.slice(0, eqIndex).trim()] = trimmed.slice(eqIndex + 1).trim();
  }
  return entries;
}

describe('parseEnv', () => {
  describe('local development and test defaults', () => {
    it('populates distinct development fallback secrets when unset in local development', () => {
      const env = parseEnv({
        NODE_ENV: 'development',
        DATABASE_URL: LOCAL_DB_URL,
      });

      expect(env.isLocalDevOrTest).toBe(true);
      expect(env.usedDevSecretFallback).toBe(true);
      expect(env.appEnv).toBe('development');
      expect(env.logLevel).toBe('info');
      expect(env.adminApiKey.length).toBeGreaterThanOrEqual(32);
      expect(env.healthReadyToken.length).toBeGreaterThanOrEqual(32);
      expect(env.healthReadyToken).not.toBe(env.adminApiKey);
      expect(env.ipHashSalt.length).toBeGreaterThanOrEqual(16);
      expect(env.allowLiveDelivery).toBe(false);
      expect(env.rateLimitPublicMax).toBe(10);
      expect(env.rateLimitAdminMax).toBe(60);
      expect(env.rateLimitWindowMs).toBe(60_000);
    });

    it('defaults logLevel to silent in test and allows EXTRA_ALLOWED_ORIGINS locally', () => {
      const env = parseEnv({
        NODE_ENV: 'test',
        DATABASE_URL: LOCAL_DB_URL,
        DATABASE_SSL: 'disable',
        EXTRA_ALLOWED_ORIGINS: 'http://localhost:4321, http://127.0.0.1:4321',
      });

      expect(env.isLocalDevOrTest).toBe(true);
      expect(env.logLevel).toBe('silent');
      expect(env.databaseSsl).toBe('disable');
      expect(env.extraAllowedOrigins).toEqual(['http://localhost:4321', 'http://127.0.0.1:4321']);
    });

    it('does NOT fall back HEALTH_READY_TOKEN to ADMIN_API_KEY when only ADMIN_API_KEY is set', () => {
      const env = parseEnv({
        NODE_ENV: 'development',
        DATABASE_URL: LOCAL_DB_URL,
        ADMIN_API_KEY: STRONG_ADMIN_KEY,
      });

      expect(env.adminApiKey).toBe(STRONG_ADMIN_KEY);
      expect(env.healthReadyToken).not.toBe(STRONG_ADMIN_KEY);
      expect(env.usedDevSecretFallback).toBe(true);
    });
  });

  describe('strict validation outside local dev/test', () => {
    it('accepts valid high-entropy distinct secrets in production', () => {
      const env = parseEnv(buildProdEnv({ ALLOW_LIVE_DELIVERY: 'true' }));

      expect(env.isLocalDevOrTest).toBe(false);
      expect(env.usedDevSecretFallback).toBe(false);
      expect(env.allowLiveDelivery).toBe(true);
      expect(env.extraAllowedOrigins).toEqual([]);
    });

    it('enforces strict checks when APP_ENV=staging even if NODE_ENV=development', () => {
      expect(() =>
        parseEnv({
          NODE_ENV: 'development',
          APP_ENV: 'staging',
          DATABASE_URL: REMOTE_NEON_URL,
        }),
      ).toThrow(/ADMIN_API_KEY/);

      const env = parseEnv({
        NODE_ENV: 'development',
        APP_ENV: 'staging',
        DATABASE_URL: REMOTE_NEON_URL,
        ADMIN_API_KEY: STRONG_ADMIN_KEY,
        HEALTH_READY_TOKEN: STRONG_HEALTH_TOKEN,
        IP_HASH_SALT: STRONG_IP_SALT,
      });
      expect(env.isLocalDevOrTest).toBe(false);
      expect(env.appEnv).toBe('staging');
    });

    it('enforces strict checks when ALLOW_LIVE_DELIVERY=true even if NODE_ENV=development', () => {
      expect(() =>
        parseEnv({
          NODE_ENV: 'development',
          DATABASE_URL: REMOTE_NEON_URL,
          ALLOW_LIVE_DELIVERY: 'true',
        }),
      ).toThrow(/ADMIN_API_KEY/);
    });

    it('enforces strict checks when DYNO is set (Heroku) even if NODE_ENV=development', () => {
      expect(() =>
        parseEnv({
          NODE_ENV: 'development',
          DYNO: 'web.1',
          DATABASE_URL: REMOTE_NEON_URL,
        }),
      ).toThrow(/ADMIN_API_KEY/);
    });

    it('rejects missing or short secrets outside local dev/test', () => {
      expect(() => parseEnv(buildProdEnv({ ADMIN_API_KEY: '' }))).toThrow(/ADMIN_API_KEY/);
      expect(() =>
        parseEnv(buildProdEnv({ ADMIN_API_KEY: 'Ab3dEf7hIj1kLm5nOp9qRs2tUv6wXy' })),
      ).toThrow(/ADMIN_API_KEY/);
      expect(() => parseEnv(buildProdEnv({ HEALTH_READY_TOKEN: '' }))).toThrow(
        /HEALTH_READY_TOKEN/,
      );
      expect(() =>
        parseEnv(buildProdEnv({ HEALTH_READY_TOKEN: 'Ab3dEf7hIj1kLm5nOp9qRs2tUv6wXy' })),
      ).toThrow(/HEALTH_READY_TOKEN/);
      expect(() => parseEnv(buildProdEnv({ IP_HASH_SALT: '' }))).toThrow(/IP_HASH_SALT/);
      expect(() => parseEnv(buildProdEnv({ IP_HASH_SALT: 'A1b2C3d4E5f6G7h' }))).toThrow(
        /IP_HASH_SALT/,
      );
    });

    it('rejects low-entropy secrets (< 10 distinct characters) without leaking secret values', () => {
      const lowEntropy32 = 'a1b2a1b2a1b2a1b2a1b2a1b2a1b2a1b2';
      const lowEntropy16 = 'zzzzzzzzzzzzzzzz';

      for (const [key, value] of [
        ['ADMIN_API_KEY', lowEntropy32],
        ['HEALTH_READY_TOKEN', lowEntropy32],
        ['IP_HASH_SALT', lowEntropy16],
      ] as const) {
        let caught: Error | null = null;
        try {
          parseEnv(buildProdEnv({ [key]: value }));
        } catch (err) {
          caught = err as Error;
        }
        expect(caught).not.toBeNull();
        expect(caught?.message).toMatch(/entropy/i);
        expect(caught?.message).not.toContain(value);
      }
    });

    it('rejects HEALTH_READY_TOKEN === ADMIN_API_KEY outside local dev/test', () => {
      expect(() =>
        parseEnv(
          buildProdEnv({
            ADMIN_API_KEY: STRONG_ADMIN_KEY,
            HEALTH_READY_TOKEN: STRONG_ADMIN_KEY,
          }),
        ),
      ).toThrow(/HEALTH_READY_TOKEN must be distinct from ADMIN_API_KEY/);
    });

    it('rejects EVERY secret value published in .env.example outside local dev/test', () => {
      const exampleEnv = parseDotenvExample();
      const exampleAdminKey = exampleEnv.ADMIN_API_KEY ?? '';
      const exampleHealthToken = exampleEnv.HEALTH_READY_TOKEN ?? '';
      const exampleIpSalt = exampleEnv.IP_HASH_SALT ?? '';

      expect(exampleAdminKey.length).toBeGreaterThanOrEqual(32);
      expect(exampleHealthToken.length).toBeGreaterThanOrEqual(32);
      expect(exampleIpSalt.length).toBeGreaterThanOrEqual(16);

      expect(PUBLISHED_PLACEHOLDER_SECRETS.has(exampleAdminKey.toLowerCase())).toBe(true);
      expect(PUBLISHED_PLACEHOLDER_SECRETS.has(exampleHealthToken.toLowerCase())).toBe(true);
      expect(PUBLISHED_PLACEHOLDER_SECRETS.has(exampleIpSalt.toLowerCase())).toBe(true);

      for (const [field, value] of [
        ['ADMIN_API_KEY', exampleAdminKey],
        ['HEALTH_READY_TOKEN', exampleHealthToken],
        ['IP_HASH_SALT', exampleIpSalt],
      ] as const) {
        let caught: Error | null = null;
        try {
          parseEnv(buildProdEnv({ [field]: value }));
        } catch (err) {
          caught = err as Error;
        }
        expect(caught).not.toBeNull();
        expect(caught?.message).toContain(field);
        expect(caught?.message).not.toContain(value);
      }
    });

    it('rejects ALL legacy, fallback, CI, and pattern-matched placeholder secrets without leaking them', () => {
      const legacyAndPatternSecrets = [
        ...PUBLISHED_PLACEHOLDER_SECRETS,
        'my-super-secret-change-me-0123456789xyz',
        'token-do_not_use-in-real-env-1234567890ab',
        'not-a-real-placeholder-token-1234567890ab',
        'something-example_secret-here-1234567890a',
        'please-replace-me-before-deploy-123456789',
        'dev_K8mP2xQ9vL4nR7tW3yZ6bC1dF5gH8jM0p',
        'test-K8mP2xQ9vL4nR7tW3yZ6bC1dF5gH8jM0',
        'ci_K8mP2xQ9vL4nR7tW3yZ6bC1dF5gH8jM0pN',
        'local-K8mP2xQ9vL4nR7tW3yZ6bC1dF5gH8jM',
        'dummy_K8mP2xQ9vL4nR7tW3yZ6bC1dF5gH8jM',
        'sample-K8mP2xQ9vL4nR7tW3yZ6bC1dF5gH8j',
        'default_K8mP2xQ9vL4nR7tW3yZ6bC1dF5gH8',
      ];

      for (const secret of legacyAndPatternSecrets) {
        const paddedForAdmin = secret.length >= 32 ? secret : `${secret}-pad-1234567890abcdef`;
        let caught: Error | null = null;
        try {
          parseEnv(buildProdEnv({ ADMIN_API_KEY: paddedForAdmin }));
        } catch (err) {
          caught = err as Error;
        }
        expect(caught, `Expected placeholder secret to be rejected`).not.toBeNull();
        expect(caught?.message).not.toContain(secret);
      }
    });
  });

  describe('contradictory configurations & origin/SSL hardening', () => {
    it('rejects contradictory NODE_ENV=production with APP_ENV=development or APP_ENV=test', () => {
      expect(() => parseEnv(buildProdEnv({ APP_ENV: 'development' }))).toThrow(/Contradictory/);
      expect(() => parseEnv(buildProdEnv({ APP_ENV: 'test' }))).toThrow(/Contradictory/);
    });

    it('rejects ALLOW_LIVE_DELIVERY=true when APP_ENV=staging', () => {
      expect(() =>
        parseEnv(buildProdEnv({ APP_ENV: 'staging', ALLOW_LIVE_DELIVERY: 'true' })),
      ).toThrow(/ALLOW_LIVE_DELIVERY/);
      expect(() =>
        parseEnv(
          buildProdEnv({
            NODE_ENV: 'development',
            APP_ENV: 'staging',
            ALLOW_LIVE_DELIVERY: 'true',
          }),
        ),
      ).toThrow(/ALLOW_LIVE_DELIVERY/);
    });

    it('rejects EXTRA_ALLOWED_ORIGINS outside local dev/test', () => {
      expect(() =>
        parseEnv(buildProdEnv({ EXTRA_ALLOWED_ORIGINS: 'https://preview.example.com' })),
      ).toThrow(/EXTRA_ALLOWED_ORIGINS/);

      expect(() =>
        parseEnv(
          buildProdEnv({
            NODE_ENV: 'development',
            APP_ENV: 'staging',
            EXTRA_ALLOWED_ORIGINS: 'http://localhost:4321',
          }),
        ),
      ).toThrow(/EXTRA_ALLOWED_ORIGINS/);

      expect(() =>
        parseEnv(
          buildProdEnv({
            NODE_ENV: 'development',
            APP_ENV: 'development',
            DYNO: 'web.1',
            EXTRA_ALLOWED_ORIGINS: 'http://localhost:4321',
          }),
        ),
      ).toThrow(/EXTRA_ALLOWED_ORIGINS/);
    });

    it('filters plain http:// from ADMIN_ALLOWED_ORIGINS outside local dev/test', () => {
      const env = parseEnv(
        buildProdEnv({
          ADMIN_ALLOWED_ORIGINS: 'http://admin.example.com, https://admin.example.com',
        }),
      );
      expect(env.adminAllowedOrigins).toEqual(['https://admin.example.com']);
    });

    it('rejects insecure DATABASE_SSL on remote hosts or outside local dev/test', () => {
      // Remote host even in local dev
      expect(() =>
        parseEnv({
          NODE_ENV: 'development',
          DATABASE_URL: REMOTE_NEON_URL,
          DATABASE_SSL: 'disable',
        }),
      ).toThrow(/DATABASE_SSL/);

      expect(() =>
        parseEnv({
          NODE_ENV: 'development',
          DATABASE_URL: REMOTE_NEON_URL,
          DATABASE_SSL: 'no-verify',
        }),
      ).toThrow(/DATABASE_SSL/);

      // Local primary DB + remote unpooled DB with disable
      expect(() =>
        parseEnv({
          NODE_ENV: 'development',
          DATABASE_URL: LOCAL_DB_URL,
          DATABASE_URL_UNPOOLED: REMOTE_NEON_UNPOOLED,
          DATABASE_SSL: 'disable',
        }),
      ).toThrow(/DATABASE_SSL/);

      // Local DB outside local dev/test (production)
      expect(() =>
        parseEnv(
          buildProdEnv({
            DATABASE_URL: LOCAL_DB_URL,
            DATABASE_URL_UNPOOLED: LOCAL_DB_URL,
            DATABASE_SSL: 'disable',
          }),
        ),
      ).toThrow(/DATABASE_SSL/);

      // Remote URL with insecure ?sslmode=disable even with DATABASE_SSL=auto
      expect(() =>
        parseEnv({
          NODE_ENV: 'development',
          DATABASE_URL:
            'postgresql://neondb_owner:secret@ep-frosty.us-east-1.aws.neon.tech/neondb?sslmode=disable',
          DATABASE_SSL: 'auto',
        }),
      ).toThrow(/sslmode="disable"/);
    });
  });

  describe('helpers', () => {
    it('validates IANA time zones accurately via Intl.supportedValuesOf', () => {
      expect(isValidIanaTimeZone('UTC')).toBe(true);
      expect(isValidIanaTimeZone('Asia/Karachi')).toBe(true);
      expect(isValidIanaTimeZone('America/New_York')).toBe(true);
      expect(isValidIanaTimeZone('Europe/London')).toBe(true);

      expect(isValidIanaTimeZone('Invalid/Zone')).toBe(false);
      expect(isValidIanaTimeZone('CST')).toBe(false);
      expect(isValidIanaTimeZone('')).toBe(false);
      expect(isValidIanaTimeZone(' UTC ')).toBe(false);
    });

    it('normalizes origins and hostnames cleanly', () => {
      expect(normalizeOrigin('HTTPS://Example.COM/path?x=1')).toBe('https://example.com');
      expect(normalizeOrigin('http://localhost:4321/foo', { allowHttp: true })).toBe(
        'http://localhost:4321',
      );
      expect(normalizeOrigin('http://localhost:4321', { allowHttp: false })).toBeNull();
      expect(normalizeOrigin('javascript:alert(1)')).toBeNull();

      expect(normalizeHostname('Example.COM.')).toBe('example.com');
      expect(normalizeHostname('https://example.com')).toBeNull();
      expect(normalizeHostname('example.com:8080')).toBeNull();
    });
  });
});
