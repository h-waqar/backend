import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import type { AppDatabase } from '../../src/db/client.js';
import { REQUIRED_TABLES, type SiteRow } from '../../src/db/schema.js';
import { DEMO_SEED_SITES, resolveSeedConfig, resolveSeedTarget } from '../../src/db/seed.js';
import { createOriginRegistry, type OriginRegistry } from '../../src/lib/cors.js';
import {
  isValidIanaTimeZone,
  normalizeSiteOrigin,
  parseEnv,
  type AppEnv,
} from '../../src/lib/env.js';
import {
  createOriginBodySchema,
  createSiteBodySchema,
  deadLetterQuerySchema,
  patchSiteBodySchema,
} from '../../src/modules/admin/schemas.js';
import type {
  OutboxWorker,
  ResendClient,
  TurnstileVerifier,
} from '../../src/modules/forms/index.js';

const LOCAL_DB_URL = 'postgresql://postgres:postgres@localhost:5433/backend_dev';
const REMOTE_NEON_URL =
  'postgresql://neondb_owner:secret@ep-frosty-smoke-12345-pooler.us-east-1.aws.neon.tech/neondb?sslmode=require';
const REMOTE_NEON_UNPOOLED =
  'postgresql://neondb_owner:secret@ep-frosty-smoke-12345.us-east-1.aws.neon.tech/neondb?sslmode=require';

const TEST_ADMIN_KEY = 'K8mP2xQ9vL4nR7tW3yZ6bC1dF5gH8jM0pN4qS7uV';
const TEST_HEALTH_TOKEN = 'R3vN8pL2kM6xQ1wZ9cB4fG7hJ0sT5yD2eU8aK6mP';
const TEST_IP_SALT = 'X9qM4vL7pK2wN5zR8bT1cF6g';
const TEST_RESEND_KEY = 're_W4nM8pQ2vK9xL3tR6yZ1bC5dF7gH0jN2';
const TEST_TURNSTILE_KEY = '0x4AAAAAAAbC9dEf2gHi5jKl8mNo1pQr4sTu7vWx';

const REGISTERED_SITE_ORIGIN = 'https://demo.v3.cardetailing.hwaqar.me';
const LOCAL_EXTRA_ORIGIN = 'http://localhost:4321';
const ADMIN_ALLOWED_ORIGIN = 'https://admin.hwaqar.me';
const UNREGISTERED_ORIGIN = 'https://unregistered.example';

const MOCK_APEX_SITE: SiteRow = {
  id: '00000000-0000-4000-8000-000000000001',
  slug: 'apex',
  name: 'Apex Ceramic Studio',
  mode: 'demo',
  timezone: 'America/Chicago',
  referencePrefix: 'APX',
  notificationEmail: null,
  enabledModules: ['forms'],
  demoEmailDailyLimit: 5,
  liveEnabledAt: null,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

function buildReadyRow(): Record<string, unknown> {
  const row: Record<string, unknown> = { alive: 1 };
  for (const table of REQUIRED_TABLES) {
    row[table] = true;
  }
  return row;
}

function createChainableSelect<T>(getRows: () => T[]) {
  const builder: Record<string, unknown> = {
    from: () => builder,
    innerJoin: () => builder,
    where: () => builder,
    orderBy: () => builder,
    groupBy: () => builder,
    limit: () => builder,
    for: () => builder,
    then: (onFulfilled?: (value: T[]) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve(getRows()).then(onFulfilled, onRejected),
  };
  return builder;
}

function createMockFullDb(options: { getJoinedSiteRows?: () => Array<{ site: SiteRow }> } = {}) {
  const executeSpy = vi.fn(async () => ({ rows: [buildReadyRow()] }));
  const selectSpy = vi.fn((fields?: Record<string, unknown>) => {
    const isSiteJoinQuery = fields !== undefined && 'site' in fields;
    return createChainableSelect(() =>
      isSiteJoinQuery ? (options.getJoinedSiteRows?.() ?? []) : [],
    );
  });
  const insertSpy = vi.fn(() => {
    throw new Error('Unexpected insert in mocked CORS test');
  });
  const updateSpy = vi.fn(() => {
    throw new Error('Unexpected update in mocked CORS test');
  });
  const deleteSpy = vi.fn(() => {
    throw new Error('Unexpected delete in mocked CORS test');
  });
  const transactionSpy = vi.fn(async () => {
    throw new Error('Unexpected transaction in mocked CORS test');
  });

  const db = {
    execute: executeSpy,
    select: selectSpy,
    insert: insertSpy,
    update: updateSpy,
    delete: deleteSpy,
    transaction: transactionSpy,
  } as unknown as AppDatabase;

  return { db, executeSpy, selectSpy };
}

function createTestEnv(overrides: NodeJS.ProcessEnv = {}): AppEnv {
  return parseEnv({
    NODE_ENV: 'test',
    DATABASE_URL: LOCAL_DB_URL,
    DATABASE_SSL: 'disable',
    ADMIN_API_KEY: TEST_ADMIN_KEY,
    HEALTH_READY_TOKEN: TEST_HEALTH_TOKEN,
    IP_HASH_SALT: TEST_IP_SALT,
    RESEND_API_KEY: TEST_RESEND_KEY,
    RESEND_FROM_EMAIL: 'notifications@example.test',
    TURNSTILE_SECRET_KEY: TEST_TURNSTILE_KEY,
    EXTRA_ALLOWED_ORIGINS: LOCAL_EXTRA_ORIGIN,
    ADMIN_ALLOWED_ORIGINS: ADMIN_ALLOWED_ORIGIN,
    ...overrides,
  });
}

function createMockTurnstile(): TurnstileVerifier {
  return {
    verify: vi.fn(async () => ({
      ok: true as const,
      hostname: 'demo.v3.cardetailing.hwaqar.me',
      action: 'form_submit',
      challengeTs: new Date().toISOString(),
    })),
  };
}

function createMockResend(): ResendClient {
  return {
    sendEmail: vi.fn(async () => ({ ok: true as const, messageId: 're_mock_1' })),
  };
}

function createMockOutboxWorker(): OutboxWorker {
  return {
    start: vi.fn(async () => undefined),
    nudge: vi.fn(),
    drainOnce: vi.fn(async () => ({
      reclaimed: 0,
      claimed: 0,
      sent: 0,
      retried: 0,
      deadLettered: 0,
      cancelled: 0,
    })),
    stop: vi.fn(async () => undefined),
    hasPendingTimer: vi.fn(() => false),
  };
}

const openApps: Array<{ close: () => Promise<void> }> = [];

async function buildMockedV1App(
  options: {
    envOverrides?: NodeJS.ProcessEnv;
    registeredOrigins?: string[];
    getJoinedSiteRows?: () => Array<{ site: SiteRow }>;
  } = {},
) {
  const registeredSet = new Set(
    (options.registeredOrigins ?? [REGISTERED_SITE_ORIGIN]).map((origin) => origin.toLowerCase()),
  );
  const env = createTestEnv(options.envOverrides);
  const { db, executeSpy, selectSpy } = createMockFullDb({
    getJoinedSiteRows: options.getJoinedSiteRows ?? (() => [{ site: MOCK_APEX_SITE }]),
  });

  const isAllowedFormOriginSpy = vi.fn(async (rawOrigin: string) => {
    const lower = rawOrigin.trim().toLowerCase();
    return registeredSet.has(lower) || env.extraAllowedOrigins.includes(lower);
  });
  const invalidateSpy = vi.fn();
  const originRegistry: OriginRegistry = {
    isAllowedFormOrigin: isAllowedFormOriginSpy,
    invalidate: invalidateSpy,
  };

  const { app } = await buildApp({
    env,
    db,
    originRegistry,
    turnstile: createMockTurnstile(),
    resend: createMockResend(),
    outboxWorker: createMockOutboxWorker(),
  });
  openApps.push(app);

  return {
    app,
    executeSpy,
    selectSpy,
    isAllowedFormOriginSpy,
    invalidateSpy,
  };
}

afterEach(async () => {
  while (openApps.length > 0) {
    const app = openApps.pop();
    if (app) await app.close();
  }
});

describe('seed configuration, safety rails, and demo fixtures', () => {
  describe('resolveSeedConfig (DEMO_RECIPIENT_EMAIL validation)', () => {
    it('throws a clear error mentioning DEMO_RECIPIENT_EMAIL when unset or blank', () => {
      for (const value of [undefined, '', '   ']) {
        expect(() =>
          resolveSeedConfig({
            DATABASE_URL: LOCAL_DB_URL,
            DEMO_RECIPIENT_EMAIL: value,
          }),
        ).toThrow(/DEMO_RECIPIENT_EMAIL/);
      }
    });

    it('rejects malformed, CRLF-injected, and multi-address DEMO_RECIPIENT_EMAIL WITHOUT echoing the invalid value', () => {
      const badEmails = [
        'not-an-email-secret-value',
        'demo@example.com\r\nBcc: leak@example.com',
        'demo@example.com\nX-Injected: yes',
        'first@example.com, second@example.com',
        'first@example.com;second@example.com',
        'Team <demo@example.com>',
        'bad..dots@example.com',
      ];

      for (const badEmail of badEmails) {
        let caught: Error | null = null;
        try {
          resolveSeedConfig({
            DATABASE_URL: LOCAL_DB_URL,
            DEMO_RECIPIENT_EMAIL: badEmail,
          });
        } catch (err) {
          caught = err as Error;
        }
        expect(caught).not.toBeNull();
        expect(caught?.message).toContain('DEMO_RECIPIENT_EMAIL');
        expect(caught?.message).not.toContain(badEmail);
        expect(caught?.message).not.toContain('example.com');
      }
    });

    it('trims and lowercases a valid DEMO_RECIPIENT_EMAIL', () => {
      const config = resolveSeedConfig({
        DATABASE_URL: LOCAL_DB_URL,
        DEMO_RECIPIENT_EMAIL: '  Internal.Demo+Inbox@Example.TEST  ',
      });

      expect(config.demoRecipientEmail).toBe('internal.demo+inbox@example.test');
      expect(config.connectionString).toBe(LOCAL_DB_URL);
    });
  });

  describe('resolveSeedTarget (remote DB safety rail)', () => {
    it('allows local Postgres URLs and prefers DATABASE_URL_UNPOOLED when both are set', () => {
      const target = resolveSeedTarget({
        DATABASE_URL: LOCAL_DB_URL,
        DATABASE_URL_UNPOOLED: 'postgresql://postgres:postgres@127.0.0.1:5433/backend_direct',
      });

      expect(target.connectionString).toBe(
        'postgresql://postgres:postgres@127.0.0.1:5433/backend_direct',
      );
      expect(target.sslMode).toBe('auto');
    });

    it('refuses remote DB URLs locally unless DYNO, CI=true, or ALLOW_REMOTE_SEED=true is set', () => {
      expect(() =>
        resolveSeedTarget({
          DATABASE_URL: REMOTE_NEON_URL,
        }),
      ).toThrow(/Refusing to run seed against a non-local database/);

      expect(() =>
        resolveSeedTarget({
          DATABASE_URL: LOCAL_DB_URL,
          DATABASE_URL_UNPOOLED: REMOTE_NEON_UNPOOLED,
          CI: 'false',
          ALLOW_REMOTE_SEED: 'false',
        }),
      ).toThrow(/Refusing to run seed against a non-local database/);

      expect(
        resolveSeedTarget({
          DATABASE_URL: REMOTE_NEON_URL,
          DYNO: 'run.1234',
        }).connectionString,
      ).toBe(REMOTE_NEON_URL);

      expect(
        resolveSeedTarget({
          DATABASE_URL: REMOTE_NEON_URL,
          CI: 'true',
        }).connectionString,
      ).toBe(REMOTE_NEON_URL);

      expect(
        resolveSeedTarget({
          DATABASE_URL: REMOTE_NEON_URL,
          ALLOW_REMOTE_SEED: 'true',
        }).connectionString,
      ).toBe(REMOTE_NEON_URL);
    });
  });

  describe('DEMO_SEED_SITES fixtures', () => {
    it('has valid canonical IANA timezones, strict https:// origins, and unique slugs, prefixes, and origins', () => {
      expect(DEMO_SEED_SITES.length).toBeGreaterThanOrEqual(4);

      const slugs = new Set<string>();
      const prefixes = new Set<string>();
      const origins = new Set<string>();

      for (const fixture of DEMO_SEED_SITES) {
        expect(
          isValidIanaTimeZone(fixture.timezone),
          `Invalid timezone on ${fixture.slug}: ${fixture.timezone}`,
        ).toBe(true);
        expect(
          normalizeSiteOrigin(fixture.origin),
          `Invalid origin on ${fixture.slug}: ${fixture.origin}`,
        ).toBe(fixture.origin);

        expect(slugs.has(fixture.slug), `Duplicate slug: ${fixture.slug}`).toBe(false);
        expect(
          prefixes.has(fixture.referencePrefix),
          `Duplicate prefix: ${fixture.referencePrefix}`,
        ).toBe(false);
        expect(origins.has(fixture.origin), `Duplicate origin: ${fixture.origin}`).toBe(false);

        slugs.add(fixture.slug);
        prefixes.add(fixture.referencePrefix);
        origins.add(fixture.origin);
      }
    });
  });
});

describe('createOriginRegistry cache and local-only extra origin behavior', () => {
  it('caches registered site_origins, invalidates cleanly, and restricts plain http to local extra origins', async () => {
    let registeredRows = [{ origin: REGISTERED_SITE_ORIGIN }];
    const selectSpy = vi.fn(() => createChainableSelect(() => registeredRows));
    const registry = createOriginRegistry({
      db: { select: selectSpy } as unknown as Pick<AppDatabase, 'select'>,
      env: {
        isLocalDevOrTest: true,
        nodeEnv: 'development',
        extraAllowedOrigins: [LOCAL_EXTRA_ORIGIN],
      },
      cacheTtlMs: 60_000,
    });

    // Local extra origin bypasses DB lookup
    expect(await registry.isAllowedFormOrigin(LOCAL_EXTRA_ORIGIN)).toBe(true);
    expect(selectSpy).toHaveBeenCalledTimes(0);

    // Non-extra plain HTTP origin is rejected without DB lookup
    expect(await registry.isAllowedFormOrigin('http://example.com')).toBe(false);
    expect(selectSpy).toHaveBeenCalledTimes(0);

    // HTTPS registered origin queries once and uses cache on repeat lookup
    expect(await registry.isAllowedFormOrigin(REGISTERED_SITE_ORIGIN)).toBe(true);
    expect(await registry.isAllowedFormOrigin(UNREGISTERED_ORIGIN)).toBe(false);
    expect(selectSpy).toHaveBeenCalledTimes(1);

    // Invalidation forces fresh DB lookup
    registeredRows = [{ origin: 'https://new-site.example.com' }];
    registry.invalidate();
    expect(await registry.isAllowedFormOrigin(REGISTERED_SITE_ORIGIN)).toBe(false);
    expect(await registry.isAllowedFormOrigin('https://new-site.example.com')).toBe(true);
    expect(selectSpy).toHaveBeenCalledTimes(2);
  });
});

describe('route-split CORS and health isolation (mocked v1 app, zero Postgres)', () => {
  describe('health routes: zero CORS headers, zero originRegistry or DB calls on /health', () => {
    it('emits zero CORS headers on GET /health, OPTIONS /health, and GET /health/ready regardless of Origin', async () => {
      const { app, executeSpy, isAllowedFormOriginSpy } = await buildMockedV1App();

      for (const origin of [REGISTERED_SITE_ORIGIN, ADMIN_ALLOWED_ORIGIN, UNREGISTERED_ORIGIN]) {
        const healthRes = await app.inject({
          method: 'GET',
          url: '/health',
          headers: { origin },
        });
        expect(healthRes.statusCode).toBe(200);
        expect(healthRes.json()).toEqual({ ok: true, status: 'ok' });
        expect(healthRes.headers['cache-control']).toBe('no-store');
        expect(healthRes.headers['access-control-allow-origin']).toBeUndefined();
        expect(healthRes.headers['access-control-allow-credentials']).toBeUndefined();
        expect(String(healthRes.headers.vary ?? '').toLowerCase()).not.toContain('origin');

        const optionsRes = await app.inject({
          method: 'OPTIONS',
          url: '/health',
          headers: {
            origin,
            'access-control-request-method': 'GET',
          },
        });
        expect(optionsRes.statusCode).toBe(404);
        expect(optionsRes.json()).toEqual({ ok: false, message: 'Route not found.' });
        expect(optionsRes.headers['access-control-allow-origin']).toBeUndefined();
        expect(optionsRes.headers['access-control-allow-methods']).toBeUndefined();
        expect(optionsRes.headers['access-control-allow-credentials']).toBeUndefined();
      }

      // Zero DB or originRegistry calls from /health & OPTIONS /health
      expect(executeSpy).toHaveBeenCalledTimes(0);
      expect(isAllowedFormOriginSpy).toHaveBeenCalledTimes(0);

      // OPTIONS /health/ready also emits zero CORS headers and zero DB/originRegistry calls
      const readyOptions = await app.inject({
        method: 'OPTIONS',
        url: '/health/ready',
        headers: {
          origin: REGISTERED_SITE_ORIGIN,
          'access-control-request-method': 'GET',
        },
      });
      expect(readyOptions.statusCode).toBe(404);
      expect(readyOptions.json()).toEqual({ ok: false, message: 'Route not found.' });
      expect(readyOptions.headers['access-control-allow-origin']).toBeUndefined();
      expect(readyOptions.headers['access-control-allow-credentials']).toBeUndefined();
      expect(executeSpy).toHaveBeenCalledTimes(0);

      // GET /health/ready also emits zero CORS headers (both 401 and 200) and zero originRegistry calls
      const readyUnauth = await app.inject({
        method: 'GET',
        url: '/health/ready',
        headers: { origin: ADMIN_ALLOWED_ORIGIN },
      });
      expect(readyUnauth.statusCode).toBe(401);
      expect(readyUnauth.headers['access-control-allow-origin']).toBeUndefined();
      expect(readyUnauth.headers['access-control-allow-credentials']).toBeUndefined();
      expect(readyUnauth.headers['cache-control']).toBe('no-store');
      expect(executeSpy).toHaveBeenCalledTimes(0);

      const readyOk = await app.inject({
        method: 'GET',
        url: '/health/ready',
        headers: {
          origin: REGISTERED_SITE_ORIGIN,
          authorization: `Bearer ${TEST_HEALTH_TOKEN}`,
        },
      });
      expect(readyOk.statusCode).toBe(200);
      expect(readyOk.json()).toEqual({ ok: true, status: 'ready', db: 'ok' });
      expect(readyOk.headers['access-control-allow-origin']).toBeUndefined();
      expect(readyOk.headers['access-control-allow-credentials']).toBeUndefined();
      expect(readyOk.headers['cache-control']).toBe('no-store');
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(isAllowedFormOriginSpy).toHaveBeenCalledTimes(0);
    });
  });

  describe('/v1/forms/:siteSlug/submissions CORS & origin enforcement', () => {
    it('returns Access-Control-Allow-Origin (credentials: false) for registered site_origins on OPTIONS, 400, 403, 413, and 415', async () => {
      const { app } = await buildMockedV1App();

      // OPTIONS preflight
      const preflight = await app.inject({
        method: 'OPTIONS',
        url: '/v1/forms/apex/submissions',
        headers: {
          origin: REGISTERED_SITE_ORIGIN,
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'Content-Type, Idempotency-Key',
        },
      });
      expect(preflight.statusCode).toBe(204);
      expect(preflight.headers['access-control-allow-origin']).toBe(REGISTERED_SITE_ORIGIN);
      expect(preflight.headers['access-control-allow-credentials']).toBeUndefined();

      // 400 malformed JSON
      const badJson = await app.inject({
        method: 'POST',
        url: '/v1/forms/apex/submissions',
        headers: {
          origin: REGISTERED_SITE_ORIGIN,
          'content-type': 'application/json',
        },
        payload: '{not-valid-json',
      });
      expect(badJson.statusCode).toBe(400);
      expect(badJson.json()).toEqual({ ok: false, message: 'Invalid JSON request body.' });
      expect(badJson.headers['access-control-allow-origin']).toBe(REGISTERED_SITE_ORIGIN);
      expect(badJson.headers['access-control-allow-credentials']).toBeUndefined();

      // 400 handler validation error (missing Idempotency-Key)
      const missingKey = await app.inject({
        method: 'POST',
        url: '/v1/forms/apex/submissions',
        headers: {
          origin: REGISTERED_SITE_ORIGIN,
          'content-type': 'application/json',
        },
        payload: JSON.stringify({
          customerName: 'Jordan',
          customerContact: '555-0100',
        }),
      });
      expect(missingKey.statusCode).toBe(400);
      expect(missingKey.json()).toEqual({
        ok: false,
        message: 'Idempotency-Key header is required.',
      });
      expect(missingKey.headers['access-control-allow-origin']).toBe(REGISTERED_SITE_ORIGIN);
      expect(missingKey.headers['access-control-allow-credentials']).toBeUndefined();

      // 403 handler forbidden (valid site_origins origin posting to mismatched slug)
      const wrongSlug = await app.inject({
        method: 'POST',
        url: '/v1/forms/other-site/submissions',
        headers: {
          origin: REGISTERED_SITE_ORIGIN,
          'content-type': 'application/json',
        },
        payload: JSON.stringify({
          customerName: 'Jordan',
          customerContact: '555-0100',
        }),
      });
      expect(wrongSlug.statusCode).toBe(403);
      expect(wrongSlug.json()).toEqual({ ok: false, message: 'Submission forbidden.' });
      expect(wrongSlug.headers['access-control-allow-origin']).toBe(REGISTERED_SITE_ORIGIN);
      expect(wrongSlug.headers['access-control-allow-credentials']).toBeUndefined();

      // 413 oversized payload (> 32 KB)
      const oversized = await app.inject({
        method: 'POST',
        url: '/v1/forms/apex/submissions',
        headers: {
          origin: REGISTERED_SITE_ORIGIN,
          'content-type': 'application/json',
        },
        payload: JSON.stringify({ notes: 'x'.repeat(40_000) }),
      });
      expect(oversized.statusCode).toBe(413);
      expect(oversized.json()).toEqual({
        ok: false,
        message: 'Request payload is too large.',
      });
      expect(oversized.headers['access-control-allow-origin']).toBe(REGISTERED_SITE_ORIGIN);
      expect(oversized.headers['access-control-allow-credentials']).toBeUndefined();

      // 415 unsupported media type (text/plain simple request blocked)
      const badMediaType = await app.inject({
        method: 'POST',
        url: '/v1/forms/apex/submissions',
        headers: {
          origin: REGISTERED_SITE_ORIGIN,
          'content-type': 'text/plain',
        },
        payload: '{"customerName":"Jordan"}',
      });
      expect(badMediaType.statusCode).toBe(415);
      expect(badMediaType.json()).toEqual({
        ok: false,
        message: 'Content-Type must be application/json.',
      });
      expect(badMediaType.headers['access-control-allow-origin']).toBe(REGISTERED_SITE_ORIGIN);
      expect(badMediaType.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('preserves Access-Control-Allow-Origin (credentials: false) on 429 rate-limited form responses for valid origins', async () => {
      const { app } = await buildMockedV1App({
        envOverrides: { RATE_LIMIT_PUBLIC_MAX: '2' },
      });

      for (let i = 0; i < 2; i += 1) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/forms/apex/submissions',
          remoteAddress: '198.51.100.10',
          headers: {
            origin: REGISTERED_SITE_ORIGIN,
            'content-type': 'application/json',
          },
          payload: JSON.stringify({}),
        });
        expect(res.statusCode).toBe(400);
        expect(res.headers['access-control-allow-origin']).toBe(REGISTERED_SITE_ORIGIN);
      }

      const rateLimited = await app.inject({
        method: 'POST',
        url: '/v1/forms/apex/submissions',
        remoteAddress: '198.51.100.10',
        headers: {
          origin: REGISTERED_SITE_ORIGIN,
          'content-type': 'application/json',
        },
        payload: JSON.stringify({}),
      });

      expect(rateLimited.statusCode).toBe(429);
      expect(rateLimited.json()).toEqual({
        ok: false,
        message: 'Too many requests. Please wait a minute and try again.',
      });
      expect(rateLimited.headers['access-control-allow-origin']).toBe(REGISTERED_SITE_ORIGIN);
      expect(rateLimited.headers['access-control-allow-credentials']).toBeUndefined();
      expect(rateLimited.headers['cache-control']).toBe('no-store');
    });

    it('omits Access-Control-Allow-Origin for unregistered origins on OPTIONS and POST, and returns 403 when Origin is missing', async () => {
      const { app } = await buildMockedV1App({
        getJoinedSiteRows: () => [],
      });

      const unregisteredOptions = await app.inject({
        method: 'OPTIONS',
        url: '/v1/forms/apex/submissions',
        headers: {
          origin: UNREGISTERED_ORIGIN,
          'access-control-request-method': 'POST',
        },
      });
      expect(unregisteredOptions.headers['access-control-allow-origin']).toBeUndefined();
      expect(unregisteredOptions.headers['access-control-allow-credentials']).toBeUndefined();

      const unregisteredPost = await app.inject({
        method: 'POST',
        url: '/v1/forms/apex/submissions',
        headers: {
          origin: UNREGISTERED_ORIGIN,
          'content-type': 'application/json',
        },
        payload: JSON.stringify({
          customerName: 'Jordan',
          customerContact: '555-0100',
        }),
      });
      expect(unregisteredPost.statusCode).toBe(403);
      expect(unregisteredPost.json()).toEqual({ ok: false, message: 'Submission forbidden.' });
      expect(unregisteredPost.headers['access-control-allow-origin']).toBeUndefined();
      expect(unregisteredPost.headers['access-control-allow-credentials']).toBeUndefined();

      const missingOrigin = await app.inject({
        method: 'POST',
        url: '/v1/forms/apex/submissions',
        headers: {
          'content-type': 'application/json',
        },
        payload: JSON.stringify({
          customerName: 'Jordan',
          customerContact: '555-0100',
        }),
      });
      expect(missingOrigin.statusCode).toBe(403);
      expect(missingOrigin.json()).toEqual({ ok: false, message: 'Submission forbidden.' });
      expect(missingOrigin.headers['access-control-allow-origin']).toBeUndefined();
    });
  });

  describe('/v1/admin/sites strict CORS isolation and Bearer auth', () => {
    it('NEVER grants Access-Control-Allow-Origin to site_origins or EXTRA_ALLOWED_ORIGINS on /v1/admin/*', async () => {
      const { app } = await buildMockedV1App();

      for (const disallowedOrigin of [
        REGISTERED_SITE_ORIGIN,
        LOCAL_EXTRA_ORIGIN,
        UNREGISTERED_ORIGIN,
      ]) {
        const preflight = await app.inject({
          method: 'OPTIONS',
          url: '/v1/admin/sites',
          headers: {
            origin: disallowedOrigin,
            'access-control-request-method': 'GET',
            'access-control-request-headers': 'Authorization',
          },
        });
        expect(
          preflight.headers['access-control-allow-origin'],
          `Expected OPTIONS /v1/admin/sites to deny ${disallowedOrigin}`,
        ).toBeUndefined();
        expect(preflight.headers['access-control-allow-credentials']).toBeUndefined();

        const authedGet = await app.inject({
          method: 'GET',
          url: '/v1/admin/sites',
          headers: {
            origin: disallowedOrigin,
            authorization: `Bearer ${TEST_ADMIN_KEY}`,
          },
        });
        expect(authedGet.statusCode).toBe(200);
        expect(
          authedGet.headers['access-control-allow-origin'],
          `Expected GET /v1/admin/sites to deny ${disallowedOrigin}`,
        ).toBeUndefined();
        expect(authedGet.headers['access-control-allow-credentials']).toBeUndefined();
      }
    });

    it('grants Access-Control-Allow-Origin (credentials: false) to explicit ADMIN_ALLOWED_ORIGINS on OPTIONS, 200, 401, and 429', async () => {
      const { app } = await buildMockedV1App({
        envOverrides: { RATE_LIMIT_ADMIN_MAX: '2' },
      });

      const preflight = await app.inject({
        method: 'OPTIONS',
        url: '/v1/admin/sites',
        headers: {
          origin: ADMIN_ALLOWED_ORIGIN,
          'access-control-request-method': 'GET',
          'access-control-request-headers': 'Authorization, Content-Type',
        },
      });
      expect(preflight.statusCode).toBe(204);
      expect(preflight.headers['access-control-allow-origin']).toBe(ADMIN_ALLOWED_ORIGIN);
      expect(preflight.headers['access-control-allow-credentials']).toBeUndefined();

      // Request #1: 401 unauthorized still carries admin CORS header
      const unauth = await app.inject({
        method: 'GET',
        url: '/v1/admin/sites',
        remoteAddress: '198.51.100.20',
        headers: { origin: ADMIN_ALLOWED_ORIGIN },
      });
      expect(unauth.statusCode).toBe(401);
      expect(unauth.json()).toEqual({ ok: false, message: 'Unauthorized.' });
      expect(unauth.headers['www-authenticate']).toBe('Bearer');
      expect(unauth.headers['cache-control']).toBe('no-store');
      expect(unauth.headers['access-control-allow-origin']).toBe(ADMIN_ALLOWED_ORIGIN);
      expect(unauth.headers['access-control-allow-credentials']).toBeUndefined();

      // Request #2: 200 OK with valid ADMIN_API_KEY
      const okRes = await app.inject({
        method: 'GET',
        url: '/v1/admin/sites',
        remoteAddress: '198.51.100.20',
        headers: {
          origin: ADMIN_ALLOWED_ORIGIN,
          authorization: `Bearer ${TEST_ADMIN_KEY}`,
        },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json()).toEqual({ ok: true, sites: [] });
      expect(okRes.headers['cache-control']).toBe('no-store');
      expect(okRes.headers['access-control-allow-origin']).toBe(ADMIN_ALLOWED_ORIGIN);
      expect(okRes.headers['access-control-allow-credentials']).toBeUndefined();

      // Request #3: 429 rate-limited STILL preserves admin CORS header & no-store
      const limited = await app.inject({
        method: 'GET',
        url: '/v1/admin/sites',
        remoteAddress: '198.51.100.20',
        headers: {
          origin: ADMIN_ALLOWED_ORIGIN,
          authorization: `Bearer ${TEST_ADMIN_KEY}`,
        },
      });
      expect(limited.statusCode).toBe(429);
      expect(limited.json()).toEqual({
        ok: false,
        message: 'Too many requests. Please wait a minute and try again.',
      });
      expect(limited.headers['cache-control']).toBe('no-store');
      expect(limited.headers['access-control-allow-origin']).toBe(ADMIN_ALLOWED_ORIGIN);
      expect(limited.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('rejects missing, malformed, wrong, or HEALTH_READY_TOKEN Bearer auth with 401, WWW-Authenticate, Cache-Control: no-store, and 0 DB calls', async () => {
      const { app, selectSpy } = await buildMockedV1App();

      const badAuthHeaders: Array<Record<string, string>> = [
        {},
        { authorization: 'Basic dXNlcjpwYXNz' },
        { authorization: 'Bearer ' },
        { authorization: 'Bearer wrong-admin-key' },
        { authorization: `Bearer ${TEST_HEALTH_TOKEN}` },
      ];

      for (const headers of badAuthHeaders) {
        const res = await app.inject({
          method: 'GET',
          url: '/v1/admin/sites',
          headers,
        });
        expect(res.statusCode).toBe(401);
        expect(res.json()).toEqual({ ok: false, message: 'Unauthorized.' });
        expect(res.headers['www-authenticate']).toBe('Bearer');
        expect(res.headers['cache-control']).toBe('no-store');
      }

      expect(selectSpy).toHaveBeenCalledTimes(0);
    });

    it('accepts omitted optional keys on admin Zod v4 schemas cleanly', () => {
      const created = createSiteBodySchema.safeParse({
        slug: 'apex-studio',
        name: 'Apex Studio',
        timezone: 'America/Chicago',
        referencePrefix: 'APX',
      });
      expect(created.success).toBe(true);
      if (created.success) {
        expect(created.data.notificationEmail).toBeNull();
        expect(created.data.demoEmailDailyLimit).toBe(10);
        expect(created.data.enabledModules).toEqual(['forms']);
      }

      const patched = patchSiteBodySchema.safeParse({ name: 'Renamed Studio' });
      expect(patched.success).toBe(true);
      if (patched.success) {
        expect(patched.data.notificationEmail).toBeUndefined();
      }

      const emptyQuery = deadLetterQuerySchema.safeParse({});
      expect(emptyQuery.success).toBe(true);
      if (emptyQuery.success) {
        expect(emptyQuery.data).toEqual({ limit: 50, siteSlug: undefined });
      }

      const originValid = createOriginBodySchema.safeParse({
        origin: 'HTTPS://Demo.Example.COM/',
      });
      expect(originValid.success).toBe(true);
      if (originValid.success) {
        expect(originValid.data.origin).toBe('https://demo.example.com');
      }
    });
  });
});
