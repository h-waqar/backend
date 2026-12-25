import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PUBLISHED_PLACEHOLDER_SECRETS,
  isValidIanaTimeZone,
  normalizeHostname,
  normalizeOrigin,
  normalizeSingleEmail,
  normalizeSiteOrigin,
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
const STRONG_RESEND_KEY = 're_W4nM8pQ2vK9xL3tR6yZ1bC5dF7gH0jN2';
const STRONG_TURNSTILE_KEY = '0x4AAAAAAAbC9dEf2gHi5jKl8mNo1pQr4sTu7vWx';
const VALID_FROM_EMAIL = 'notifications@mail.example.com';

const CLOUDFLARE_TURNSTILE_TEST_SECRETS = [
  '1x0000000000000000000000000000000AA',
  '2x0000000000000000000000000000000AA',
  '3x0000000000000000000000000000000AA',
] as const;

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
    RESEND_API_KEY: STRONG_RESEND_KEY,
    RESEND_FROM_EMAIL: VALID_FROM_EMAIL,
    TURNSTILE_SECRET_KEY: STRONG_TURNSTILE_KEY,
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
    it('populates distinct development fallback secrets and Step 2 defaults when unset in local development', () => {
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
      expect(env.resendApiKey).toBeNull();
      expect(env.turnstileSecretKey).toBeNull();
      expect(env.resendFromEmail).toBe('notifications@example.test');
      expect(env.resendFromName).toBe('Site Notifications');
      expect(env.turnstileExpectedAction).toBe('form_submit');
      expect(env.demoEmailGlobalDailyLimit).toBe(25);
      expect(env.submissionDedupWindowMs).toBe(300_000);
      expect(env.allowLiveDelivery).toBe(false);
      expect(env.rateLimitPublicMax).toBe(10);
      expect(env.rateLimitAdminMax).toBe(60);
      expect(env.rateLimitWindowMs).toBe(60_000);
    });

    it('treats blank numeric, string, and host env vars as unset so defaults apply cleanly', () => {
      const env = parseEnv({
        NODE_ENV: 'development',
        DATABASE_URL: LOCAL_DB_URL,
        HOST: '   ',
        PORT: '',
        TRUST_PROXY_HOPS: '',
        RATE_LIMIT_PUBLIC_MAX: ' ',
        RATE_LIMIT_ADMIN_MAX: '',
        RATE_LIMIT_WINDOW_MS: '',
        RESEND_API_KEY: '   ',
        TURNSTILE_SECRET_KEY: '',
        RESEND_FROM_EMAIL: '  ',
        RESEND_FROM_NAME: '   ',
        TURNSTILE_EXPECTED_ACTION: '  ',
        DEMO_EMAIL_GLOBAL_DAILY_LIMIT: '   ',
        SUBMISSION_DEDUP_WINDOW_MS: '',
      });

      expect(env.host).toBe('0.0.0.0');
      expect(env.port).toBe(3001);
      expect(env.trustProxyHops).toBe(1);
      expect(env.rateLimitPublicMax).toBe(10);
      expect(env.rateLimitAdminMax).toBe(60);
      expect(env.rateLimitWindowMs).toBe(60_000);
      expect(env.resendApiKey).toBeNull();
      expect(env.turnstileSecretKey).toBeNull();
      expect(env.resendFromEmail).toBe('notifications@example.test');
      expect(env.resendFromName).toBe('Site Notifications');
      expect(env.turnstileExpectedAction).toBe('form_submit');
      expect(env.demoEmailGlobalDailyLimit).toBe(25);
      expect(env.submissionDedupWindowMs).toBe(300_000);

      const explicitZero = parseEnv({
        NODE_ENV: 'development',
        DATABASE_URL: LOCAL_DB_URL,
        TRUST_PROXY_HOPS: '0',
        SUBMISSION_DEDUP_WINDOW_MS: '0',
      });
      expect(explicitZero.trustProxyHops).toBe(0);
      expect(explicitZero.submissionDedupWindowMs).toBe(0);
    });

    it('defaults logLevel to silent in test and allows EXTRA_ALLOWED_ORIGINS and optional Step 2 keys locally', () => {
      const env = parseEnv({
        NODE_ENV: 'test',
        DATABASE_URL: LOCAL_DB_URL,
        DATABASE_SSL: 'disable',
        EXTRA_ALLOWED_ORIGINS: 'http://localhost:4321, http://127.0.0.1:4321',
        RESEND_FROM_EMAIL: '  Alerts@Local.Test  ',
        TURNSTILE_SECRET_KEY: CLOUDFLARE_TURNSTILE_TEST_SECRETS[0],
      });

      expect(env.isLocalDevOrTest).toBe(true);
      expect(env.logLevel).toBe('silent');
      expect(env.databaseSsl).toBe('disable');
      expect(env.extraAllowedOrigins).toEqual(['http://localhost:4321', 'http://127.0.0.1:4321']);
      expect(env.resendApiKey).toBeNull();
      expect(env.resendFromEmail).toBe('alerts@local.test');
      expect(env.turnstileSecretKey).toBe(CLOUDFLARE_TURNSTILE_TEST_SECRETS[0]);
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
    it('accepts valid high-entropy distinct secrets and Step 2 settings in production', () => {
      const env = parseEnv(
        buildProdEnv({
          ALLOW_LIVE_DELIVERY: 'true',
          RESEND_FROM_EMAIL: '  Notifications@Mail.Example.COM  ',
          RESEND_FROM_NAME: 'Apex Ceramic Studio',
          TURNSTILE_EXPECTED_ACTION: 'quote_submit-1',
          DEMO_EMAIL_GLOBAL_DAILY_LIMIT: '40',
          SUBMISSION_DEDUP_WINDOW_MS: '600000',
        }),
      );

      expect(env.isLocalDevOrTest).toBe(false);
      expect(env.usedDevSecretFallback).toBe(false);
      expect(env.allowLiveDelivery).toBe(true);
      expect(env.resendApiKey).toBe(STRONG_RESEND_KEY);
      expect(env.resendFromEmail).toBe('notifications@mail.example.com');
      expect(env.resendFromName).toBe('Apex Ceramic Studio');
      expect(env.turnstileSecretKey).toBe(STRONG_TURNSTILE_KEY);
      expect(env.turnstileExpectedAction).toBe('quote_submit-1');
      expect(env.demoEmailGlobalDailyLimit).toBe(40);
      expect(env.submissionDedupWindowMs).toBe(600_000);
      expect(env.extraAllowedOrigins).toEqual([]);
    });

    it('enforces strict checks when APP_ENV=staging (requires NODE_ENV=production)', () => {
      expect(() =>
        parseEnv({
          NODE_ENV: 'production',
          APP_ENV: 'staging',
          DATABASE_URL: REMOTE_NEON_URL,
        }),
      ).toThrow(/ADMIN_API_KEY/);

      const env = parseEnv({
        NODE_ENV: 'production',
        APP_ENV: 'staging',
        DATABASE_URL: REMOTE_NEON_URL,
        ADMIN_API_KEY: STRONG_ADMIN_KEY,
        HEALTH_READY_TOKEN: STRONG_HEALTH_TOKEN,
        IP_HASH_SALT: STRONG_IP_SALT,
        RESEND_API_KEY: STRONG_RESEND_KEY,
        RESEND_FROM_EMAIL: VALID_FROM_EMAIL,
        TURNSTILE_SECRET_KEY: STRONG_TURNSTILE_KEY,
      });
      expect(env.isLocalDevOrTest).toBe(false);
      expect(env.appEnv).toBe('staging');
      expect(env.allowLiveDelivery).toBe(false);
    });

    it('rejects ALLOW_LIVE_DELIVERY=true outside production even with strong secrets', () => {
      for (const overrides of [
        { NODE_ENV: 'development', APP_ENV: 'development' },
        { NODE_ENV: 'test', APP_ENV: 'test' },
        { NODE_ENV: 'production', APP_ENV: 'staging' },
      ]) {
        expect(() =>
          parseEnv({
            DATABASE_URL: REMOTE_NEON_URL,
            ADMIN_API_KEY: STRONG_ADMIN_KEY,
            HEALTH_READY_TOKEN: STRONG_HEALTH_TOKEN,
            IP_HASH_SALT: STRONG_IP_SALT,
            RESEND_API_KEY: STRONG_RESEND_KEY,
            RESEND_FROM_EMAIL: VALID_FROM_EMAIL,
            TURNSTILE_SECRET_KEY: STRONG_TURNSTILE_KEY,
            ALLOW_LIVE_DELIVERY: 'true',
            ...overrides,
          }),
        ).toThrow(/ALLOW_LIVE_DELIVERY/);
      }
    });

    it('rejects invalid boolean strings for ALLOW_LIVE_DELIVERY', () => {
      for (const bad of ['yes', '1', '0', 'no', 'tru', 'FALSEY']) {
        expect(() =>
          parseEnv({
            NODE_ENV: 'development',
            DATABASE_URL: LOCAL_DB_URL,
            ALLOW_LIVE_DELIVERY: bad,
          }),
        ).toThrow(/ALLOW_LIVE_DELIVERY/);
      }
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

    it('refuses dev fallback and missing/placeholder secrets whenever DATABASE_URL or DATABASE_URL_UNPOOLED is remote even without DYNO', () => {
      expect(() =>
        parseEnv({
          NODE_ENV: 'development',
          DATABASE_URL: REMOTE_NEON_URL,
        }),
      ).toThrow(/ADMIN_API_KEY/);

      expect(() =>
        parseEnv({
          DATABASE_URL: REMOTE_NEON_URL,
          ADMIN_API_KEY: 'dev-admin-key-change-me-in-production-32chars',
          HEALTH_READY_TOKEN: STRONG_HEALTH_TOKEN,
          IP_HASH_SALT: STRONG_IP_SALT,
          RESEND_API_KEY: STRONG_RESEND_KEY,
          RESEND_FROM_EMAIL: VALID_FROM_EMAIL,
          TURNSTILE_SECRET_KEY: STRONG_TURNSTILE_KEY,
        }),
      ).toThrow(/ADMIN_API_KEY/);

      // Remote DB in local dev still requires RESEND_API_KEY, TURNSTILE_SECRET_KEY, and RESEND_FROM_EMAIL
      expect(() =>
        parseEnv({
          NODE_ENV: 'development',
          DATABASE_URL: REMOTE_NEON_URL,
          ADMIN_API_KEY: STRONG_ADMIN_KEY,
          HEALTH_READY_TOKEN: STRONG_HEALTH_TOKEN,
          IP_HASH_SALT: STRONG_IP_SALT,
          RESEND_FROM_EMAIL: VALID_FROM_EMAIL,
          TURNSTILE_SECRET_KEY: STRONG_TURNSTILE_KEY,
        }),
      ).toThrow(/RESEND_API_KEY/);

      expect(() =>
        parseEnv({
          NODE_ENV: 'development',
          DATABASE_URL: LOCAL_DB_URL,
          DATABASE_URL_UNPOOLED: REMOTE_NEON_UNPOOLED,
          ADMIN_API_KEY: STRONG_ADMIN_KEY,
          HEALTH_READY_TOKEN: STRONG_HEALTH_TOKEN,
          IP_HASH_SALT: STRONG_IP_SALT,
          RESEND_API_KEY: STRONG_RESEND_KEY,
          RESEND_FROM_EMAIL: VALID_FROM_EMAIL,
        }),
      ).toThrow(/TURNSTILE_SECRET_KEY/);

      // Valid strong distinct secrets still work against a remote DB in local dev
      const valid = parseEnv({
        NODE_ENV: 'development',
        DATABASE_URL: REMOTE_NEON_URL,
        ADMIN_API_KEY: STRONG_ADMIN_KEY,
        HEALTH_READY_TOKEN: STRONG_HEALTH_TOKEN,
        IP_HASH_SALT: STRONG_IP_SALT,
        RESEND_API_KEY: STRONG_RESEND_KEY,
        RESEND_FROM_EMAIL: VALID_FROM_EMAIL,
        TURNSTILE_SECRET_KEY: STRONG_TURNSTILE_KEY,
      });
      expect(valid.usedDevSecretFallback).toBe(false);
      expect(valid.resendApiKey).toBe(STRONG_RESEND_KEY);
      expect(valid.turnstileSecretKey).toBe(STRONG_TURNSTILE_KEY);
      expect(valid.resendFromEmail).toBe(VALID_FROM_EMAIL);
    });

    it('rejects missing or short secrets (including RESEND_API_KEY and TURNSTILE_SECRET_KEY) outside local dev/test', () => {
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
      expect(() => parseEnv(buildProdEnv({ RESEND_API_KEY: undefined }))).toThrow(/RESEND_API_KEY/);
      expect(() => parseEnv(buildProdEnv({ RESEND_API_KEY: '' }))).toThrow(/RESEND_API_KEY/);
      expect(() => parseEnv(buildProdEnv({ RESEND_API_KEY: 're_A1b2C3d4E5f6' }))).toThrow(
        /RESEND_API_KEY/,
      );
      expect(() => parseEnv(buildProdEnv({ TURNSTILE_SECRET_KEY: undefined }))).toThrow(
        /TURNSTILE_SECRET_KEY/,
      );
      expect(() => parseEnv(buildProdEnv({ TURNSTILE_SECRET_KEY: '' }))).toThrow(
        /TURNSTILE_SECRET_KEY/,
      );
      expect(() => parseEnv(buildProdEnv({ TURNSTILE_SECRET_KEY: '0x4A1b2C3d4E5f6' }))).toThrow(
        /TURNSTILE_SECRET_KEY/,
      );
    });

    it('rejects low-entropy secrets (< 10 distinct characters) across all 5 secrets without leaking secret values', () => {
      const lowEntropy32 = 'a1b2a1b2a1b2a1b2a1b2a1b2a1b2a1b2';
      const lowEntropy16 = 'zzzzzzzzzzzzzzzz';

      for (const [key, value] of [
        ['ADMIN_API_KEY', lowEntropy32],
        ['HEALTH_READY_TOKEN', lowEntropy32],
        ['IP_HASH_SALT', lowEntropy16],
        ['RESEND_API_KEY', 're_121212121212121212'],
        ['TURNSTILE_SECRET_KEY', '0x444444444444444444'],
      ] as const) {
        let caught: Error | null = null;
        try {
          parseEnv(buildProdEnv({ [key]: value }));
        } catch (err) {
          caught = err as Error;
        }
        expect(caught).not.toBeNull();
        expect(caught?.message).toMatch(/entropy/i);
        expect(caught?.message).toContain(key);
        expect(caught?.message).not.toContain(value);
      }
    });

    it('rejects published Cloudflare Turnstile 1x/2x/3x testing secrets outside local dev/test without leaking them', () => {
      for (const testSecret of CLOUDFLARE_TURNSTILE_TEST_SECRETS) {
        expect(PUBLISHED_PLACEHOLDER_SECRETS.has(testSecret.toLowerCase())).toBe(true);

        for (const variant of [testSecret, testSecret.toLowerCase(), testSecret.toUpperCase()]) {
          let caught: Error | null = null;
          try {
            parseEnv(buildProdEnv({ TURNSTILE_SECRET_KEY: variant }));
          } catch (err) {
            caught = err as Error;
          }
          expect(caught).not.toBeNull();
          expect(caught?.message).toMatch(/TURNSTILE_SECRET_KEY/);
          expect(caught?.message).toMatch(/placeholder|dev\/test/i);
          expect(caught?.message).not.toContain(variant);
          expect(caught?.message).not.toContain(testSecret);
        }
      }
    });

    it('enforces pairwise distinctness across ALL 5 secrets outside local dev/test', () => {
      const secretKeys = [
        'ADMIN_API_KEY',
        'HEALTH_READY_TOKEN',
        'IP_HASH_SALT',
        'RESEND_API_KEY',
        'TURNSTILE_SECRET_KEY',
      ] as const;

      const sharedHighEntropySecret = 'Q7wE2rT9yU4iO6pA1sD8fG3hJ5kL0zX4cV7bN2mK';

      let pairCount = 0;
      for (let i = 0; i < secretKeys.length; i += 1) {
        for (let j = i + 1; j < secretKeys.length; j += 1) {
          pairCount += 1;
          const keyA = secretKeys[i]!;
          const keyB = secretKeys[j]!;
          let caught: Error | null = null;
          try {
            parseEnv(
              buildProdEnv({
                [keyA]: sharedHighEntropySecret,
                [keyB]: sharedHighEntropySecret,
              }),
            );
          } catch (err) {
            caught = err as Error;
          }
          expect(caught, `Expected pair (${keyA}, ${keyB}) reuse to throw`).not.toBeNull();
          expect(caught?.message).toMatch(/must be distinct/);
          expect(caught?.message).not.toContain(sharedHighEntropySecret);
        }
      }
      expect(pairCount).toBe(10);
    });

    it('rejects EVERY secret value published in .env.example (including RESEND_API_KEY and TURNSTILE_SECRET_KEY) outside local dev/test', () => {
      const exampleEnv = parseDotenvExample();
      const exampleAdminKey = exampleEnv.ADMIN_API_KEY ?? '';
      const exampleHealthToken = exampleEnv.HEALTH_READY_TOKEN ?? '';
      const exampleIpSalt = exampleEnv.IP_HASH_SALT ?? '';
      const exampleResendKey = exampleEnv.RESEND_API_KEY ?? '';
      const exampleTurnstileKey = exampleEnv.TURNSTILE_SECRET_KEY ?? '';

      expect(exampleAdminKey.length).toBeGreaterThanOrEqual(32);
      expect(exampleHealthToken.length).toBeGreaterThanOrEqual(32);
      expect(exampleIpSalt.length).toBeGreaterThanOrEqual(16);
      expect(exampleResendKey.length).toBeGreaterThanOrEqual(16);
      expect(exampleTurnstileKey.length).toBeGreaterThanOrEqual(16);

      expect(PUBLISHED_PLACEHOLDER_SECRETS.has(exampleAdminKey.toLowerCase())).toBe(true);
      expect(PUBLISHED_PLACEHOLDER_SECRETS.has(exampleHealthToken.toLowerCase())).toBe(true);
      expect(PUBLISHED_PLACEHOLDER_SECRETS.has(exampleIpSalt.toLowerCase())).toBe(true);
      expect(PUBLISHED_PLACEHOLDER_SECRETS.has(exampleResendKey.toLowerCase())).toBe(true);
      expect(PUBLISHED_PLACEHOLDER_SECRETS.has(exampleTurnstileKey.toLowerCase())).toBe(true);

      for (const [field, value] of [
        ['ADMIN_API_KEY', exampleAdminKey],
        ['HEALTH_READY_TOKEN', exampleHealthToken],
        ['IP_HASH_SALT', exampleIpSalt],
        ['RESEND_API_KEY', exampleResendKey],
        ['TURNSTILE_SECRET_KEY', exampleTurnstileKey],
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

    it('rejects EVERY secret value published in .github/workflows/ci.yml (including RESEND_API_KEY and TURNSTILE_SECRET_KEY) outside local dev/test', () => {
      const ciYaml = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
      const extract = (key: string): string => {
        const match = ciYaml.match(
          new RegExp(`^\\s*${key}:\\s*["']?([^"'\\r\\n]+)["']?\\s*$`, 'm'),
        );
        expect(match, `Expected ${key} in .github/workflows/ci.yml`).not.toBeNull();
        return match![1]!.trim();
      };

      const ciAdminKey = extract('ADMIN_API_KEY');
      const ciHealthToken = extract('HEALTH_READY_TOKEN');
      const ciIpSalt = extract('IP_HASH_SALT');
      const ciResendKey = extract('RESEND_API_KEY');
      const ciTurnstileKey = extract('TURNSTILE_SECRET_KEY');

      expect(PUBLISHED_PLACEHOLDER_SECRETS.has(ciAdminKey.toLowerCase())).toBe(true);
      expect(PUBLISHED_PLACEHOLDER_SECRETS.has(ciHealthToken.toLowerCase())).toBe(true);
      expect(PUBLISHED_PLACEHOLDER_SECRETS.has(ciIpSalt.toLowerCase())).toBe(true);
      expect(PUBLISHED_PLACEHOLDER_SECRETS.has(ciResendKey.toLowerCase())).toBe(true);
      expect(PUBLISHED_PLACEHOLDER_SECRETS.has(ciTurnstileKey.toLowerCase())).toBe(true);

      for (const [field, value] of [
        ['ADMIN_API_KEY', ciAdminKey],
        ['ADMIN_API_KEY', ciAdminKey.toUpperCase()],
        ['HEALTH_READY_TOKEN', ciHealthToken],
        ['IP_HASH_SALT', ciIpSalt],
        ['RESEND_API_KEY', ciResendKey],
        ['RESEND_API_KEY', ciResendKey.toUpperCase()],
        ['TURNSTILE_SECRET_KEY', ciTurnstileKey],
        ['TURNSTILE_SECRET_KEY', ciTurnstileKey.toUpperCase()],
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

  describe('Step 2 email, demo cap, Turnstile action, and dedup window validation', () => {
    it('validates RESEND_FROM_EMAIL strictly outside local dev/test and rejects malformed emails locally', () => {
      for (const badEmail of [
        undefined,
        '',
        '   ',
        'not-an-email',
        'a@example.com, b@example.com',
        'a@example.com;b@example.com',
        'alerts@example.com\r\nBcc: evil@example.com',
        'alerts@example.com\nX-Injected: 1',
        'Site <alerts@example.com>',
        'bad..dots@example.com',
      ]) {
        expect(() => parseEnv(buildProdEnv({ RESEND_FROM_EMAIL: badEmail }))).toThrow(
          /RESEND_FROM_EMAIL/,
        );
      }

      // Locally, missing/blank falls back to notifications@example.test, but invalid non-blank fails fast
      expect(
        parseEnv({
          NODE_ENV: 'development',
          DATABASE_URL: LOCAL_DB_URL,
          RESEND_FROM_EMAIL: '',
        }).resendFromEmail,
      ).toBe('notifications@example.test');

      for (const badLocal of [
        'a@example.com, b@example.com',
        'alerts@example.com\r\nBcc: evil@example.com',
        'not-an-email',
      ]) {
        expect(() =>
          parseEnv({
            NODE_ENV: 'development',
            DATABASE_URL: LOCAL_DB_URL,
            RESEND_FROM_EMAIL: badLocal,
          }),
        ).toThrow(/RESEND_FROM_EMAIL/);
      }
    });

    it('validates RESEND_FROM_NAME defaults and rejects CRLF, control chars, quotes, and angle brackets', () => {
      expect(parseEnv(buildProdEnv({ RESEND_FROM_NAME: undefined })).resendFromName).toBe(
        'Site Notifications',
      );
      expect(parseEnv(buildProdEnv({ RESEND_FROM_NAME: '   ' })).resendFromName).toBe(
        'Site Notifications',
      );
      expect(
        parseEnv(buildProdEnv({ RESEND_FROM_NAME: '  Apex Studio Alerts  ' })).resendFromName,
      ).toBe('Apex Studio Alerts');

      for (const badName of [
        'Site\r\nBcc: evil@example.com',
        'Site\nName',
        'Site\0Name',
        'Site <alerts@example.com>',
        'Site > Name',
        'Site "Quoted" Name',
        'A'.repeat(101),
      ]) {
        expect(() => parseEnv(buildProdEnv({ RESEND_FROM_NAME: badName }))).toThrow(
          /RESEND_FROM_NAME/,
        );
      }
    });

    it('validates DEMO_EMAIL_GLOBAL_DAILY_LIMIT defaults to 25 and enforces 1..90', () => {
      expect(
        parseEnv(buildProdEnv({ DEMO_EMAIL_GLOBAL_DAILY_LIMIT: undefined }))
          .demoEmailGlobalDailyLimit,
      ).toBe(25);
      expect(
        parseEnv(buildProdEnv({ DEMO_EMAIL_GLOBAL_DAILY_LIMIT: '' })).demoEmailGlobalDailyLimit,
      ).toBe(25);
      expect(
        parseEnv(buildProdEnv({ DEMO_EMAIL_GLOBAL_DAILY_LIMIT: '1' })).demoEmailGlobalDailyLimit,
      ).toBe(1);
      expect(
        parseEnv(buildProdEnv({ DEMO_EMAIL_GLOBAL_DAILY_LIMIT: '90' })).demoEmailGlobalDailyLimit,
      ).toBe(90);

      for (const badLimit of ['0', '-5', '91', '100', '12.5', 'not-a-number']) {
        expect(() => parseEnv(buildProdEnv({ DEMO_EMAIL_GLOBAL_DAILY_LIMIT: badLimit }))).toThrow(
          /DEMO_EMAIL_GLOBAL_DAILY_LIMIT/,
        );
      }
    });

    it('validates TURNSTILE_EXPECTED_ACTION defaults to form_submit and rejects invalid characters', () => {
      expect(
        parseEnv(buildProdEnv({ TURNSTILE_EXPECTED_ACTION: undefined })).turnstileExpectedAction,
      ).toBe('form_submit');
      expect(
        parseEnv(buildProdEnv({ TURNSTILE_EXPECTED_ACTION: '   ' })).turnstileExpectedAction,
      ).toBe('form_submit');
      expect(
        parseEnv(buildProdEnv({ TURNSTILE_EXPECTED_ACTION: 'Quote_Form-2' }))
          .turnstileExpectedAction,
      ).toBe('Quote_Form-2');
      expect(
        parseEnv(buildProdEnv({ TURNSTILE_EXPECTED_ACTION: 'a'.repeat(32) }))
          .turnstileExpectedAction,
      ).toBe('a'.repeat(32));

      for (const badAction of [
        'form submit',
        'form/submit',
        'form.submit',
        'form:submit',
        'form\r\nsubmit',
        'a'.repeat(33),
      ]) {
        expect(() => parseEnv(buildProdEnv({ TURNSTILE_EXPECTED_ACTION: badAction }))).toThrow(
          /TURNSTILE_EXPECTED_ACTION/,
        );
      }
    });

    it('validates SUBMISSION_DEDUP_WINDOW_MS defaults to 300_000, accepts 0..3_600_000, and rejects out-of-range values', () => {
      expect(
        parseEnv(buildProdEnv({ SUBMISSION_DEDUP_WINDOW_MS: undefined })).submissionDedupWindowMs,
      ).toBe(300_000);
      expect(
        parseEnv(buildProdEnv({ SUBMISSION_DEDUP_WINDOW_MS: '' })).submissionDedupWindowMs,
      ).toBe(300_000);
      expect(
        parseEnv(buildProdEnv({ SUBMISSION_DEDUP_WINDOW_MS: '0' })).submissionDedupWindowMs,
      ).toBe(0);
      expect(
        parseEnv(buildProdEnv({ SUBMISSION_DEDUP_WINDOW_MS: '3600000' })).submissionDedupWindowMs,
      ).toBe(3_600_000);

      for (const badWindow of ['-1', '-1000', '3600001', '12.5', 'invalid']) {
        expect(() => parseEnv(buildProdEnv({ SUBMISSION_DEDUP_WINDOW_MS: badWindow }))).toThrow(
          /SUBMISSION_DEDUP_WINDOW_MS/,
        );
      }
    });
  });

  describe('contradictory configurations & origin/SSL hardening', () => {
    it('rejects contradictory NODE_ENV and APP_ENV combinations in both directions', () => {
      expect(() => parseEnv(buildProdEnv({ APP_ENV: 'development' }))).toThrow(/Contradictory/);
      expect(() => parseEnv(buildProdEnv({ APP_ENV: 'test' }))).toThrow(/Contradictory/);
      expect(() => parseEnv(buildProdEnv({ NODE_ENV: 'development', APP_ENV: 'staging' }))).toThrow(
        /Contradictory/,
      );
      expect(() =>
        parseEnv(buildProdEnv({ NODE_ENV: 'development', APP_ENV: 'production' })),
      ).toThrow(/Contradictory/);
      expect(() => parseEnv(buildProdEnv({ NODE_ENV: 'test', APP_ENV: 'staging' }))).toThrow(
        /Contradictory/,
      );
    });

    it('rejects ALLOW_LIVE_DELIVERY=true when APP_ENV=staging', () => {
      expect(() =>
        parseEnv(buildProdEnv({ APP_ENV: 'staging', ALLOW_LIVE_DELIVERY: 'true' })),
      ).toThrow(/ALLOW_LIVE_DELIVERY/);
    });

    it('rejects EXTRA_ALLOWED_ORIGINS outside local dev/test', () => {
      expect(() =>
        parseEnv(buildProdEnv({ EXTRA_ALLOWED_ORIGINS: 'https://preview.example.com' })),
      ).toThrow(/EXTRA_ALLOWED_ORIGINS/);

      expect(() =>
        parseEnv(
          buildProdEnv({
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

    it('fails fast on malformed or plain http:// ADMIN_ALLOWED_ORIGINS outside local dev/test', () => {
      expect(() =>
        parseEnv(
          buildProdEnv({
            ADMIN_ALLOWED_ORIGINS: 'http://admin.example.com, https://admin.example.com',
          }),
        ),
      ).toThrow(/Invalid origin.*ADMIN_ALLOWED_ORIGINS/);

      expect(() =>
        parseEnv({
          NODE_ENV: 'development',
          DATABASE_URL: LOCAL_DB_URL,
          EXTRA_ALLOWED_ORIGINS: 'not-a-valid-origin',
        }),
      ).toThrow(/Invalid origin.*EXTRA_ALLOWED_ORIGINS/);

      const env = parseEnv(
        buildProdEnv({
          ADMIN_ALLOWED_ORIGINS: 'https://admin.example.com, HTTPS://ops.example.com/path',
        }),
      );
      expect(env.adminAllowedOrigins).toEqual([
        'https://admin.example.com',
        'https://ops.example.com',
      ]);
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

      // Remote DATABASE_URL_UNPOOLED with insecure ?sslmode=disable
      expect(() =>
        parseEnv({
          NODE_ENV: 'development',
          DATABASE_URL: LOCAL_DB_URL,
          DATABASE_URL_UNPOOLED:
            'postgresql://neondb_owner:secret@ep-frosty.us-east-1.aws.neon.tech/neondb?sslmode=disable',
          DATABASE_SSL: 'auto',
        }),
      ).toThrow(/sslmode="disable"/);

      // Unencrypted local DB URL is forbidden outside local dev/test even with DATABASE_SSL=auto
      expect(() =>
        parseEnv(
          buildProdEnv({
            DATABASE_URL: LOCAL_DB_URL,
            DATABASE_URL_UNPOOLED: LOCAL_DB_URL,
            DATABASE_SSL: 'auto',
          }),
        ),
      ).toThrow(/Unencrypted PostgreSQL connections are forbidden/);
    });
  });

  describe('helpers', () => {
    it('validates modern and classic IANA time zones while rejecting legacy abbreviations', () => {
      for (const validZone of [
        'UTC',
        'Etc/UTC',
        'Etc/GMT+5',
        'Asia/Karachi',
        'Asia/Kolkata',
        'Asia/Ho_Chi_Minh',
        'Asia/Kathmandu',
        'Asia/Yangon',
        'Atlantic/Faroe',
        'America/Nuuk',
        'Europe/London',
        'Europe/Kyiv',
        'America/New_York',
        'America/Indiana/Indianapolis',
        'America/Argentina/Buenos_Aires',
        'Pacific/Kanton',
      ]) {
        expect(isValidIanaTimeZone(validZone), `Expected ${validZone} to be valid`).toBe(true);
      }

      for (const invalidZone of [
        'Invalid/Zone',
        'CST',
        'GMT',
        'EST5EDT',
        'US/Eastern',
        'Canada/Eastern',
        'asia/karachi',
        'ASIA/KARACHI',
        'asia/kolkata',
        'America/Knox_IN',
        '',
        ' UTC ',
        'UTC/Extra',
      ]) {
        expect(isValidIanaTimeZone(invalidZone), `Expected ${invalidZone} to be invalid`).toBe(
          false,
        );
      }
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
      expect(normalizeHostname('127.0.0.1')).toBeNull();
      expect(normalizeHostname('192.168.1.1')).toBeNull();
      expect(
        normalizeHostname(
          `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.example.com`,
        ),
      ).toBeNull();
    });

    it('normalizes single emails strictly and rejects CRLF, commas, angle brackets, and consecutive dots', () => {
      expect(normalizeSingleEmail('  Alice.Smith+tag@Example.COM  ')).toBe(
        'alice.smith+tag@example.com',
      );
      expect(normalizeSingleEmail('team@sub.domain.co.uk')).toBe('team@sub.domain.co.uk');

      for (const bad of [
        '',
        '   ',
        'not-an-email',
        'user@localhost',
        'a@example.com,b@example.com',
        'a@example.com, b@example.com',
        'a@example.com;b@example.com',
        'user@example.com\r\n',
        'user@example.com\r\nBcc: evil@example.com',
        'user@example.com\nX-Header: 1',
        'user\0@example.com',
        'user\t@example.com',
        'Alice <alice@example.com>',
        'a..b@example.com',
        'user@example..com',
        `${'a'.repeat(245)}@example.com`,
      ]) {
        expect(normalizeSingleEmail(bad), `Expected "${bad}" to be rejected`).toBeNull();
      }
    });

    it('validates persisted site origins strictly (https://<fqdn> only)', () => {
      expect(normalizeSiteOrigin('https://demo.v3.cardetailing.hwaqar.me')).toBe(
        'https://demo.v3.cardetailing.hwaqar.me',
      );
      expect(normalizeSiteOrigin('  HTTPS://Sub.Example.COM/  ')).toBe('https://sub.example.com');

      for (const bad of [
        '',
        '   ',
        'http://example.com',
        'http://localhost:4321',
        'https://localhost',
        'https://example.com:8443',
        'https://example.com/contact',
        'https://example.com/?a=1',
        'https://example.com#section',
        'https://user:pass@example.com',
        'https://127.0.0.1',
        'https://192.168.1.1',
        'https://example.com\r\nX-Injected: 1',
        'https://example.com\n/evil',
        'https://a.example.com,https://b.example.com',
        'https://a..b.example.com',
        'javascript:alert(1)',
        `https://${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.example.com`,
      ]) {
        expect(normalizeSiteOrigin(bad), `Expected "${bad}" to be rejected`).toBeNull();
      }
    });
  });
});
