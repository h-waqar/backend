import crypto from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import Fastify, { type FastifyError } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp, type AppContext } from '../../src/app.js';
import {
  createDatabase,
  isLocalConnectionString,
  type AppDatabase,
  type DatabaseHandle,
} from '../../src/db/client.js';
import {
  notificationOutbox,
  siteOrigins,
  sites,
  submissions,
  testRecipients,
  type SiteMode,
  type SiteRow,
} from '../../src/db/schema.js';
import { createOriginRegistry } from '../../src/lib/cors.js';
import { parseEnv, type AppEnv } from '../../src/lib/env.js';
import { buildLoggerOptions } from '../../src/lib/logger.js';
import { generateReferenceId } from '../../src/lib/reference-id.js';
import {
  DEFAULT_OUTBOX_MAX_ATTEMPTS,
  createFormSubmissionHandler,
  createOutboxWorker,
  createTurnstileVerifier,
  registerFormsRoutes,
  type OutboxLogger,
  type OutboxWorker,
  type ResendClient,
  type ResendEmailPayload,
  type ResendSendResult,
  type TurnstileVerifier,
  type TurnstileVerifyParams,
  type TurnstileVerifyResult,
} from '../../src/modules/forms/index.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? '';

if (process.env.CI === 'true' && !TEST_DATABASE_URL) {
  throw new Error(
    'TEST_DATABASE_URL must be configured when CI=true so Postgres 18 integration tests cannot silently skip.',
  );
}

const STRONG_SECRETS = {
  ADMIN_API_KEY: 'K8mP2xQ9vL4nR7tW3yZ6bC1dF5gH8jM0pN4qS7uV',
  HEALTH_READY_TOKEN: 'R3vN8pL2kM6xQ1wZ9cB4fG7hJ0sT5yD2eU8aK6mP',
  IP_HASH_SALT: 'X9qM4vL7pK2wN5zR8bT1cF6g',
  RESEND_API_KEY: 're_P9mK4xQ7vL2nR8tW3yZ6bC1dF5gH',
  TURNSTILE_SECRET_KEY: '0x4AAAAAAQ9mK4xQ7vL2nR8tW3yZ6bC1',
  RESEND_FROM_EMAIL: 'notifications@example.test',
} as const;

function uniqueSuffix(): string {
  return crypto.randomBytes(3).toString('hex');
}

function makePrefix(tag: string, suffix: string): string {
  return `${tag}${suffix.slice(0, 5).toUpperCase()}`;
}

function makeTestEnv(overrides: Record<string, string | undefined> = {}): AppEnv {
  return parseEnv({
    NODE_ENV: 'test',
    DATABASE_URL: TEST_DATABASE_URL,
    DATABASE_SSL: 'disable',
    LOG_LEVEL: 'silent',
    ...STRONG_SECRETS,
    ...overrides,
  });
}

function makeProdEnv(overrides: Record<string, string | undefined> = {}): AppEnv {
  return parseEnv({
    NODE_ENV: 'production',
    APP_ENV: 'production',
    ALLOW_LIVE_DELIVERY: 'true',
    DATABASE_URL: TEST_DATABASE_URL,
    DATABASE_SSL: 'require',
    LOG_LEVEL: 'silent',
    ...STRONG_SECRETS,
    ...overrides,
  });
}

function makeSilentLogger(): OutboxLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
}

function makeNoopWorker(): OutboxWorker {
  return {
    start: async () => {},
    nudge: () => {},
    drainOnce: async () => ({
      reclaimed: 0,
      claimed: 0,
      sent: 0,
      retried: 0,
      deadLettered: 0,
      cancelled: 0,
    }),
    stop: async () => {},
    hasPendingTimer: () => false,
  };
}

function makeTurnstileMock(
  impl?: (params: TurnstileVerifyParams) => Promise<TurnstileVerifyResult>,
) {
  const verify = vi.fn<TurnstileVerifier['verify']>(
    impl ??
      (async (params) => ({
        ok: true,
        hostname: params.expectedHostname,
        action: params.expectedAction,
        challengeTs: new Date().toISOString(),
      })),
  );
  return {
    verifier: { verify } satisfies TurnstileVerifier,
    verify,
  };
}

function makeResendMock(impl?: (email: ResendEmailPayload) => Promise<ResendSendResult>) {
  let seq = 0;
  const sendEmail = vi.fn<ResendClient['sendEmail']>(
    impl ??
      (async () => {
        seq += 1;
        return { ok: true, messageId: `re_msg_${seq}` };
      }),
  );
  return {
    client: { sendEmail } satisfies ResendClient,
    sendEmail,
  };
}

function validSubmissionBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    formType: 'contact',
    customerName: 'Alex Rivera',
    customerContact: '+1-555-0100',
    customerEmail: 'alex@example.test',
    notes: 'Interested in full ceramic coating.',
    sourceUrl: 'https://example.test/ceramic-coating',
    payload: { vehicle: '2024 Porsche 911' },
    turnstileToken: 'valid-turnstile-token-123',
    ...overrides,
  };
}

async function cleanupSitesByIds(db: AppDatabase, siteIds: readonly string[]): Promise<void> {
  const uniqueIds = [...new Set(siteIds)];
  if (uniqueIds.length === 0) return;

  await db.delete(notificationOutbox).where(inArray(notificationOutbox.siteId, uniqueIds));
  await db.delete(submissions).where(inArray(submissions.siteId, uniqueIds));
  await db.delete(testRecipients).where(inArray(testRecipients.siteId, uniqueIds));
  await db.delete(siteOrigins).where(inArray(siteOrigins.siteId, uniqueIds));
  await db.delete(sites).where(inArray(sites.id, uniqueIds));
}

describe.skipIf(!TEST_DATABASE_URL)(
  'Postgres 18 integration: forms ingestion, CORS, demo containment & outbox worker',
  () => {
    let handle: DatabaseHandle;
    let trackedSiteIds: string[] = [];
    let trackedApps: AppContext[] = [];
    let trackedWorkers: OutboxWorker[] = [];

    beforeAll(() => {
      // Hard safety rail: integration tests must NEVER target a remote Neon database.
      if (!isLocalConnectionString(TEST_DATABASE_URL)) {
        throw new Error(
          'Refusing to run integration tests against a non-local TEST_DATABASE_URL. Use local Docker or CI Postgres 18 only.',
        );
      }

      handle = createDatabase({
        connectionString: TEST_DATABASE_URL,
        sslMode: 'disable',
        max: 10,
      });
    });

    beforeEach(() => {
      trackedSiteIds = [];
      trackedApps = [];
      trackedWorkers = [];
    });

    afterEach(async () => {
      for (const worker of trackedWorkers.splice(0)) {
        await worker.stop(5_000).catch(() => {});
      }
      for (const ctx of trackedApps.splice(0)) {
        if (ctx.outboxWorker) {
          await ctx.outboxWorker.stop(5_000).catch(() => {});
        }
        await ctx.app.close().catch(() => {});
      }
      await cleanupSitesByIds(handle.db, trackedSiteIds.splice(0));
    });

    afterAll(async () => {
      if (handle) {
        await handle.close();
      }
    });

    async function mountApp(
      options: Omit<Parameters<typeof buildApp>[0], 'db'> & { db?: AppDatabase },
    ): Promise<AppContext> {
      const ctx = await buildApp({
        ...options,
        db: options.db ?? handle.db,
      });
      trackedApps.push(ctx);
      return ctx;
    }

    function trackWorker(worker: OutboxWorker): OutboxWorker {
      trackedWorkers.push(worker);
      return worker;
    }

    async function createSiteFixture(params: {
      slug: string;
      name: string;
      referencePrefix: string;
      origin?: string;
      mode?: SiteMode;
      timezone?: string;
      notificationEmail?: string | null;
      demoEmailDailyLimit?: number;
      liveEnabledAt?: Date | null;
      recipients?: Array<{
        email: string;
        label?: string;
        expiresAt?: Date | null;
        revokedAt?: Date | null;
      }>;
    }): Promise<{
      site: SiteRow;
      origin: string | null;
      recipientIds: string[];
    }> {
      const [site] = await handle.db
        .insert(sites)
        .values({
          slug: params.slug,
          name: params.name,
          mode: params.mode ?? 'demo',
          timezone: params.timezone ?? 'America/Chicago',
          referencePrefix: params.referencePrefix,
          notificationEmail: params.notificationEmail ?? null,
          demoEmailDailyLimit: params.demoEmailDailyLimit ?? 10,
          liveEnabledAt: params.liveEnabledAt ?? null,
        })
        .returning();

      if (!site) {
        throw new Error(`Failed to insert fixture site ${params.slug}`);
      }
      trackedSiteIds.push(site.id);

      let origin: string | null = null;
      if (params.origin) {
        await handle.db.insert(siteOrigins).values({
          siteId: site.id,
          origin: params.origin,
        });
        origin = params.origin;
      }

      const recipientIds: string[] = [];
      if (params.recipients && params.recipients.length > 0) {
        const inserted = await handle.db
          .insert(testRecipients)
          .values(
            params.recipients.map((r) => ({
              siteId: site.id,
              email: r.email,
              label: r.label ?? 'QA recipient',
              expiresAt: r.expiresAt ?? null,
              revokedAt: r.revokedAt ?? null,
            })),
          )
          .returning({ id: testRecipients.id });
        for (const row of inserted) {
          recipientIds.push(row.id);
        }
      }

      return { site, origin, recipientIds };
    }

    // -----------------------------------------------------------------------
    // 1. Origin Binding, Anti-Enumeration & Route-Split CORS
    // -----------------------------------------------------------------------
    describe('Origin binding, anti-enumeration & route-split CORS', () => {
      it('rejects missing or empty Origin with 403 and inserts zero rows', async () => {
        const suffix = uniqueSuffix();
        const { site } = await createSiteFixture({
          slug: `origin-req-${suffix}`,
          name: 'Origin Required Demo',
          referencePrefix: makePrefix('A', suffix),
          origin: `https://origin-req-${suffix}.example.test`,
          recipients: [{ email: `qa-origin-${suffix}@example.test` }],
        });

        const { verifier, verify } = makeTurnstileMock();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env: makeTestEnv(),
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        const missingOriginRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            'content-type': 'application/json',
            'idempotency-key': `idem-no-orig-${suffix}`,
          },
          payload: validSubmissionBody(),
        });
        expect(missingOriginRes.statusCode).toBe(403);
        expect(missingOriginRes.json()).toEqual({ ok: false, message: 'Submission forbidden.' });
        expect(missingOriginRes.headers['access-control-allow-origin']).toBeUndefined();

        const emptyOriginRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin: '   ',
            'content-type': 'application/json',
            'idempotency-key': `idem-empty-orig-${suffix}`,
          },
          payload: validSubmissionBody(),
        });
        expect(emptyOriginRes.statusCode).toBe(403);
        expect(emptyOriginRes.json()).toEqual({ ok: false, message: 'Submission forbidden.' });
        expect(verify).not.toHaveBeenCalled();

        const subRows = await handle.db
          .select()
          .from(submissions)
          .where(eq(submissions.siteId, site.id));
        expect(subRows).toHaveLength(0);
      });

      it('blocks cross-site Origin spoofing and returns indistinguishable 403 for unknown slug, mismatch, and disabled site', async () => {
        const suffix = uniqueSuffix();
        const originA = `https://site-a-${suffix}.example.test`;
        const originB = `https://site-b-${suffix}.example.test`;
        const originDisabled = `https://site-c-${suffix}.example.test`;

        const fixtureA = await createSiteFixture({
          slug: `spoof-a-${suffix}`,
          name: 'Site A',
          referencePrefix: makePrefix('A', suffix),
          origin: originA,
          recipients: [{ email: `qa-a-${suffix}@example.test` }],
        });
        const fixtureB = await createSiteFixture({
          slug: `spoof-b-${suffix}`,
          name: 'Site B',
          referencePrefix: makePrefix('B', suffix),
          origin: originB,
          recipients: [{ email: `qa-b-${suffix}@example.test` }],
        });
        const fixtureDisabled = await createSiteFixture({
          slug: `spoof-c-${suffix}`,
          name: 'Site Disabled',
          referencePrefix: makePrefix('C', suffix),
          mode: 'disabled',
          origin: originDisabled,
        });

        const { verifier, verify } = makeTurnstileMock();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env: makeTestEnv(),
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        // Cross-site spoofing: Site A origin submitting to Site B slug
        const spoofRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${fixtureB.site.slug}/submissions`,
          headers: {
            origin: originA,
            'content-type': 'application/json',
            'idempotency-key': `idem-spoof-${suffix}`,
          },
          payload: validSubmissionBody(),
        });

        // Unknown slug with valid registered origin
        const unknownSlugRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/unknown-slug-${suffix}/submissions`,
          headers: {
            origin: originA,
            'content-type': 'application/json',
            'idempotency-key': `idem-unknown-${suffix}`,
          },
          payload: validSubmissionBody(),
        });

        // Disabled site with its own registered origin
        const disabledRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${fixtureDisabled.site.slug}/submissions`,
          headers: {
            origin: originDisabled,
            'content-type': 'application/json',
            'idempotency-key': `idem-disabled-${suffix}`,
          },
          payload: validSubmissionBody(),
        });

        for (const res of [spoofRes, unknownSlugRes, disabledRes]) {
          expect(res.statusCode).toBe(403);
          expect(res.json()).toEqual({ ok: false, message: 'Submission forbidden.' });
        }
        // Anti-enumeration: exact byte-for-byte identical response bodies
        expect(spoofRes.body).toBe(unknownSlugRes.body);
        expect(disabledRes.body).toBe(unknownSlugRes.body);
        expect(verify).not.toHaveBeenCalled();

        const inserted = await handle.db
          .select()
          .from(submissions)
          .where(
            inArray(submissions.siteId, [
              fixtureA.site.id,
              fixtureB.site.id,
              fixtureDisabled.site.id,
            ]),
          );
        expect(inserted).toHaveLength(0);
      });

      it('rejects unregistered origins on OPTIONS and POST with no Access-Control-Allow-Origin', async () => {
        const suffix = uniqueSuffix();
        const { site } = await createSiteFixture({
          slug: `unreg-${suffix}`,
          name: 'Unregistered Test',
          referencePrefix: makePrefix('U', suffix),
          origin: `https://allowed-${suffix}.example.test`,
        });

        const { verifier } = makeTurnstileMock();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env: makeTestEnv(),
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        const rogueOrigin = `https://evil-${suffix}.example.test`;

        const preflightRes = await app.inject({
          method: 'OPTIONS',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin: rogueOrigin,
            'access-control-request-method': 'POST',
            'access-control-request-headers': 'content-type, idempotency-key',
          },
        });
        expect(preflightRes.headers['access-control-allow-origin']).toBeUndefined();

        const postRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin: rogueOrigin,
            'content-type': 'application/json',
            'idempotency-key': `idem-unreg-${suffix}`,
          },
          payload: validSubmissionBody(),
        });
        expect(postRes.statusCode).toBe(403);
        expect(postRes.json()).toEqual({ ok: false, message: 'Submission forbidden.' });
        expect(postRes.headers['access-control-allow-origin']).toBeUndefined();
      });

      it('enforces route-split CORS between /v1/forms/* and /v1/admin/* (credentials: false) and isolates health routes', async () => {
        const suffix = uniqueSuffix();
        const formOrigin = `https://forms-${suffix}.example.test`;
        const adminOrigin = `https://admin-${suffix}.example.test`;

        const { site } = await createSiteFixture({
          slug: `split-${suffix}`,
          name: 'Split CORS Site',
          referencePrefix: makePrefix('S', suffix),
          origin: formOrigin,
        });

        const env = makeTestEnv({
          ADMIN_ALLOWED_ORIGINS: adminOrigin,
          EXTRA_ALLOWED_ORIGINS: 'http://localhost:5173',
        });

        const { verifier } = makeTurnstileMock();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env,
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        // Registered site origin allowed on /v1/forms/* with credentials: false
        const formsPreflight = await app.inject({
          method: 'OPTIONS',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin: formOrigin,
            'access-control-request-method': 'POST',
            'access-control-request-headers': 'content-type, idempotency-key',
          },
        });
        expect(formsPreflight.statusCode).toBe(204);
        expect(formsPreflight.headers['access-control-allow-origin']).toBe(formOrigin);
        expect(formsPreflight.headers['access-control-allow-credentials']).toBeUndefined();

        // Site origin MUST NOT be allowed on /v1/admin/*
        const siteOnAdminOptions = await app.inject({
          method: 'OPTIONS',
          url: '/v1/admin/sites',
          headers: {
            origin: formOrigin,
            'access-control-request-method': 'GET',
          },
        });
        expect(siteOnAdminOptions.headers['access-control-allow-origin']).toBeUndefined();

        const siteOnAdminGet = await app.inject({
          method: 'GET',
          url: '/v1/admin/sites',
          headers: {
            origin: formOrigin,
            authorization: `Bearer ${env.adminApiKey}`,
          },
        });
        expect(siteOnAdminGet.statusCode).toBe(200);
        expect(siteOnAdminGet.headers['access-control-allow-origin']).toBeUndefined();

        // EXTRA_ALLOWED_ORIGINS MUST NOT be allowed on /v1/admin/*
        const extraOnAdmin = await app.inject({
          method: 'OPTIONS',
          url: '/v1/admin/sites',
          headers: {
            origin: 'http://localhost:5173',
            'access-control-request-method': 'GET',
          },
        });
        expect(extraOnAdmin.headers['access-control-allow-origin']).toBeUndefined();

        // Explicit ADMIN_ALLOWED_ORIGINS allowed on /v1/admin/* (credentials: false)
        const adminPreflight = await app.inject({
          method: 'OPTIONS',
          url: '/v1/admin/sites',
          headers: {
            origin: adminOrigin,
            'access-control-request-method': 'GET',
            'access-control-request-headers': 'authorization, content-type',
          },
        });
        expect(adminPreflight.statusCode).toBe(204);
        expect(adminPreflight.headers['access-control-allow-origin']).toBe(adminOrigin);
        expect(adminPreflight.headers['access-control-allow-credentials']).toBeUndefined();

        const adminGet = await app.inject({
          method: 'GET',
          url: '/v1/admin/sites',
          headers: {
            origin: adminOrigin,
            authorization: `Bearer ${env.adminApiKey}`,
          },
        });
        expect(adminGet.statusCode).toBe(200);
        expect(adminGet.headers['access-control-allow-origin']).toBe(adminOrigin);
        expect(adminGet.headers['access-control-allow-credentials']).toBeUndefined();

        // Health routes NEVER return CORS headers
        const healthGet = await app.inject({
          method: 'GET',
          url: '/health',
          headers: { origin: formOrigin },
        });
        expect(healthGet.statusCode).toBe(200);
        expect(healthGet.json()).toEqual({ ok: true, status: 'ok' });
        expect(healthGet.headers['cache-control']).toBe('no-store');
        expect(healthGet.headers['access-control-allow-origin']).toBeUndefined();

        const healthOptions = await app.inject({
          method: 'OPTIONS',
          url: '/health',
          headers: {
            origin: formOrigin,
            'access-control-request-method': 'GET',
          },
        });
        expect(healthOptions.headers['access-control-allow-origin']).toBeUndefined();

        const readyGet = await app.inject({
          method: 'GET',
          url: '/health/ready',
          headers: {
            origin: adminOrigin,
            authorization: `Bearer ${env.healthReadyToken}`,
          },
        });
        expect(readyGet.statusCode).toBe(200);
        expect(readyGet.json()).toEqual({ ok: true, status: 'ready', db: 'ok' });
        expect(readyGet.headers['cache-control']).toBe('no-store');
        expect(readyGet.headers['access-control-allow-origin']).toBeUndefined();
      });

      it('preserves Access-Control-Allow-Origin on 400, 403, 413, 415, and 429 responses for valid site_origins', async () => {
        const suffix = uniqueSuffix();
        const originA = `https://cors-err-a-${suffix}.example.test`;
        const originB = `https://cors-err-b-${suffix}.example.test`;

        const fixtureA = await createSiteFixture({
          slug: `cors-err-a-${suffix}`,
          name: 'CORS Err A',
          referencePrefix: makePrefix('E', suffix),
          origin: originA,
        });
        const fixtureB = await createSiteFixture({
          slug: `cors-err-b-${suffix}`,
          name: 'CORS Err B',
          referencePrefix: makePrefix('F', suffix),
          origin: originB,
        });

        const { verifier } = makeTurnstileMock();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env: makeTestEnv({ RATE_LIMIT_PUBLIC_MAX: '20' }),
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        // 400 (malformed JSON)
        const res400 = await app.inject({
          method: 'POST',
          url: `/v1/forms/${fixtureA.site.slug}/submissions`,
          headers: {
            origin: originA,
            'content-type': 'application/json',
            'idempotency-key': `idem-err400-${suffix}`,
          },
          payload: '{"customerName": ',
        });
        expect(res400.statusCode).toBe(400);
        expect(res400.json()).toEqual({ ok: false, message: 'Invalid JSON request body.' });
        expect(res400.headers['access-control-allow-origin']).toBe(originA);

        // 403 (cross-site mismatch from a valid registered site_origin)
        const res403 = await app.inject({
          method: 'POST',
          url: `/v1/forms/${fixtureB.site.slug}/submissions`,
          headers: {
            origin: originA,
            'content-type': 'application/json',
            'idempotency-key': `idem-err403-${suffix}`,
          },
          payload: validSubmissionBody(),
        });
        expect(res403.statusCode).toBe(403);
        expect(res403.json()).toEqual({ ok: false, message: 'Submission forbidden.' });
        expect(res403.headers['access-control-allow-origin']).toBe(originA);

        // 413 (> 32 KB payload)
        const res413 = await app.inject({
          method: 'POST',
          url: `/v1/forms/${fixtureA.site.slug}/submissions`,
          headers: {
            origin: originA,
            'content-type': 'application/json',
            'idempotency-key': `idem-err413-${suffix}`,
          },
          payload: JSON.stringify({ notes: 'x'.repeat(35_000) }),
        });
        expect(res413.statusCode).toBe(413);
        expect(res413.json()).toEqual({ ok: false, message: 'Request payload is too large.' });
        expect(res413.headers['access-control-allow-origin']).toBe(originA);

        // 415 (non-JSON text/plain)
        const res415 = await app.inject({
          method: 'POST',
          url: `/v1/forms/${fixtureA.site.slug}/submissions`,
          headers: {
            origin: originA,
            'content-type': 'text/plain',
            'idempotency-key': `idem-err415-${suffix}`,
          },
          payload: 'customerName=Alex',
        });
        expect(res415.statusCode).toBe(415);
        expect(res415.json()).toEqual({
          ok: false,
          message: 'Content-Type must be application/json.',
        });
        expect(res415.headers['access-control-allow-origin']).toBe(originA);

        // 429 (rate limit exceeded on dedicated low-cap app)
        const { app: limitedApp } = await mountApp({
          env: makeTestEnv({ RATE_LIMIT_PUBLIC_MAX: '1' }),
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        const firstRes = await limitedApp.inject({
          method: 'POST',
          url: `/v1/forms/${fixtureA.site.slug}/submissions`,
          remoteAddress: '10.0.0.2',
          headers: {
            origin: originA,
            'content-type': 'application/json',
            'idempotency-key': `idem-rl1-${suffix}`,
          },
          payload: validSubmissionBody(),
        });
        expect(firstRes.statusCode).toBe(200);

        const res429 = await limitedApp.inject({
          method: 'POST',
          url: `/v1/forms/${fixtureA.site.slug}/submissions`,
          remoteAddress: '10.0.0.2',
          headers: {
            origin: originA,
            'content-type': 'application/json',
            'idempotency-key': `idem-rl2-${suffix}`,
          },
          payload: validSubmissionBody({ notes: 'Second request' }),
        });
        expect(res429.statusCode).toBe(429);
        expect(res429.json()).toEqual({
          ok: false,
          message: 'Too many requests. Please wait a minute and try again.',
        });
        expect(res429.headers['access-control-allow-origin']).toBe(originA);
      });

      it('honors EXTRA_ALLOWED_ORIGINS only in local dev/test and blocks bypass outside local dev/test', async () => {
        const suffix = uniqueSuffix();
        const extraLocalOrigin = 'http://localhost:4321';
        const extraNonLocalOrigin = `https://extra-${suffix}.example.test`;

        const { site } = await createSiteFixture({
          slug: `extra-orig-${suffix}`,
          name: 'Extra Origins Test',
          referencePrefix: makePrefix('X', suffix),
          origin: `https://registered-${suffix}.example.test`,
        });

        const { verifier } = makeTurnstileMock();
        const { client: resend } = makeResendMock();

        // 1. Local dev/test: EXTRA_ALLOWED_ORIGINS is honored for /v1/forms/*
        const localEnv = makeTestEnv({
          EXTRA_ALLOWED_ORIGINS: extraLocalOrigin,
        });
        expect(localEnv.isLocalDevOrTest).toBe(true);

        const { app: localApp } = await mountApp({
          env: localEnv,
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        const localOptions = await localApp.inject({
          method: 'OPTIONS',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin: extraLocalOrigin,
            'access-control-request-method': 'POST',
          },
        });
        expect(localOptions.headers['access-control-allow-origin']).toBe(extraLocalOrigin);

        const localPost = await localApp.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin: extraLocalOrigin,
            'content-type': 'application/json',
            'idempotency-key': `idem-extra-loc-${suffix}`,
          },
          payload: validSubmissionBody(),
        });
        expect(localPost.statusCode).toBe(200);
        expect(localPost.headers['access-control-allow-origin']).toBe(extraLocalOrigin);

        // 2. Non-local (staging/production): parseEnv rejects EXTRA_ALLOWED_ORIGINS outright
        expect(() =>
          parseEnv({
            NODE_ENV: 'production',
            APP_ENV: 'staging',
            DATABASE_URL: TEST_DATABASE_URL,
            DATABASE_SSL: 'require',
            EXTRA_ALLOWED_ORIGINS: extraNonLocalOrigin,
            ...STRONG_SECRETS,
          }),
        ).toThrow(/EXTRA_ALLOWED_ORIGINS/);

        // 3. Defense-in-depth: even if extraAllowedOrigins were injected on a non-local AppEnv,
        //    neither OriginRegistry nor ingestion honors it.
        const stagingEnv = parseEnv({
          NODE_ENV: 'production',
          APP_ENV: 'staging',
          DATABASE_URL: TEST_DATABASE_URL,
          DATABASE_SSL: 'require',
          LOG_LEVEL: 'silent',
          ...STRONG_SECRETS,
        });
        expect(stagingEnv.isLocalDevOrTest).toBe(false);

        const tamperedNonLocalEnv: AppEnv = {
          ...stagingEnv,
          extraAllowedOrigins: [extraNonLocalOrigin],
        };

        const { app: nonLocalApp } = await mountApp({
          env: tamperedNonLocalEnv,
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        const nonLocalOptions = await nonLocalApp.inject({
          method: 'OPTIONS',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin: extraNonLocalOrigin,
            'access-control-request-method': 'POST',
          },
        });
        expect(nonLocalOptions.headers['access-control-allow-origin']).toBeUndefined();

        const nonLocalPost = await nonLocalApp.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin: extraNonLocalOrigin,
            'content-type': 'application/json',
            'idempotency-key': `idem-extra-prod-${suffix}`,
          },
          payload: validSubmissionBody(),
        });
        expect(nonLocalPost.statusCode).toBe(403);
        expect(nonLocalPost.json()).toEqual({ ok: false, message: 'Submission forbidden.' });
        expect(nonLocalPost.headers['access-control-allow-origin']).toBeUndefined();
      });
    });

    // -----------------------------------------------------------------------
    // 2. Anti-Bot: Honeypot, Turnstile, Rate Limit & Payload Guards
    // -----------------------------------------------------------------------
    describe('Anti-bot: honeypot, Turnstile, rate limit & payload guards', () => {
      it('silently drops honeypot submissions with a bare referenceId and zero DB, Turnstile, or Resend activity', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://honey-${suffix}.example.test`;
        const prefix = makePrefix('H', suffix);
        const { site } = await createSiteFixture({
          slug: `honey-${suffix}`,
          name: 'Honeypot Demo',
          referencePrefix: prefix,
          origin,
          recipients: [{ email: `qa-honey-${suffix}@example.test` }],
        });

        const { verifier, verify } = makeTurnstileMock();
        const { client: resend, sendEmail } = makeResendMock();
        const { app } = await mountApp({
          env: makeTestEnv(),
          turnstile: verifier,
          resend,
        });

        const res = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-honey-${suffix}`,
          },
          payload: validSubmissionBody({ honeypot: 'http://spam.example' }),
        });

        expect(res.statusCode).toBe(200);
        const body = res.json<{ ok: boolean; referenceId: string }>();
        expect(body.ok).toBe(true);
        expect(body.referenceId.startsWith('#')).toBe(false);
        expect(body.referenceId).toMatch(
          new RegExp(`^${prefix}-\\d{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$`),
        );

        expect(verify).not.toHaveBeenCalled();
        expect(sendEmail).not.toHaveBeenCalled();

        const subRows = await handle.db
          .select()
          .from(submissions)
          .where(eq(submissions.siteId, site.id));
        const outboxRows = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, site.id));
        expect(subRows).toHaveLength(0);
        expect(outboxRows).toHaveLength(0);
      });

      it('enforces fail-closed Turnstile verification (missing -> 400, invalid -> 403, unavailable -> 503) and passes expectedHostname/expectedAction', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://turnstile-${suffix}.example.test`;
        const { site } = await createSiteFixture({
          slug: `turn-${suffix}`,
          name: 'Turnstile Site',
          referencePrefix: makePrefix('T', suffix),
          origin,
        });

        const env = makeTestEnv({ TURNSTILE_EXPECTED_ACTION: 'form_submit' });
        const { verifier, verify } = makeTurnstileMock();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env,
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        // Missing turnstileToken -> 400
        const missingTokenBody = validSubmissionBody();
        delete missingTokenBody.turnstileToken;
        const missingRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-t-miss-${suffix}`,
          },
          payload: missingTokenBody,
        });
        expect(missingRes.statusCode).toBe(400);
        expect(missingRes.json()).toEqual({ ok: false, message: 'turnstileToken is required.' });
        expect(verify).not.toHaveBeenCalled();

        // Turnstile invalid -> 403
        verify.mockResolvedValueOnce({
          ok: false,
          reason: 'invalid',
          message: 'Bot verification failed. Please try again.',
          errorCodes: ['invalid-input-response'],
        });
        const invalidRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-t-inv-${suffix}`,
          },
          payload: validSubmissionBody({ turnstileToken: 'bad-token' }),
        });
        expect(invalidRes.statusCode).toBe(403);
        expect(invalidRes.json()).toEqual({
          ok: false,
          message: 'Bot verification failed. Please try again.',
        });

        // Turnstile unavailable -> 503
        verify.mockResolvedValueOnce({
          ok: false,
          reason: 'unavailable',
          message: 'Verification service temporarily unavailable. Please try again.',
        });
        const unavailableRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-t-unavail-${suffix}`,
          },
          payload: validSubmissionBody({ turnstileToken: 'timeout-token' }),
        });
        expect(unavailableRes.statusCode).toBe(503);
        expect(unavailableRes.json()).toEqual({
          ok: false,
          message: 'Verification service temporarily unavailable. Please try again.',
        });

        // Valid Turnstile -> 200 and verify exact expectedHostname + expectedAction
        const okRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          remoteAddress: '10.0.0.5',
          headers: {
            origin,
            'x-forwarded-for': '203.0.113.42',
            'content-type': 'application/json',
            'idempotency-key': `idem-t-ok-${suffix}`,
          },
          payload: validSubmissionBody({ turnstileToken: 'good-token-xyz' }),
        });
        expect(okRes.statusCode).toBe(200);
        expect(verify).toHaveBeenLastCalledWith({
          token: 'good-token-xyz',
          expectedHostname: new URL(origin).hostname,
          expectedAction: env.turnstileExpectedAction,
          remoteIp: '203.0.113.42',
        });

        const subRows = await handle.db
          .select()
          .from(submissions)
          .where(eq(submissions.siteId, site.id));
        expect(subRows).toHaveLength(1);
      });

      it('maps Cloudflare Turnstile server/config error codes to HTTP 503 and logs structured warning without token or secret', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://turnstile-srv-${suffix}.example.test`;
        const { site } = await createSiteFixture({
          slug: `turn-srv-${suffix}`,
          name: 'Turnstile Server Error Site',
          referencePrefix: makePrefix('S', suffix),
          origin,
          recipients: [{ email: `qa-turn-srv-${suffix}@example.test` }],
        });

        const fetchImpl = vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            new Response(
              JSON.stringify({
                success: false,
                'error-codes': ['internal-error'],
              }),
              { status: 200 },
            ),
          )
          .mockResolvedValueOnce(
            new Response(
              JSON.stringify({
                success: false,
                'error-codes': ['invalid-input-secret'],
              }),
              { status: 200 },
            ),
          );

        const verifier = createTurnstileVerifier({
          secretKey: STRONG_SECRETS.TURNSTILE_SECRET_KEY,
          fetchImpl,
        });

        const handleSubmission = createFormSubmissionHandler({
          db: handle.db,
          env: makeTestEnv(),
          turnstile: verifier,
          outboxWorker: makeNoopWorker(),
        });

        const warnSpy = vi.fn();
        const logger: OutboxLogger = {
          ...makeSilentLogger(),
          warn: warnSpy,
        };
        const sentinelToken = `cf-turnstile-secret-sentinel-${suffix}`;

        const res1 = await handleSubmission({
          siteSlug: site.slug,
          originHeader: origin,
          idempotencyKeyHeader: `idem-tsrv-1-${suffix}`,
          rawBody: validSubmissionBody({ turnstileToken: sentinelToken }),
          clientIp: '203.0.113.10',
          userAgentHeader: 'VitestTurnstileAgent/1.0',
          logger,
        });
        expect(res1).toEqual({
          statusCode: 503,
          body: {
            ok: false,
            message: 'Verification service temporarily unavailable. Please try again.',
          },
        });

        const res2 = await handleSubmission({
          siteSlug: site.slug,
          originHeader: origin,
          idempotencyKeyHeader: `idem-tsrv-2-${suffix}`,
          rawBody: validSubmissionBody({ turnstileToken: sentinelToken }),
          clientIp: '203.0.113.10',
          userAgentHeader: 'VitestTurnstileAgent/1.0',
          logger,
        });
        expect(res2).toEqual({
          statusCode: 503,
          body: {
            ok: false,
            message: 'Verification service temporarily unavailable. Please try again.',
          },
        });

        expect(fetchImpl).toHaveBeenCalledTimes(2);
        expect(warnSpy).toHaveBeenCalledTimes(2);
        expect(warnSpy).toHaveBeenNthCalledWith(
          1,
          {
            siteId: site.id,
            siteSlug: site.slug,
            reason: 'unavailable',
            turnstileErrorCodes: ['internal-error'],
          },
          'Turnstile verification unavailable',
        );
        expect(warnSpy).toHaveBeenNthCalledWith(
          2,
          {
            siteId: site.id,
            siteSlug: site.slug,
            reason: 'unavailable',
            turnstileErrorCodes: ['invalid-input-secret'],
          },
          'Turnstile verification unavailable',
        );

        const serializedWarnArgs = JSON.stringify(warnSpy.mock.calls);
        expect(serializedWarnArgs).not.toContain(sentinelToken);
        expect(serializedWarnArgs).not.toContain(STRONG_SECRETS.TURNSTILE_SECRET_KEY);

        const subRows = await handle.db
          .select()
          .from(submissions)
          .where(eq(submissions.siteId, site.id));
        const outboxRows = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, site.id));
        expect(subRows).toHaveLength(0);
        expect(outboxRows).toHaveLength(0);
      });

      it('enforces per-IP rate limiting (429) respecting TRUST_PROXY_HOPS and X-Forwarded-For', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://ratelimit-${suffix}.example.test`;
        const { site } = await createSiteFixture({
          slug: `rl-${suffix}`,
          name: 'Rate Limit Site',
          referencePrefix: makePrefix('R', suffix),
          origin,
        });

        const { verifier } = makeTurnstileMock();
        const { client: resend } = makeResendMock();

        // TRUST_PROXY_HOPS=1 trusts only the rightmost proxy hop (Heroku router), ignoring spoofed leftmost IPs
        const { app } = await mountApp({
          env: makeTestEnv({
            TRUST_PROXY_HOPS: '1',
            RATE_LIMIT_PUBLIC_MAX: '2',
            SUBMISSION_DEDUP_WINDOW_MS: '0',
          }),
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        const r1 = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          remoteAddress: '10.0.0.1',
          headers: {
            origin,
            'x-forwarded-for': '198.51.100.1, 203.0.113.10',
            'content-type': 'application/json',
            'idempotency-key': `idem-ip1-${suffix}`,
          },
          payload: validSubmissionBody({ notes: 'req 1' }),
        });
        expect(r1.statusCode).toBe(200);

        // Spoofed leftmost IP changes, real client IP (203.0.113.10) stays the same
        const r2 = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          remoteAddress: '10.0.0.1',
          headers: {
            origin,
            'x-forwarded-for': '198.51.100.2, 203.0.113.10',
            'content-type': 'application/json',
            'idempotency-key': `idem-ip2-${suffix}`,
          },
          payload: validSubmissionBody({ notes: 'req 2' }),
        });
        expect(r2.statusCode).toBe(200);

        const r3 = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          remoteAddress: '10.0.0.1',
          headers: {
            origin,
            'x-forwarded-for': '198.51.100.3, 203.0.113.10',
            'content-type': 'application/json',
            'idempotency-key': `idem-ip3-${suffix}`,
          },
          payload: validSubmissionBody({ notes: 'req 3' }),
        });
        expect(r3.statusCode).toBe(429);
        expect(r3.json()).toEqual({
          ok: false,
          message: 'Too many requests. Please wait a minute and try again.',
        });

        // A genuinely different client IP behind the same proxy is NOT blocked
        const rOtherClient = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          remoteAddress: '10.0.0.1',
          headers: {
            origin,
            'x-forwarded-for': '203.0.113.99',
            'content-type': 'application/json',
            'idempotency-key': `idem-ip4-${suffix}`,
          },
          payload: validSubmissionBody({ notes: 'other client' }),
        });
        expect(rOtherClient.statusCode).toBe(200);

        // TRUST_PROXY_HOPS=0 ignores X-Forwarded-For and keys strictly on socket remoteAddress
        const { app: noProxyApp } = await mountApp({
          env: makeTestEnv({
            TRUST_PROXY_HOPS: '0',
            RATE_LIMIT_PUBLIC_MAX: '1',
            SUBMISSION_DEDUP_WINDOW_MS: '0',
          }),
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        const np1 = await noProxyApp.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          remoteAddress: '10.0.0.8',
          headers: {
            origin,
            'x-forwarded-for': '203.0.113.50',
            'content-type': 'application/json',
            'idempotency-key': `idem-np1-${suffix}`,
          },
          payload: validSubmissionBody({ notes: 'no proxy 1' }),
        });
        expect(np1.statusCode).toBe(200);

        const np2 = await noProxyApp.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          remoteAddress: '10.0.0.8',
          headers: {
            origin,
            'x-forwarded-for': '203.0.113.51',
            'content-type': 'application/json',
            'idempotency-key': `idem-np2-${suffix}`,
          },
          payload: validSubmissionBody({ notes: 'no proxy 2' }),
        });
        expect(np2.statusCode).toBe(429);
      });

      it('rejects malformed JSON (400), text/plain (415), and > 32KB payloads (413) with uniform { ok: false, message }', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://guards-${suffix}.example.test`;
        const { site } = await createSiteFixture({
          slug: `guards-${suffix}`,
          name: 'Payload Guard Site',
          referencePrefix: makePrefix('G', suffix),
          origin,
        });

        const { verifier } = makeTurnstileMock();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env: makeTestEnv(),
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        const badJson = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-badjson-${suffix}`,
          },
          payload: '{invalid json',
        });
        expect(badJson.statusCode).toBe(400);
        expect(badJson.json()).toEqual({ ok: false, message: 'Invalid JSON request body.' });

        const plainText = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'text/plain',
            'idempotency-key': `idem-plain-${suffix}`,
          },
          payload: 'plain text body',
        });
        expect(plainText.statusCode).toBe(415);
        expect(plainText.json()).toEqual({
          ok: false,
          message: 'Content-Type must be application/json.',
        });

        const oversized = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-huge-${suffix}`,
          },
          payload: JSON.stringify(validSubmissionBody({ notes: 'z'.repeat(34_000) })),
        });
        expect(oversized.statusCode).toBe(413);
        expect(oversized.json()).toEqual({
          ok: false,
          message: 'Request payload is too large.',
        });
      });
    });

    // -----------------------------------------------------------------------
    // 3. Idempotency, Concurrent Races & Sliding-Window Dedup
    // -----------------------------------------------------------------------
    describe('Idempotency, concurrent races & sliding-window dedup', () => {
      it('replays identical (site_id, idempotency_key) with original referenceId, zero PII, zero extra rows, skips Turnstile, and returns 409 on payload conflict', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://idem-${suffix}.example.test`;
        const { site } = await createSiteFixture({
          slug: `idem-${suffix}`,
          name: 'Idempotency Site',
          referencePrefix: makePrefix('I', suffix),
          origin,
          recipients: [{ email: `qa-idem-${suffix}@example.test` }],
        });

        const { verifier, verify } = makeTurnstileMock();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env: makeTestEnv(),
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        const idempotencyKey = `idem-key-${suffix}`;
        const payload = validSubmissionBody({
          customerName: 'Jordan Lee',
          customerEmail: 'jordan@example.test',
          notes: 'Original paint correction request',
        });

        const firstRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': idempotencyKey,
          },
          payload,
        });
        expect(firstRes.statusCode).toBe(200);
        const firstBody = firstRes.json<Record<string, unknown>>();
        expect(Object.keys(firstBody).sort()).toEqual(['ok', 'referenceId']);
        expect(firstBody.ok).toBe(true);
        expect(typeof firstBody.referenceId).toBe('string');
        expect((firstBody.referenceId as string).startsWith('#')).toBe(false);
        expect(verify).toHaveBeenCalledTimes(1);

        // Replay with identical payload (even without a fresh Turnstile token): MUST skip Turnstile
        const replayPayload = { ...payload };
        delete replayPayload.turnstileToken;
        const replayRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': idempotencyKey,
          },
          payload: replayPayload,
        });
        expect(replayRes.statusCode).toBe(200);
        const replayBody = replayRes.json<Record<string, unknown>>();
        expect(Object.keys(replayBody).sort()).toEqual(['ok', 'referenceId']);
        expect(replayBody).toEqual({ ok: true, referenceId: firstBody.referenceId });
        expect(replayRes.body).not.toContain('Jordan Lee');
        expect(replayRes.body).not.toContain('jordan@example.test');
        expect(verify).toHaveBeenCalledTimes(1);

        // Conflict: same Idempotency-Key with modified payload -> 409
        const conflictRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': idempotencyKey,
          },
          payload: { ...payload, notes: 'Tampered payload notes' },
        });
        expect(conflictRes.statusCode).toBe(409);
        expect(conflictRes.json()).toEqual({
          ok: false,
          message: 'Idempotency-Key was already used with a different submission payload.',
        });
        expect(verify).toHaveBeenCalledTimes(1);

        const subRows = await handle.db
          .select()
          .from(submissions)
          .where(eq(submissions.siteId, site.id));
        const outboxRows = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, site.id));
        expect(subRows).toHaveLength(1);
        expect(outboxRows).toHaveLength(1);
      });

      it('resolves 5 concurrent identical submissions with the same Idempotency-Key to 1 submission, 1 outbox row, and identical referenceId', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://race-${suffix}.example.test`;
        const { site } = await createSiteFixture({
          slug: `race-${suffix}`,
          name: 'Race Condition Site',
          referencePrefix: makePrefix('Z', suffix),
          origin,
          recipients: [{ email: `qa-race-${suffix}@example.test` }],
        });

        const { verifier } = makeTurnstileMock();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env: makeTestEnv({
            RATE_LIMIT_PUBLIC_MAX: '50',
            // Disable sliding-window dedup so Postgres UNIQUE (site_id, idempotency_key) 23505 recovery is directly exercised
            SUBMISSION_DEDUP_WINDOW_MS: '0',
          }),
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        const sharedKey = `idem-race-${suffix}`;
        const sharedPayload = validSubmissionBody({ notes: 'Concurrent double-click test' });

        const responses = await Promise.all(
          Array.from({ length: 5 }, () =>
            app.inject({
              method: 'POST',
              url: `/v1/forms/${site.slug}/submissions`,
              headers: {
                origin,
                'content-type': 'application/json',
                'idempotency-key': sharedKey,
              },
              payload: sharedPayload,
            }),
          ),
        );

        const referenceIds = new Set<string>();
        for (const res of responses) {
          expect(res.statusCode).toBe(200);
          const body = res.json<{ ok: boolean; referenceId: string }>();
          expect(body.ok).toBe(true);
          referenceIds.add(body.referenceId);
        }
        expect(referenceIds.size).toBe(1);

        const subRows = await handle.db
          .select()
          .from(submissions)
          .where(eq(submissions.siteId, site.id));
        const outboxRows = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, site.id));
        expect(subRows).toHaveLength(1);
        expect(outboxRows).toHaveLength(1);
        expect(subRows[0]?.referenceId).toBe([...referenceIds][0]);
      });

      it('deduplicates identical payload with a new Idempotency-Key inside sliding window, but creates new submissions when notes, customerEmail, or sourceUrl change', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://dedup-${suffix}.example.test`;
        const { site } = await createSiteFixture({
          slug: `dedup-${suffix}`,
          name: 'Sliding Dedup Site',
          referencePrefix: makePrefix('D', suffix),
          origin,
          recipients: [{ email: `qa-dedup-${suffix}@example.test` }],
        });

        const { verifier } = makeTurnstileMock();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env: makeTestEnv({
            SUBMISSION_DEDUP_WINDOW_MS: '60000',
            RATE_LIMIT_PUBLIC_MAX: '50',
          }),
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        const basePayload = validSubmissionBody({
          customerEmail: 'lead-a@example.test',
          notes: 'Full PPF front clip',
          sourceUrl: `${origin}/ppf`,
        });

        const r1 = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-dd-1-${suffix}`,
          },
          payload: basePayload,
        });
        expect(r1.statusCode).toBe(200);
        const ref1 = r1.json<{ ok: true; referenceId: string }>().referenceId;

        // Identical payload + NEW Idempotency-Key within window -> deduplicated to ref1, 0 new rows
        const r2 = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-dd-2-${suffix}`,
          },
          payload: basePayload,
        });
        expect(r2.statusCode).toBe(200);
        expect(r2.json<{ ok: true; referenceId: string }>().referenceId).toBe(ref1);

        // Modified notes -> new submission
        const rNotes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-dd-3-${suffix}`,
          },
          payload: { ...basePayload, notes: 'Updated: full body PPF + tint' },
        });
        expect(rNotes.statusCode).toBe(200);
        const refNotes = rNotes.json<{ ok: true; referenceId: string }>().referenceId;
        expect(refNotes).not.toBe(ref1);

        // Modified customerEmail -> new submission
        const rEmail = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-dd-4-${suffix}`,
          },
          payload: { ...basePayload, customerEmail: 'lead-b@example.test' },
        });
        expect(rEmail.statusCode).toBe(200);
        const refEmail = rEmail.json<{ ok: true; referenceId: string }>().referenceId;
        expect(refEmail).not.toBe(ref1);
        expect(refEmail).not.toBe(refNotes);

        // Modified sourceUrl -> new submission
        const rSource = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-dd-5-${suffix}`,
          },
          payload: { ...basePayload, sourceUrl: `${origin}/ceramic` },
        });
        expect(rSource.statusCode).toBe(200);
        const refSource = rSource.json<{ ok: true; referenceId: string }>().referenceId;
        expect(new Set([ref1, refNotes, refEmail, refSource]).size).toBe(4);

        const subRows = await handle.db
          .select()
          .from(submissions)
          .where(eq(submissions.siteId, site.id));
        const outboxRows = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, site.id));
        expect(subRows).toHaveLength(4);
        expect(outboxRows).toHaveLength(4);
      });

      it('never merges two different people within the sliding dedup window when customerEmail and notes are empty or omitted', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://dedup-people-${suffix}.example.test`;
        const { site } = await createSiteFixture({
          slug: `dedup-ppl-${suffix}`,
          name: 'Distinct People Dedup Site',
          referencePrefix: makePrefix('P', suffix),
          origin,
          recipients: [{ email: `qa-dedup-ppl-${suffix}@example.test` }],
        });

        const { verifier } = makeTurnstileMock();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env: makeTestEnv({
            SUBMISSION_DEDUP_WINDOW_MS: '60000',
            RATE_LIMIT_PUBLIC_MAX: '50',
          }),
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        // Person A: empty customerEmail, notes, sourceUrl, and payload
        const rPersonA = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-ppl-a-${suffix}`,
          },
          payload: {
            customerName: 'Alex Rivera',
            customerContact: '+1-555-0101',
            customerEmail: '',
            notes: '',
            sourceUrl: '',
            payload: {},
            turnstileToken: 'tok-person-a',
          },
        });
        expect(rPersonA.statusCode).toBe(200);
        const refA = rPersonA.json<{ ok: true; referenceId: string }>().referenceId;

        // Person B: completely different person, also empty email & notes -> MUST NOT merge
        const rPersonB = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-ppl-b-${suffix}`,
          },
          payload: {
            customerName: 'Jordan Lee',
            customerContact: '+1-555-0102',
            customerEmail: '',
            notes: '',
            sourceUrl: '',
            payload: {},
            turnstileToken: 'tok-person-b',
          },
        });
        expect(rPersonB.statusCode).toBe(200);
        const refB = rPersonB.json<{ ok: true; referenceId: string }>().referenceId;

        // Person C: same customerName as Person A, different customerContact, email/notes omitted -> MUST NOT merge
        const rPersonC = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-ppl-c-${suffix}`,
          },
          payload: {
            customerName: 'Alex Rivera',
            customerContact: '+1-555-0199',
            turnstileToken: 'tok-person-c',
          },
        });
        expect(rPersonC.statusCode).toBe(200);
        const refC = rPersonC.json<{ ok: true; referenceId: string }>().referenceId;

        // Person D: different customerName, same customerContact as Person A (e.g. shared line), null email/notes -> MUST NOT merge
        const rPersonD = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-ppl-d-${suffix}`,
          },
          payload: {
            customerName: 'Sam Patel',
            customerContact: '+1-555-0101',
            customerEmail: null,
            notes: null,
            sourceUrl: null,
            payload: {},
            turnstileToken: 'tok-person-d',
          },
        });
        expect(rPersonD.statusCode).toBe(200);
        const refD = rPersonD.json<{ ok: true; referenceId: string }>().referenceId;

        // Person E: same name & contact as Person A, empty email/notes, different payload -> MUST NOT merge
        const rPersonE = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-ppl-e-${suffix}`,
          },
          payload: {
            customerName: 'Alex Rivera',
            customerContact: '+1-555-0101',
            payload: { service: 'Interior Detail' },
            turnstileToken: 'tok-person-e',
          },
        });
        expect(rPersonE.statusCode).toBe(200);
        const refE = rPersonE.json<{ ok: true; referenceId: string }>().referenceId;

        // Person F: same name & contact as Person A, empty email/notes, different formType -> MUST NOT merge
        const rPersonF = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-ppl-f-${suffix}`,
          },
          payload: {
            formType: 'quote',
            customerName: 'Alex Rivera',
            customerContact: '+1-555-0101',
            turnstileToken: 'tok-person-f',
          },
        });
        expect(rPersonF.statusCode).toBe(200);
        const refF = rPersonF.json<{ ok: true; referenceId: string }>().referenceId;

        // Genuine retry by Person A (different casing, omitted optional fields, new Idempotency-Key) -> SHOULD deduplicate to refA
        const rPersonARetry = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-ppl-a-retry-${suffix}`,
          },
          payload: {
            customerName: 'alex rivera',
            customerContact: '+1-555-0101',
            turnstileToken: 'tok-person-a-retry',
          },
        });
        expect(rPersonARetry.statusCode).toBe(200);
        expect(rPersonARetry.json<{ ok: true; referenceId: string }>().referenceId).toBe(refA);

        expect(new Set([refA, refB, refC, refD, refE, refF]).size).toBe(6);

        const subRows = await handle.db
          .select()
          .from(submissions)
          .where(eq(submissions.siteId, site.id));
        const outboxRows = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, site.id));
        expect(subRows).toHaveLength(6);
        expect(outboxRows).toHaveLength(6);
      });

      it('serializes concurrent sliding-window dedup checks across distinct Idempotency-Keys to create exactly 1 submission and 1 outbox row', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://dedup-lock-${suffix}.example.test`;
        const { site } = await createSiteFixture({
          slug: `dedup-lock-${suffix}`,
          name: 'Serialized Dedup Lock Site',
          referencePrefix: makePrefix('D', suffix),
          origin,
          recipients: [{ email: `qa-dedup-lock-${suffix}@example.test` }],
        });

        const { verifier } = makeTurnstileMock();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env: makeTestEnv({
            SUBMISSION_DEDUP_WINDOW_MS: '300000',
            RATE_LIMIT_PUBLIC_MAX: '50',
          }),
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        const identicalBody = validSubmissionBody({
          customerName: 'Concurrent Dedup Lead',
          customerContact: '+1-555-0177',
          customerEmail: 'dedup-race@example.test',
          notes: 'Simultaneous submit with distinct keys',
        });

        const responses = await Promise.all(
          Array.from({ length: 6 }, (_, idx) =>
            app.inject({
              method: 'POST',
              url: `/v1/forms/${site.slug}/submissions`,
              headers: {
                origin,
                'content-type': 'application/json',
                'idempotency-key': `idem-dedup-conc-${idx}-${suffix}`,
              },
              payload: identicalBody,
            }),
          ),
        );

        const refIds: string[] = [];
        for (const res of responses) {
          expect(res.statusCode).toBe(200);
          const body = res.json<{ ok: boolean; referenceId: string }>();
          expect(body.ok).toBe(true);
          expect(typeof body.referenceId).toBe('string');
          refIds.push(body.referenceId);
        }

        expect(refIds).toHaveLength(6);
        expect(new Set(refIds).size).toBe(1);

        const subRows = await handle.db
          .select()
          .from(submissions)
          .where(eq(submissions.siteId, site.id));
        const outboxRows = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, site.id));
        expect(subRows).toHaveLength(1);
        expect(outboxRows).toHaveLength(1);
        expect(subRows[0]?.referenceId).toBe(refIds[0]);
      });
    });

    // -----------------------------------------------------------------------
    // 4. Demo Containment, Daily Caps, Advisory Lock & Live Kill-Switch
    // -----------------------------------------------------------------------
    describe('Demo containment, daily caps & live kill-switch', () => {
      it('routes demo mode ONLY to approved, non-revoked, non-expired test_recipients and never to sites.notification_email', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://demo-only-${suffix}.example.test`;
        const ownerEmail = `owner-real-${suffix}@example.test`;
        const activeEmail1 = `qa-active1-${suffix}@example.test`;
        const activeEmail2 = `qa-active2-${suffix}@example.test`;
        const revokedEmail = `qa-revoked-${suffix}@example.test`;
        const expiredEmail = `qa-expired-${suffix}@example.test`;

        const { site } = await createSiteFixture({
          slug: `demo-only-${suffix}`,
          name: 'Demo Containment Site',
          referencePrefix: makePrefix('M', suffix),
          origin,
          mode: 'demo',
          notificationEmail: ownerEmail,
          recipients: [
            { email: activeEmail1 },
            { email: activeEmail2, expiresAt: new Date(Date.now() + 3_600_000) },
            { email: revokedEmail, revokedAt: new Date(Date.now() - 60_000) },
            { email: expiredEmail, expiresAt: new Date(Date.now() - 60_000) },
          ],
        });

        const env = makeTestEnv();
        const { verifier } = makeTurnstileMock();
        const { client: resend, sendEmail } = makeResendMock();
        const { app } = await mountApp({
          env,
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        const res = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-demo-only-${suffix}`,
          },
          payload: validSubmissionBody(),
        });
        expect(res.statusCode).toBe(200);

        const outboxRows = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, site.id));
        expect(outboxRows).toHaveLength(2);
        expect(outboxRows.map((r) => r.recipientEmail).sort()).toEqual(
          [activeEmail1, activeEmail2].sort(),
        );
        expect(outboxRows.every((r) => r.deliveryMode === 'demo')).toBe(true);

        const worker = trackWorker(
          createOutboxWorker({ db: handle.db, env, resend, logger: makeSilentLogger() }),
        );
        const summary = await worker.drainOnce();
        expect(summary.sent).toBe(2);

        const sentTo = sendEmail.mock.calls.map(([arg]) => arg.to).sort();
        expect(sentTo).toEqual([activeEmail1, activeEmail2].sort());
        expect(sentTo).not.toContain(ownerEmail);
        expect(sentTo).not.toContain(revokedEmail);
        expect(sentTo).not.toContain(expiredEmail);
        expect(sendEmail.mock.calls.every(([arg]) => arg.subject.startsWith('[DEMO] '))).toBe(true);
      });

      it('persists demo submission with 0 outbox rows and 0 Resend calls when 0 active test_recipients exist', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://demo-zero-${suffix}.example.test`;
        const { site } = await createSiteFixture({
          slug: `demo-zero-${suffix}`,
          name: 'Zero Active Recipients',
          referencePrefix: makePrefix('N', suffix),
          origin,
          mode: 'demo',
          notificationEmail: `owner-zero-${suffix}@example.test`,
          recipients: [
            { email: `qa-rev-${suffix}@example.test`, revokedAt: new Date(Date.now() - 60_000) },
            { email: `qa-exp-${suffix}@example.test`, expiresAt: new Date(Date.now() - 60_000) },
          ],
        });

        const { verifier } = makeTurnstileMock();
        const { client: resend, sendEmail } = makeResendMock();
        const { app, outboxWorker } = await mountApp({
          env: makeTestEnv(),
          turnstile: verifier,
          resend,
        });

        const res = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-zero-${suffix}`,
          },
          payload: validSubmissionBody(),
        });
        expect(res.statusCode).toBe(200);
        await outboxWorker?.drainOnce();

        const subRows = await handle.db
          .select()
          .from(submissions)
          .where(eq(submissions.siteId, site.id));
        const outboxRows = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, site.id));
        expect(subRows).toHaveLength(1);
        expect(subRows[0]?.modeAtCapture).toBe('demo');
        expect(outboxRows).toHaveLength(0);
        expect(sendEmail).not.toHaveBeenCalled();
      });

      it('enforces per-site demo_email_daily_limit atomically under concurrent submissions', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://cap-site-${suffix}.example.test`;
        const { site } = await createSiteFixture({
          slug: `cap-site-${suffix}`,
          name: 'Per-Site Cap Demo',
          referencePrefix: makePrefix('P', suffix),
          origin,
          mode: 'demo',
          demoEmailDailyLimit: 2,
          recipients: [{ email: `qa-cap-${suffix}@example.test` }],
        });

        const { verifier } = makeTurnstileMock();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env: makeTestEnv({
            DEMO_EMAIL_GLOBAL_DAILY_LIMIT: '25',
            RATE_LIMIT_PUBLIC_MAX: '50',
            SUBMISSION_DEDUP_WINDOW_MS: '0',
          }),
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        const responses = await Promise.all(
          Array.from({ length: 5 }, (_, idx) =>
            app.inject({
              method: 'POST',
              url: `/v1/forms/${site.slug}/submissions`,
              headers: {
                origin,
                'content-type': 'application/json',
                'idempotency-key': `idem-sitecap-${idx}-${suffix}`,
              },
              payload: validSubmissionBody({ notes: `Concurrent request #${idx}` }),
            }),
          ),
        );

        for (const res of responses) {
          expect(res.statusCode).toBe(200);
        }

        const subRows = await handle.db
          .select()
          .from(submissions)
          .where(eq(submissions.siteId, site.id));
        const outboxRows = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, site.id));
        expect(subRows).toHaveLength(5);
        expect(outboxRows).toHaveLength(2);
      });

      it('enforces global DEMO_EMAIL_GLOBAL_DAILY_LIMIT atomically across two demo sites while never dropping live site delivery', async () => {
        const suffix = uniqueSuffix();
        const originDemo1 = `https://gcap-1-${suffix}.example.test`;
        const originDemo2 = `https://gcap-2-${suffix}.example.test`;
        const originLive = `https://gcap-live-${suffix}.example.test`;
        const liveOwnerEmail = `owner-live-${suffix}@example.test`;

        const demo1 = await createSiteFixture({
          slug: `gcap-1-${suffix}`,
          name: 'Global Cap Demo 1',
          referencePrefix: makePrefix('1', suffix),
          origin: originDemo1,
          mode: 'demo',
          demoEmailDailyLimit: 10,
          recipients: [{ email: `qa-gcap1-${suffix}@example.test` }],
        });
        const demo2 = await createSiteFixture({
          slug: `gcap-2-${suffix}`,
          name: 'Global Cap Demo 2',
          referencePrefix: makePrefix('2', suffix),
          origin: originDemo2,
          mode: 'demo',
          demoEmailDailyLimit: 10,
          recipients: [{ email: `qa-gcap2-${suffix}@example.test` }],
        });
        const liveSite = await createSiteFixture({
          slug: `gcap-live-${suffix}`,
          name: 'Global Cap Live Site',
          referencePrefix: makePrefix('3', suffix),
          origin: originLive,
          mode: 'live',
          notificationEmail: liveOwnerEmail,
          liveEnabledAt: new Date(),
        });

        const prodEnv = makeProdEnv({
          DEMO_EMAIL_GLOBAL_DAILY_LIMIT: '2',
          RATE_LIMIT_PUBLIC_MAX: '50',
          SUBMISSION_DEDUP_WINDOW_MS: '0',
        });

        const { verifier } = makeTurnstileMock();
        const { client: resend, sendEmail } = makeResendMock();
        const { app } = await mountApp({
          env: prodEnv,
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        // 6 concurrent submissions across 2 demo sites against a global cap of 2
        const demoResponses = await Promise.all([
          ...[0, 1, 2].map((i) =>
            app.inject({
              method: 'POST',
              url: `/v1/forms/${demo1.site.slug}/submissions`,
              headers: {
                origin: originDemo1,
                'content-type': 'application/json',
                'idempotency-key': `idem-g1-${i}-${suffix}`,
              },
              payload: validSubmissionBody({ notes: `demo1-${i}` }),
            }),
          ),
          ...[0, 1, 2].map((i) =>
            app.inject({
              method: 'POST',
              url: `/v1/forms/${demo2.site.slug}/submissions`,
              headers: {
                origin: originDemo2,
                'content-type': 'application/json',
                'idempotency-key': `idem-g2-${i}-${suffix}`,
              },
              payload: validSubmissionBody({ notes: `demo2-${i}` }),
            }),
          ),
        ]);

        for (const res of demoResponses) {
          expect(res.statusCode).toBe(200);
        }

        const demoOutboxRows = await handle.db
          .select()
          .from(notificationOutbox)
          .where(inArray(notificationOutbox.siteId, [demo1.site.id, demo2.site.id]));
        expect(demoOutboxRows).toHaveLength(2);

        // Global demo cap is now 100% exhausted — live site MUST still enqueue and deliver!
        const liveRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${liveSite.site.slug}/submissions`,
          headers: {
            origin: originLive,
            'content-type': 'application/json',
            'idempotency-key': `idem-live-ok-${suffix}`,
          },
          payload: validSubmissionBody({ notes: 'High-value live customer inquiry' }),
        });
        expect(liveRes.statusCode).toBe(200);

        const liveOutboxRows = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, liveSite.site.id));
        expect(liveOutboxRows).toHaveLength(1);
        expect(liveOutboxRows[0]?.deliveryMode).toBe('live');
        expect(liveOutboxRows[0]?.testRecipientId).toBeNull();
        expect(liveOutboxRows[0]?.recipientEmail).toBe(liveOwnerEmail);

        const worker = trackWorker(
          createOutboxWorker({
            db: handle.db,
            env: prodEnv,
            resend,
            logger: makeSilentLogger(),
          }),
        );
        const summary = await worker.drainOnce();
        expect(summary.sent).toBe(3);

        const liveCall = sendEmail.mock.calls.find(([arg]) => arg.to === liveOwnerEmail);
        expect(liveCall).toBeDefined();
        expect(liveCall?.[0].subject.startsWith('[DEMO]')).toBe(false);
        expect(worker.hasPendingTimer()).toBe(false);
      });

      it('preserves historical mode immutability when a demo site is promoted to live before delivery', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://immut-${suffix}.example.test`;
        const ownerEmail = `owner-immut-${suffix}@example.test`;
        const qaEmail = `qa-immut-${suffix}@example.test`;

        const { site } = await createSiteFixture({
          slug: `immut-${suffix}`,
          name: 'Historical Mode Site',
          referencePrefix: makePrefix('K', suffix),
          origin,
          mode: 'demo',
          notificationEmail: ownerEmail,
          recipients: [{ email: qaEmail }],
        });

        const prodEnv = makeProdEnv();
        const { verifier } = makeTurnstileMock();
        const { client: resend, sendEmail } = makeResendMock();
        const { app } = await mountApp({
          env: prodEnv,
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        // 1. Capture submission while site is in demo mode
        const submitRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-immut-${suffix}`,
          },
          payload: validSubmissionBody(),
        });
        expect(submitRes.statusCode).toBe(200);

        // 2. Promote site to live BEFORE outbox drains
        const promoteRes = await app.inject({
          method: 'POST',
          url: `/v1/admin/sites/${site.slug}/promote-live`,
          headers: {
            authorization: `Bearer ${prodEnv.adminApiKey}`,
          },
        });
        expect(promoteRes.statusCode).toBe(200);

        // 3. Run worker with ALLOW_LIVE_DELIVERY=true: historical demo row MUST still deliver ONLY to test_recipient
        const worker = trackWorker(
          createOutboxWorker({
            db: handle.db,
            env: prodEnv,
            resend,
            logger: makeSilentLogger(),
          }),
        );
        const summary = await worker.drainOnce();
        expect(summary.sent).toBe(1);
        expect(sendEmail).toHaveBeenCalledTimes(1);
        expect(sendEmail.mock.calls[0]?.[0].to).toBe(qaEmail);
        expect(sendEmail.mock.calls[0]?.[0].to).not.toBe(ownerEmail);
      });

      it('enforces ALLOW_LIVE_DELIVERY=false on live ingestion and cancels pre-existing live pending outbox rows', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://killswitch-${suffix}.example.test`;
        const ownerEmail = `owner-ks-${suffix}@example.test`;

        const { site } = await createSiteFixture({
          slug: `ks-${suffix}`,
          name: 'Kill Switch Live Site',
          referencePrefix: makePrefix('W', suffix),
          origin,
          mode: 'live',
          notificationEmail: ownerEmail,
          liveEnabledAt: new Date(),
        });

        const nonLiveEnv = makeTestEnv({ ALLOW_LIVE_DELIVERY: 'false' });
        expect(nonLiveEnv.allowLiveDelivery).toBe(false);

        const { verifier } = makeTurnstileMock();
        const { client: resend, sendEmail } = makeResendMock();
        const { app } = await mountApp({
          env: nonLiveEnv,
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        // Part A: Live submission persists with mode_at_capture='live' and enqueues 0 outbox rows
        const res = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-ks-${suffix}`,
          },
          payload: validSubmissionBody(),
        });
        expect(res.statusCode).toBe(200);

        const subRows = await handle.db
          .select()
          .from(submissions)
          .where(eq(submissions.siteId, site.id));
        expect(subRows).toHaveLength(1);
        expect(subRows[0]?.modeAtCapture).toBe('live');

        const initialOutbox = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, site.id));
        expect(initialOutbox).toHaveLength(0);

        // Part B: Pre-existing pending live outbox row gets cancelled by worker with 0 Resend calls
        const [preExisting] = await handle.db
          .insert(notificationOutbox)
          .values({
            siteId: site.id,
            submissionId: subRows[0]!.id,
            deliveryMode: 'live',
            testRecipientId: null,
            recipientEmail: ownerEmail,
            status: 'pending',
            payload: { referenceId: subRows[0]!.referenceId },
          })
          .returning();
        expect(preExisting).toBeDefined();

        const worker = trackWorker(
          createOutboxWorker({
            db: handle.db,
            env: nonLiveEnv,
            resend,
            logger: makeSilentLogger(),
          }),
        );
        const summary = await worker.drainOnce();
        expect(summary.cancelled).toBe(1);
        expect(summary.sent).toBe(0);
        expect(sendEmail).not.toHaveBeenCalled();

        const [afterRow] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, preExisting!.id));
        expect(afterRow?.status).toBe('cancelled');
        expect(afterRow?.sentAt).toBeNull();
        expect(worker.hasPendingTimer()).toBe(false);
      });
    });

    // -----------------------------------------------------------------------
    // 5. Transactional Outbox Worker
    // -----------------------------------------------------------------------
    describe('Transactional outbox worker: delivery, retries, lease reclaim, pre-send re-check, zero-idle, graceful stop & email hygiene', () => {
      it('delivers outbox notification with outbox.id as Resend idempotencyKey and leaves zero pending timers once drained', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://worker-ok-${suffix}.example.test`;
        const qaEmail = `qa-wok-${suffix}@example.test`;

        const { site } = await createSiteFixture({
          slug: `wok-${suffix}`,
          name: 'Worker OK Site',
          referencePrefix: makePrefix('V', suffix),
          origin,
          recipients: [{ email: qaEmail }],
        });

        const env = makeTestEnv();
        const { verifier } = makeTurnstileMock();
        const { client: resend, sendEmail } = makeResendMock(async () => ({
          ok: true,
          messageId: 're_delivered_999',
        }));

        const { app, outboxWorker } = await mountApp({
          env,
          turnstile: verifier,
          resend,
        });

        const res = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-wok-${suffix}`,
          },
          payload: validSubmissionBody(),
        });
        expect(res.statusCode).toBe(200);

        await outboxWorker!.drainOnce();

        const outboxRows = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, site.id));
        expect(outboxRows).toHaveLength(1);

        const row = outboxRows[0]!;
        expect(row.status).toBe('sent');
        expect(row.sentAt).toBeInstanceOf(Date);
        expect(row.providerMessageId).toBe('re_delivered_999');
        expect(row.leasedUntil).toBeNull();
        expect(row.lastError).toBeNull();
        expect(row.attempts).toBe(1);

        expect(sendEmail).toHaveBeenCalledTimes(1);
        expect(sendEmail.mock.calls[0]?.[0].idempotencyKey).toBe(row.id);
        expect(sendEmail.mock.calls[0]?.[0].to).toBe(qaEmail);

        // Zero-idle Neon scale-to-zero guarantee
        expect(outboxWorker!.hasPendingTimer()).toBe(false);
      });

      it('retries transient 429/5xx failures with backoff and transitions to dead_letter after hitting max_attempts', async () => {
        const suffix = uniqueSuffix();
        const qaEmail = `qa-retry-${suffix}@example.test`;
        const { site, recipientIds } = await createSiteFixture({
          slug: `retry-${suffix}`,
          name: 'Retry Backoff Site',
          referencePrefix: makePrefix('Y', suffix),
          recipients: [{ email: qaEmail }],
        });

        let currentTime = new Date('2026-06-15T12:00:00.000Z');
        const now = () => currentTime;

        const refId = generateReferenceId(site.referencePrefix, currentTime);
        const [sub] = await handle.db
          .insert(submissions)
          .values({
            siteId: site.id,
            formType: 'contact',
            referenceId: refId,
            modeAtCapture: 'demo',
            customerName: 'Retry Customer',
            customerContact: '+1-555-0199',
            idempotencyKey: `idem-retry-${suffix}`,
            requestHash: 'b'.repeat(64),
            createdAt: currentTime,
          })
          .returning();

        const [outboxRow] = await handle.db
          .insert(notificationOutbox)
          .values({
            siteId: site.id,
            submissionId: sub!.id,
            deliveryMode: 'demo',
            testRecipientId: recipientIds[0]!,
            recipientEmail: qaEmail,
            status: 'pending',
            maxAttempts: 2,
            nextAttemptAt: currentTime,
            createdAt: currentTime,
            updatedAt: currentTime,
            payload: { referenceId: refId },
          })
          .returning();

        const { client: resend, sendEmail } = makeResendMock();
        sendEmail
          .mockResolvedValueOnce({
            ok: false,
            retryable: true,
            statusCode: 429,
            retryAfterMs: 30_000,
            error: 'Resend API rate limited (HTTP 429).',
          })
          .mockResolvedValueOnce({
            ok: false,
            retryable: true,
            statusCode: 503,
            error: 'Resend API temporary failure (HTTP 503).',
          });

        const worker = trackWorker(
          createOutboxWorker({
            db: handle.db,
            env: makeTestEnv(),
            resend,
            logger: makeSilentLogger(),
            baseBackoffMs: 5_000,
            now,
          }),
        );

        // Attempt 1: transient 429 -> pending with future nextAttemptAt and wake timer armed
        const drain1 = await worker.drainOnce();
        expect(drain1.retried).toBe(1);
        expect(drain1.deadLettered).toBe(0);

        const [afterAttempt1] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, outboxRow!.id));
        expect(afterAttempt1?.status).toBe('pending');
        expect(afterAttempt1?.attempts).toBe(1);
        expect(afterAttempt1?.leasedUntil).toBeNull();
        expect(afterAttempt1?.nextAttemptAt.getTime()).toBe(currentTime.getTime() + 30_000);
        expect(afterAttempt1?.lastError).toContain('429');
        expect(worker.hasPendingTimer()).toBe(true);

        // Advance clock past backoff -> Attempt 2 hits max_attempts -> dead_letter & timer cleared
        currentTime = new Date(currentTime.getTime() + 35_000);
        const drain2 = await worker.drainOnce();
        expect(drain2.deadLettered).toBe(1);
        expect(drain2.retried).toBe(0);

        const [afterAttempt2] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, outboxRow!.id));
        expect(afterAttempt2?.status).toBe('dead_letter');
        expect(afterAttempt2?.attempts).toBe(2);
        expect(afterAttempt2?.leasedUntil).toBeNull();
        expect(afterAttempt2?.lastError).toContain('503');
        expect(worker.hasPendingTimer()).toBe(false);
      });

      it('transitions permanent non-retryable 4xx Resend failures directly to dead_letter', async () => {
        const suffix = uniqueSuffix();
        const qaEmail = `qa-perm4xx-${suffix}@example.test`;
        const { site, recipientIds } = await createSiteFixture({
          slug: `perm4xx-${suffix}`,
          name: 'Permanent 4xx Site',
          referencePrefix: makePrefix('Q', suffix),
          recipients: [{ email: qaEmail }],
        });

        const refId = generateReferenceId(site.referencePrefix);
        const [sub] = await handle.db
          .insert(submissions)
          .values({
            siteId: site.id,
            formType: 'contact',
            referenceId: refId,
            modeAtCapture: 'demo',
            customerName: 'Perm Fail',
            customerContact: '+1-555-0111',
            idempotencyKey: `idem-4xx-${suffix}`,
            requestHash: 'c'.repeat(64),
          })
          .returning();

        const [outboxRow] = await handle.db
          .insert(notificationOutbox)
          .values({
            siteId: site.id,
            submissionId: sub!.id,
            deliveryMode: 'demo',
            testRecipientId: recipientIds[0]!,
            recipientEmail: qaEmail,
            status: 'pending',
            maxAttempts: 5,
            payload: { referenceId: refId },
          })
          .returning();

        const { client: resend } = makeResendMock(async () => ({
          ok: false,
          retryable: false,
          statusCode: 422,
          error: 'Resend API rejected request (HTTP 422: validation_error).',
        }));

        const worker = trackWorker(
          createOutboxWorker({
            db: handle.db,
            env: makeTestEnv(),
            resend,
            logger: makeSilentLogger(),
          }),
        );

        const summary = await worker.drainOnce();
        expect(summary.deadLettered).toBe(1);
        expect(summary.retried).toBe(0);

        const [afterRow] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, outboxRow!.id));
        expect(afterRow?.status).toBe('dead_letter');
        expect(afterRow?.attempts).toBe(1);
        expect(afterRow?.lastError).toContain('422');
        expect(worker.hasPendingTimer()).toBe(false);
      });

      it('reclaims expired processing leases on worker.start() and delivers with original outbox.id as idempotencyKey', async () => {
        const suffix = uniqueSuffix();
        const qaEmail = `qa-reclaim-${suffix}@example.test`;
        const { site, recipientIds } = await createSiteFixture({
          slug: `reclaim-${suffix}`,
          name: 'Lease Reclaim Site',
          referencePrefix: makePrefix('L', suffix),
          recipients: [{ email: qaEmail }],
        });

        const refId = generateReferenceId(site.referencePrefix);
        const [sub] = await handle.db
          .insert(submissions)
          .values({
            siteId: site.id,
            formType: 'contact',
            referenceId: refId,
            modeAtCapture: 'demo',
            customerName: 'Crash Recovery',
            customerContact: '+1-555-0122',
            idempotencyKey: `idem-reclaim-${suffix}`,
            requestHash: 'd'.repeat(64),
          })
          .returning();

        const [staleRow] = await handle.db
          .insert(notificationOutbox)
          .values({
            siteId: site.id,
            submissionId: sub!.id,
            deliveryMode: 'demo',
            testRecipientId: recipientIds[0]!,
            recipientEmail: qaEmail,
            status: 'processing',
            attempts: 0,
            maxAttempts: 5,
            leasedUntil: sql`now() - interval '2 minutes'`,
            payload: { referenceId: refId },
          })
          .returning();

        const { client: resend, sendEmail } = makeResendMock(async () => ({
          ok: true,
          messageId: 're_reclaimed_ok',
        }));

        const worker = trackWorker(
          createOutboxWorker({
            db: handle.db,
            env: makeTestEnv(),
            resend,
            logger: makeSilentLogger(),
          }),
        );

        await worker.start();

        expect(sendEmail).toHaveBeenCalledTimes(1);
        expect(sendEmail.mock.calls[0]?.[0].idempotencyKey).toBe(staleRow!.id);
        expect(sendEmail.mock.calls[0]?.[0].to).toBe(qaEmail);

        const [afterRow] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, staleRow!.id));
        expect(afterRow?.status).toBe('sent');
        expect(afterRow?.providerMessageId).toBe('re_reclaimed_ok');
        expect(afterRow?.sentAt).toBeInstanceOf(Date);
        expect(afterRow?.leasedUntil).toBeNull();
        expect(worker.hasPendingTimer()).toBe(false);
      });

      it('cancels queued demo outbox rows on pre-send re-check when recipient is revoked/expired or site is disabled', async () => {
        const suffix = uniqueSuffix();
        const originA = `https://presend-a-${suffix}.example.test`;
        const originB = `https://presend-b-${suffix}.example.test`;
        const emailRevoke = `qa-prerev-${suffix}@example.test`;
        const emailExpire = `qa-preexp-${suffix}@example.test`;
        const emailDisable = `qa-predis-${suffix}@example.test`;

        const fixtureA = await createSiteFixture({
          slug: `presend-a-${suffix}`,
          name: 'Pre-Send Recipient Site',
          referencePrefix: makePrefix('4', suffix),
          origin: originA,
          recipients: [{ email: emailRevoke }, { email: emailExpire }],
        });
        const fixtureB = await createSiteFixture({
          slug: `presend-b-${suffix}`,
          name: 'Pre-Send Disabled Site',
          referencePrefix: makePrefix('5', suffix),
          origin: originB,
          recipients: [{ email: emailDisable }],
        });

        const env = makeTestEnv();
        const { verifier } = makeTurnstileMock();
        const { client: resend, sendEmail } = makeResendMock();
        const { app } = await mountApp({
          env,
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        // Queue 2 demo outbox rows on Site A + 1 demo outbox row on Site B
        const rA = await app.inject({
          method: 'POST',
          url: `/v1/forms/${fixtureA.site.slug}/submissions`,
          headers: {
            origin: originA,
            'content-type': 'application/json',
            'idempotency-key': `idem-presend-a-${suffix}`,
          },
          payload: validSubmissionBody(),
        });
        expect(rA.statusCode).toBe(200);

        const rB = await app.inject({
          method: 'POST',
          url: `/v1/forms/${fixtureB.site.slug}/submissions`,
          headers: {
            origin: originB,
            'content-type': 'application/json',
            'idempotency-key': `idem-presend-b-${suffix}`,
          },
          payload: validSubmissionBody(),
        });
        expect(rB.statusCode).toBe(200);

        // Mutate state BEFORE worker drains: revoke recipient 1, expire recipient 2, disable Site B
        await handle.db
          .update(testRecipients)
          .set({ revokedAt: new Date(Date.now() - 1_000) })
          .where(eq(testRecipients.id, fixtureA.recipientIds[0]!));

        await handle.db
          .update(testRecipients)
          .set({ expiresAt: new Date(Date.now() - 60_000) })
          .where(eq(testRecipients.id, fixtureA.recipientIds[1]!));

        await handle.db
          .update(sites)
          .set({ mode: 'disabled' })
          .where(eq(sites.id, fixtureB.site.id));

        const worker = trackWorker(
          createOutboxWorker({
            db: handle.db,
            env,
            resend,
            logger: makeSilentLogger(),
          }),
        );

        const summary = await worker.drainOnce();
        expect(summary.cancelled).toBe(3);
        expect(summary.sent).toBe(0);
        expect(sendEmail).not.toHaveBeenCalled();

        const rows = await handle.db
          .select()
          .from(notificationOutbox)
          .where(inArray(notificationOutbox.siteId, [fixtureA.site.id, fixtureB.site.id]));
        expect(rows).toHaveLength(3);
        expect(rows.every((r) => r.status === 'cancelled')).toBe(true);
        expect(worker.hasPendingTimer()).toBe(false);
      });

      it('drains in-flight Resend sends cleanly during graceful stop() before resolving', async () => {
        const suffix = uniqueSuffix();
        const qaEmail = `qa-stop-${suffix}@example.test`;
        const { site, recipientIds } = await createSiteFixture({
          slug: `stop-${suffix}`,
          name: 'Graceful Stop Site',
          referencePrefix: makePrefix('6', suffix),
          recipients: [{ email: qaEmail }],
        });

        const refId = generateReferenceId(site.referencePrefix);
        const [sub] = await handle.db
          .insert(submissions)
          .values({
            siteId: site.id,
            formType: 'contact',
            referenceId: refId,
            modeAtCapture: 'demo',
            customerName: 'Graceful Shutdown',
            customerContact: '+1-555-0133',
            idempotencyKey: `idem-stop-${suffix}`,
            requestHash: 'e'.repeat(64),
          })
          .returning();

        const [outboxRow] = await handle.db
          .insert(notificationOutbox)
          .values({
            siteId: site.id,
            submissionId: sub!.id,
            deliveryMode: 'demo',
            testRecipientId: recipientIds[0]!,
            recipientEmail: qaEmail,
            status: 'pending',
            payload: { referenceId: refId },
          })
          .returning();

        let markSendStarted: () => void = () => {};
        const sendStarted = new Promise<void>((resolve) => {
          markSendStarted = resolve;
        });
        let sendCompleted = false;

        const { client: resend } = makeResendMock(async () => {
          markSendStarted();
          await new Promise((resolve) => setTimeout(resolve, 150));
          sendCompleted = true;
          return { ok: true, messageId: 're_graceful_done' };
        });

        const worker = trackWorker(
          createOutboxWorker({
            db: handle.db,
            env: makeTestEnv(),
            resend,
            logger: makeSilentLogger(),
          }),
        );

        worker.nudge();
        await sendStarted;

        // Call stop(5_000) while Resend request is actively in-flight
        await worker.stop(5_000);

        expect(sendCompleted).toBe(true);
        const [afterRow] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, outboxRow!.id));
        expect(afterRow?.status).toBe('sent');
        expect(afterRow?.providerMessageId).toBe('re_graceful_done');
        expect(afterRow?.sentAt).toBeInstanceOf(Date);
        expect(worker.hasPendingTimer()).toBe(false);
      });

      it('enforces email hygiene: blank customerEmail -> null/no replyTo, valid customerEmail -> normalized replyTo, bare referenceId, CRLF/multi-address rejected', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://hygiene-${suffix}.example.test`;
        const qaEmail = `qa-hygiene-${suffix}@example.test`;
        const { site } = await createSiteFixture({
          slug: `hygiene-${suffix}`,
          name: 'Email Hygiene Site',
          referencePrefix: makePrefix('7', suffix),
          origin,
          recipients: [{ email: qaEmail }],
        });

        const env = makeTestEnv({ SUBMISSION_DEDUP_WINDOW_MS: '0' });
        const { verifier } = makeTurnstileMock();
        const { client: resend, sendEmail } = makeResendMock();
        const { app } = await mountApp({
          env,
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        // 1. Blank customerEmail: "" -> saved as null, replyTo omitted
        const blankEmailRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-hyg-blank-${suffix}`,
          },
          payload: validSubmissionBody({ customerEmail: '' }),
        });
        expect(blankEmailRes.statusCode).toBe(200);
        const blankRefId = blankEmailRes.json<{ ok: true; referenceId: string }>().referenceId;
        expect(blankRefId.startsWith('#')).toBe(false);

        // 2. Valid mixed-case customerEmail -> normalized lowercase replyTo
        const validEmailRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-hyg-valid-${suffix}`,
          },
          payload: validSubmissionBody({
            customerEmail: '  Mixed.Case@Example.TEST  ',
            notes: 'With valid email',
          }),
        });
        expect(validEmailRes.statusCode).toBe(200);
        const validRefId = validEmailRes.json<{ ok: true; referenceId: string }>().referenceId;
        expect(validRefId.startsWith('#')).toBe(false);

        // 3. CRLF / multi-address customerEmail -> rejected with 400
        const crlfRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-hyg-crlf-${suffix}`,
          },
          payload: validSubmissionBody({
            customerEmail: 'victim@example.test\r\nBcc: attacker@example.test',
          }),
        });
        expect(crlfRes.statusCode).toBe(400);
        expect(crlfRes.json<{ ok: boolean }>().ok).toBe(false);

        const multiAddrRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-hyg-multi-${suffix}`,
          },
          payload: validSubmissionBody({
            customerEmail: 'a@example.test, b@example.test',
          }),
        });
        expect(multiAddrRes.statusCode).toBe(400);
        expect(multiAddrRes.json<{ ok: boolean }>().ok).toBe(false);

        // Verify persisted submissions
        const [blankSub] = await handle.db
          .select()
          .from(submissions)
          .where(eq(submissions.referenceId, blankRefId));
        const [validSub] = await handle.db
          .select()
          .from(submissions)
          .where(eq(submissions.referenceId, validRefId));
        expect(blankSub?.customerEmail).toBeNull();
        expect(validSub?.customerEmail).toBe('mixed.case@example.test');

        // Drain via worker and verify rendered Resend payloads
        const worker = trackWorker(
          createOutboxWorker({
            db: handle.db,
            env,
            resend,
            logger: makeSilentLogger(),
          }),
        );
        const summary = await worker.drainOnce();
        expect(summary.sent).toBe(2);
        expect(sendEmail).toHaveBeenCalledTimes(2);

        const blankEmailCall = sendEmail.mock.calls.find(([arg]) =>
          arg.subject.includes(`(${blankRefId})`),
        )?.[0];
        const validEmailCall = sendEmail.mock.calls.find(([arg]) =>
          arg.subject.includes(`(${validRefId})`),
        )?.[0];

        expect(blankEmailCall).toBeDefined();
        expect(blankEmailCall?.replyTo).toBeUndefined();
        expect(blankEmailCall?.subject).not.toContain(`#${blankRefId}`);

        expect(validEmailCall).toBeDefined();
        expect(validEmailCall?.replyTo).toBe('mixed.case@example.test');
        expect(validEmailCall?.subject).not.toContain(`#${validRefId}`);
      });

      it('rolls back submissions atomically if notification_outbox insert fails in the same transaction', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://rollback-${suffix}.example.test`;
        const qaEmail = `qa-rollback-${suffix}@example.test`;
        const { site } = await createSiteFixture({
          slug: `rollback-${suffix}`,
          name: 'Rollback Atomicity Site',
          referencePrefix: makePrefix('R', suffix),
          origin,
          recipients: [{ email: qaEmail }],
        });

        const triggerFnName = `test_fail_outbox_${suffix}`;
        const triggerName = `trg_fail_outbox_${suffix}`;
        const env = makeTestEnv({ SUBMISSION_DEDUP_WINDOW_MS: '0' });
        const { verifier } = makeTurnstileMock();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env,
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
        });

        await handle.pool.query(`
          CREATE OR REPLACE FUNCTION public.${triggerFnName}() RETURNS trigger AS $$
          BEGIN
            IF NEW.site_id = '${site.id}'::uuid THEN
              RAISE EXCEPTION 'simulated outbox insert failure';
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql;
        `);
        await handle.pool.query(`
          CREATE TRIGGER ${triggerName}
          BEFORE INSERT ON public.notification_outbox
          FOR EACH ROW
          EXECUTE FUNCTION public.${triggerFnName}();
        `);

        try {
          const res = await app.inject({
            method: 'POST',
            url: `/v1/forms/${site.slug}/submissions`,
            headers: {
              origin,
              'content-type': 'application/json',
              'idempotency-key': `idem-rollback-${suffix}`,
            },
            payload: validSubmissionBody(),
          });

          expect(res.statusCode).toBe(500);
          expect(res.json()).toEqual({
            ok: false,
            message: 'Something went wrong while processing your request. Please try again.',
          });
          expect(res.body).not.toContain('simulated outbox insert failure');

          const persistedSubs = await handle.db
            .select()
            .from(submissions)
            .where(eq(submissions.siteId, site.id));
          const persistedOutbox = await handle.db
            .select()
            .from(notificationOutbox)
            .where(eq(notificationOutbox.siteId, site.id));

          expect(persistedSubs).toHaveLength(0);
          expect(persistedOutbox).toHaveLength(0);
        } finally {
          await handle.pool.query(
            `DROP TRIGGER IF EXISTS ${triggerName} ON public.notification_outbox;`,
          );
          await handle.pool.query(`DROP FUNCTION IF EXISTS public.${triggerFnName}();`);
        }
      });

      it('prevents stale workers from clobbering reclaimed outbox rows via leased_until fencing across sent, retryable, and dead_letter outcomes', async () => {
        const suffix = uniqueSuffix();
        const qaEmail = `qa-fence-${suffix}@example.test`;
        const { site, recipientIds } = await createSiteFixture({
          slug: `fence-${suffix}`,
          name: 'Lease Fencing Site',
          referencePrefix: makePrefix('F', suffix),
          recipients: [{ email: qaEmail }],
        });

        let currentTime = new Date('2026-06-15T12:00:00.000Z');
        const now = () => currentTime;

        async function insertPendingRow(tag: string) {
          const refId = generateReferenceId(site.referencePrefix, currentTime);
          const [sub] = await handle.db
            .insert(submissions)
            .values({
              siteId: site.id,
              formType: 'contact',
              referenceId: refId,
              modeAtCapture: 'demo',
              customerName: `Fence Customer ${tag}`,
              customerContact: '+1-555-0144',
              idempotencyKey: `idem-fence-${tag}-${suffix}`,
              requestHash: crypto.createHash('sha256').update(`${tag}-${suffix}`).digest('hex'),
              createdAt: currentTime,
            })
            .returning();

          const [outboxRow] = await handle.db
            .insert(notificationOutbox)
            .values({
              siteId: site.id,
              submissionId: sub!.id,
              deliveryMode: 'demo',
              testRecipientId: recipientIds[0]!,
              recipientEmail: qaEmail,
              status: 'pending',
              attempts: 0,
              maxAttempts: 5,
              nextAttemptAt: currentTime,
              createdAt: currentTime,
              updatedAt: currentTime,
              payload: { referenceId: refId },
            })
            .returning();

          return outboxRow!;
        }

        // Case 1: Stale Worker A returns { ok: true } after Worker B already reclaimed and delivered
        {
          const row = await insertPendingRow('sent');

          let markAStarted!: () => void;
          const workerAStarted = new Promise<void>((resolve) => {
            markAStarted = resolve;
          });
          let releaseWorkerA!: (result: ResendSendResult) => void;
          const workerAGate = new Promise<ResendSendResult>((resolve) => {
            releaseWorkerA = resolve;
          });

          const warnSpyA = vi.fn();
          const loggerA: OutboxLogger = { ...makeSilentLogger(), warn: warnSpyA };
          const { client: resendA } = makeResendMock(async () => {
            markAStarted();
            return workerAGate;
          });
          const { client: resendB } = makeResendMock(async () => ({
            ok: true,
            messageId: 're_worker_b',
          }));

          const workerA = trackWorker(
            createOutboxWorker({
              db: handle.db,
              env: makeTestEnv(),
              resend: resendA,
              logger: loggerA,
              leaseMs: 5_000,
              now,
            }),
          );
          const workerB = trackWorker(
            createOutboxWorker({
              db: handle.db,
              env: makeTestEnv(),
              resend: resendB,
              logger: makeSilentLogger(),
              leaseMs: 60_000,
              now,
            }),
          );

          const drainA = workerA.drainOnce();
          await workerAStarted;

          // Advance past Worker A's 5s lease so Worker B reclaims and completes delivery
          currentTime = new Date(currentTime.getTime() + 10_000);
          const summaryB = await workerB.drainOnce();
          expect(summaryB.reclaimed).toBe(1);
          expect(summaryB.sent).toBe(1);

          // Unblock stale Worker A with a stale success result
          releaseWorkerA({ ok: true, messageId: 're_worker_a_stale' });
          const summaryA = await drainA;
          expect(summaryA.sent).toBe(0);
          expect(summaryA.retried).toBe(0);
          expect(summaryA.deadLettered).toBe(0);
          expect(warnSpyA).toHaveBeenCalledWith(
            expect.objectContaining({
              outboxId: row.id,
              attemptedStatus: 'sent',
            }),
            'Lost outbox lease before recording delivery outcome',
          );

          const [persisted] = await handle.db
            .select()
            .from(notificationOutbox)
            .where(eq(notificationOutbox.id, row.id));
          expect(persisted?.status).toBe('sent');
          expect(persisted?.providerMessageId).toBe('re_worker_b');
          expect(persisted?.attempts).toBe(2);
          expect(persisted?.leasedUntil).toBeNull();
          expect(persisted?.lastError).toBeNull();
        }

        // Case 2 & Case 3: While Worker B holds the reclaimed 'processing' lease in-flight,
        // stale Worker A returning retryable 503 or non-retryable 422 dead_letter MUST NOT clobber Worker B.
        const staleFailureCases: Array<{
          tag: string;
          staleResult: ResendSendResult;
          expectedAttemptedStatus: 'pending' | 'dead_letter';
          winnerMessageId: string;
        }> = [
          {
            tag: 'retryable',
            staleResult: {
              ok: false,
              retryable: true,
              statusCode: 503,
              error: 'Resend API temporary failure (HTTP 503).',
            },
            expectedAttemptedStatus: 'pending',
            winnerMessageId: 're_worker_b_after_retryable',
          },
          {
            tag: 'deadletter',
            staleResult: {
              ok: false,
              retryable: false,
              statusCode: 422,
              error: 'Resend API rejected request (HTTP 422: validation_error).',
            },
            expectedAttemptedStatus: 'dead_letter',
            winnerMessageId: 're_worker_b_after_deadletter',
          },
        ];

        for (const testCase of staleFailureCases) {
          currentTime = new Date(currentTime.getTime() + 10_000);
          const row = await insertPendingRow(testCase.tag);

          let markAStarted!: () => void;
          const workerAStarted = new Promise<void>((resolve) => {
            markAStarted = resolve;
          });
          let releaseWorkerA!: (result: ResendSendResult) => void;
          const workerAGate = new Promise<ResendSendResult>((resolve) => {
            releaseWorkerA = resolve;
          });

          let markBStarted!: () => void;
          const workerBStarted = new Promise<void>((resolve) => {
            markBStarted = resolve;
          });
          let releaseWorkerB!: (result: ResendSendResult) => void;
          const workerBGate = new Promise<ResendSendResult>((resolve) => {
            releaseWorkerB = resolve;
          });

          const warnSpyA = vi.fn();
          const loggerA: OutboxLogger = { ...makeSilentLogger(), warn: warnSpyA };

          const workerA = trackWorker(
            createOutboxWorker({
              db: handle.db,
              env: makeTestEnv(),
              resend: makeResendMock(async () => {
                markAStarted();
                return workerAGate;
              }).client,
              logger: loggerA,
              leaseMs: 5_000,
              now,
            }),
          );
          const workerB = trackWorker(
            createOutboxWorker({
              db: handle.db,
              env: makeTestEnv(),
              resend: makeResendMock(async () => {
                markBStarted();
                return workerBGate;
              }).client,
              logger: makeSilentLogger(),
              leaseMs: 60_000,
              now,
            }),
          );

          const drainA = workerA.drainOnce();
          await workerAStarted;

          // Advance past Worker A's lease and let Worker B reclaim & pause in-flight
          currentTime = new Date(currentTime.getTime() + 10_000);
          const drainB = workerB.drainOnce();
          await workerBStarted;

          // Stale Worker A finishes with an error while Worker B holds the active 'processing' lease
          releaseWorkerA(testCase.staleResult);
          const summaryA = await drainA;
          await workerA.stop(5_000);

          expect(summaryA.sent).toBe(0);
          expect(summaryA.retried).toBe(0);
          expect(summaryA.deadLettered).toBe(0);
          expect(warnSpyA).toHaveBeenCalledWith(
            expect.objectContaining({
              outboxId: row.id,
              attemptedStatus: testCase.expectedAttemptedStatus,
            }),
            'Lost outbox lease before recording delivery outcome',
          );

          // Row must still belong to Worker B in 'processing' state
          const [midFlight] = await handle.db
            .select()
            .from(notificationOutbox)
            .where(eq(notificationOutbox.id, row.id));
          expect(midFlight?.status).toBe('processing');
          expect(midFlight?.attempts).toBe(1);
          expect(midFlight?.leasedUntil).toBeInstanceOf(Date);

          // Now Worker B finishes successfully and records the final state
          releaseWorkerB({ ok: true, messageId: testCase.winnerMessageId });
          const summaryB = await drainB;
          expect(summaryB.reclaimed).toBe(1);
          expect(summaryB.sent).toBe(1);

          const [afterB] = await handle.db
            .select()
            .from(notificationOutbox)
            .where(eq(notificationOutbox.id, row.id));
          expect(afterB?.status).toBe('sent');
          expect(afterB?.providerMessageId).toBe(testCase.winnerMessageId);
          expect(afterB?.attempts).toBe(2);
          expect(afterB?.leasedUntil).toBeNull();
          expect(afterB?.lastError).toBeNull();
          expect(workerB.hasPendingTimer()).toBe(false);
        }
      });

      it('skips resend.sendEmail for remaining rows in a batch once the worker lease expires', async () => {
        const suffix = uniqueSuffix();
        const qaEmail = `qa-skip-${suffix}@example.test`;
        const { site, recipientIds } = await createSiteFixture({
          slug: `skip-${suffix}`,
          name: 'Expired Lease Skip Site',
          referencePrefix: makePrefix('K', suffix),
          recipients: [{ email: qaEmail }],
        });

        let currentTime = new Date('2026-06-15T12:00:00.000Z');
        const now = () => currentTime;

        const insertedRows = [];
        for (let idx = 0; idx < 2; idx += 1) {
          const refId = generateReferenceId(site.referencePrefix, currentTime);
          const createdAt = new Date(currentTime.getTime() + idx);
          const [sub] = await handle.db
            .insert(submissions)
            .values({
              siteId: site.id,
              formType: 'contact',
              referenceId: refId,
              modeAtCapture: 'demo',
              customerName: `Batch Customer ${idx + 1}`,
              customerContact: `+1-555-015${idx}`,
              idempotencyKey: `idem-skip-${idx}-${suffix}`,
              requestHash: crypto
                .createHash('sha256')
                .update(`skip-${idx}-${suffix}`)
                .digest('hex'),
              createdAt,
            })
            .returning();

          const [outboxRow] = await handle.db
            .insert(notificationOutbox)
            .values({
              siteId: site.id,
              submissionId: sub!.id,
              deliveryMode: 'demo',
              testRecipientId: recipientIds[0]!,
              recipientEmail: qaEmail,
              status: 'pending',
              maxAttempts: 5,
              nextAttemptAt: currentTime,
              createdAt,
              updatedAt: createdAt,
              payload: { referenceId: refId },
            })
            .returning();

          insertedRows.push(outboxRow!);
        }

        const warnSpy = vi.fn();
        const logger: OutboxLogger = { ...makeSilentLogger(), warn: warnSpy };
        const { client: resend, sendEmail } = makeResendMock(async () => {
          // Simulate slow first Resend call pushing wall clock past the 5s batch lease
          currentTime = new Date(currentTime.getTime() + 6_000);
          return { ok: true, messageId: 're_batch_row_1' };
        });

        const worker = trackWorker(
          createOutboxWorker({
            db: handle.db,
            env: makeTestEnv(),
            resend,
            logger,
            batchSize: 4,
            leaseMs: 5_000,
            now,
          }),
        );

        const summary = await worker.drainOnce();
        expect(worker.hasPendingTimer()).toBe(true);
        // Stop immediately so the scheduled wake timer cannot fire while inspecting DB state
        await worker.stop(5_000);

        expect(sendEmail).toHaveBeenCalledTimes(1);
        expect(summary.claimed).toBe(2);
        expect(summary.sent).toBe(1);

        const sentOutboxId = sendEmail.mock.calls[0]?.[0].idempotencyKey;
        const sentRow = insertedRows.find((r) => r.id === sentOutboxId);
        const skippedRow = insertedRows.find((r) => r.id !== sentOutboxId);
        expect(sentRow).toBeDefined();
        expect(skippedRow).toBeDefined();

        const [sentRowAfter] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, sentRow!.id));
        const [skippedRowAfter] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, skippedRow!.id));

        expect(sentRowAfter?.status).toBe('sent');
        expect(sentRowAfter?.providerMessageId).toBe('re_batch_row_1');

        expect(skippedRowAfter?.status).not.toBe('sent');
        expect(skippedRowAfter?.status).toBe('processing');
        expect(skippedRowAfter?.providerMessageId).toBeNull();
        expect(skippedRowAfter?.attempts).toBe(0);

        expect(warnSpy).toHaveBeenCalledWith(
          {
            outboxId: skippedRow!.id,
            siteId: site.id,
            submissionId: skippedRow!.submissionId,
            deliveryMode: 'demo',
          },
          'Skipping outbox delivery because worker lease expired',
        );
      });

      it('retargets pending and retrying live outbox rows to new notificationEmail on PATCH, keeps dead-letter recoverable, and never sends to old address', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://rotate-email-${suffix}.example.test`;
        const oldOwnerEmail = `old-owner-${suffix}@example.test`;
        const newOwnerEmail = `new-owner-${suffix}@example.test`;

        const fixedNow = new Date('2026-06-15T12:00:00.000Z');
        const now = () => fixedNow;

        const { site } = await createSiteFixture({
          slug: `rotate-${suffix}`,
          name: 'Notification Rotation Live Site',
          referencePrefix: makePrefix('E', suffix),
          origin,
          mode: 'live',
          notificationEmail: oldOwnerEmail,
          liveEnabledAt: fixedNow,
        });

        const prodEnv = makeProdEnv({ SUBMISSION_DEDUP_WINDOW_MS: '0' });
        const { verifier } = makeTurnstileMock();
        const { client: resend, sendEmail } = makeResendMock();

        const worker = trackWorker(
          createOutboxWorker({
            db: handle.db,
            env: prodEnv,
            resend,
            logger: makeSilentLogger(),
            now,
          }),
        );
        const nudgeSpy = vi.spyOn(worker, 'nudge').mockImplementation(() => {});

        const { app } = await mountApp({
          env: prodEnv,
          turnstile: verifier,
          resend,
          outboxWorker: worker,
          now,
        });

        // 1. Fresh pending live row (attempts = 0) via form submission
        const submitRes = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-rotate-pending-${suffix}`,
          },
          payload: validSubmissionBody({ notes: 'Fresh pending live submission' }),
        });
        expect(submitRes.statusCode).toBe(200);
        nudgeSpy.mockClear();

        const [pendingRow] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, site.id));
        expect(pendingRow).toBeDefined();
        expect(pendingRow!.status).toBe('pending');
        expect(pendingRow!.recipientEmail).toBe(oldOwnerEmail);

        // 2. Retrying live row (attempts = 4, future 1-hour backoff), 3. Dead-letter row, 4. Sent row
        async function insertSubmissionAndOutbox(opts: {
          tag: string;
          status: 'pending' | 'dead_letter' | 'sent';
          attempts: number;
          nextAttemptAt: Date;
          lastError: string | null;
          sentAt: Date | null;
          providerMessageId: string | null;
        }) {
          const refId = generateReferenceId(site.referencePrefix, fixedNow);
          const [sub] = await handle.db
            .insert(submissions)
            .values({
              siteId: site.id,
              formType: 'contact',
              referenceId: refId,
              modeAtCapture: 'live',
              customerName: `Rotate Customer ${opts.tag}`,
              customerContact: '+1-555-0142',
              idempotencyKey: `idem-rotate-${opts.tag}-${suffix}`,
              requestHash: crypto
                .createHash('sha256')
                .update(`rotate-${opts.tag}-${suffix}`)
                .digest('hex'),
              createdAt: fixedNow,
            })
            .returning();

          const [outboxRow] = await handle.db
            .insert(notificationOutbox)
            .values({
              siteId: site.id,
              submissionId: sub!.id,
              deliveryMode: 'live',
              testRecipientId: null,
              recipientEmail: oldOwnerEmail,
              status: opts.status,
              attempts: opts.attempts,
              maxAttempts: DEFAULT_OUTBOX_MAX_ATTEMPTS,
              nextAttemptAt: opts.nextAttemptAt,
              lastError: opts.lastError,
              sentAt: opts.sentAt,
              providerMessageId: opts.providerMessageId,
              createdAt: fixedNow,
              updatedAt: fixedNow,
              payload: { referenceId: refId, formType: 'contact', siteSlug: site.slug },
            })
            .returning();

          return outboxRow!;
        }

        const retryingRow = await insertSubmissionAndOutbox({
          tag: 'retrying',
          status: 'pending',
          attempts: 4,
          nextAttemptAt: new Date(fixedNow.getTime() + 3_600_000),
          lastError: 'Resend API temporary failure (HTTP 503).',
          sentAt: null,
          providerMessageId: null,
        });
        const deadLetterRow = await insertSubmissionAndOutbox({
          tag: 'dlq',
          status: 'dead_letter',
          attempts: DEFAULT_OUTBOX_MAX_ATTEMPTS,
          nextAttemptAt: fixedNow,
          lastError: 'Resend API rejected request (HTTP 422: validation_error).',
          sentAt: null,
          providerMessageId: null,
        });
        const sentRow = await insertSubmissionAndOutbox({
          tag: 'sent',
          status: 'sent',
          attempts: 1,
          nextAttemptAt: fixedNow,
          lastError: null,
          sentAt: fixedNow,
          providerMessageId: 're_already_delivered_old',
        });

        // Rotate sites.notificationEmail via Admin API
        const patchRes = await app.inject({
          method: 'PATCH',
          url: `/v1/admin/sites/${site.slug}`,
          headers: {
            authorization: `Bearer ${prodEnv.adminApiKey}`,
            'content-type': 'application/json',
          },
          payload: {
            notificationEmail: newOwnerEmail,
          },
        });
        expect(patchRes.statusCode).toBe(200);
        expect(nudgeSpy).toHaveBeenCalledTimes(1);

        // Inspect DB immediately after PATCH before draining
        const afterPatchRows = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, site.id));
        const byIdAfterPatch = new Map(afterPatchRows.map((r) => [r.id, r]));

        const pendingAfterPatch = byIdAfterPatch.get(pendingRow!.id)!;
        const retryingAfterPatch = byIdAfterPatch.get(retryingRow.id)!;
        const dlqAfterPatch = byIdAfterPatch.get(deadLetterRow.id)!;
        const sentAfterPatch = byIdAfterPatch.get(sentRow.id)!;

        // Both pending and retrying rows were retargeted in-place with distinct fresh Resend keys
        for (const row of [pendingAfterPatch, retryingAfterPatch]) {
          expect(row.status).toBe('pending');
          expect(row.recipientEmail).toBe(newOwnerEmail);
          expect(row.attempts).toBe(0);
          expect(row.lastError).toBeNull();
          expect(row.nextAttemptAt.getTime()).toBeLessThanOrEqual(fixedNow.getTime());
        }
        const pendingKey = (pendingAfterPatch.payload as Record<string, unknown>)
          .resendIdempotencyKey;
        const retryingKey = (retryingAfterPatch.payload as Record<string, unknown>)
          .resendIdempotencyKey;
        expect(typeof pendingKey).toBe('string');
        expect(typeof retryingKey).toBe('string');
        expect(pendingKey).not.toBe(pendingRow!.id);
        expect(retryingKey).not.toBe(retryingRow.id);
        expect(pendingKey).not.toBe(retryingKey);

        // Dead-letter row stays untouched (not silently auto-sent; forensic history preserved)
        expect(dlqAfterPatch.status).toBe('dead_letter');
        expect(dlqAfterPatch.recipientEmail).toBe(oldOwnerEmail);
        expect(dlqAfterPatch.attempts).toBe(DEFAULT_OUTBOX_MAX_ATTEMPTS);
        expect(dlqAfterPatch.lastError).toBe(
          'Resend API rejected request (HTTP 422: validation_error).',
        );

        // Sent row stays untouched
        expect(sentAfterPatch.status).toBe('sent');
        expect(sentAfterPatch.recipientEmail).toBe(oldOwnerEmail);
        expect(sentAfterPatch.providerMessageId).toBe('re_already_delivered_old');

        // Drain worker: delivers BOTH pending and retrying rows immediately to newOwnerEmail
        const summary = await worker.drainOnce();
        expect(summary.sent).toBe(2);
        expect(summary.cancelled).toBe(0);
        expect(summary.deadLettered).toBe(0);
        expect(sendEmail).toHaveBeenCalledTimes(2);
        expect(sendEmail.mock.calls.every(([call]) => call.to === newOwnerEmail)).toBe(true);
        expect(sendEmail.mock.calls.some(([call]) => call.to === oldOwnerEmail)).toBe(false);
        expect(new Set(sendEmail.mock.calls.map(([call]) => call.idempotencyKey))).toEqual(
          new Set([pendingKey, retryingKey]),
        );
        expect(worker.hasPendingTimer()).toBe(false);

        // Explicit admin retry recovers the dead-letter row directly to newOwnerEmail with a fresh key
        nudgeSpy.mockClear();
        const retryRes = await app.inject({
          method: 'POST',
          url: `/v1/admin/outbox/${deadLetterRow.id}/retry`,
          headers: { authorization: `Bearer ${prodEnv.adminApiKey}` },
        });
        expect(retryRes.statusCode).toBe(200);
        expect(nudgeSpy).toHaveBeenCalledTimes(1);

        const dlqDrain = await worker.drainOnce();
        expect(dlqDrain.sent).toBe(1);
        expect(dlqDrain.cancelled).toBe(0);
        expect(sendEmail).toHaveBeenCalledTimes(3);

        const dlqCall = sendEmail.mock.calls[2]?.[0];
        expect(dlqCall?.to).toBe(newOwnerEmail);
        expect(dlqCall?.idempotencyKey).not.toBe(deadLetterRow.id);
        expect(dlqCall?.idempotencyKey).not.toBe(pendingKey);
        expect(dlqCall?.idempotencyKey).not.toBe(retryingKey);
        expect(sendEmail.mock.calls.every(([call]) => call.to === newOwnerEmail)).toBe(true);
        expect(worker.hasPendingTimer()).toBe(false);
      });

      it('retargets mismatched live rows inside outbox-worker (race/direct update, retry dedup, A->B->A oscillation, in-flight failure, and 23505 conflicts)', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://worker-rot-${suffix}.example.test`;
        const emailA = `owner-a-${suffix}@example.test`;
        const emailB = `owner-b-${suffix}@example.test`;

        let currentTime = new Date('2026-06-15T12:00:00.000Z');
        const now = () => currentTime;

        const { site } = await createSiteFixture({
          slug: `worker-rot-${suffix}`,
          name: 'Worker Retarget Edge Cases Site',
          referencePrefix: makePrefix('W', suffix),
          origin,
          mode: 'live',
          notificationEmail: emailA,
          liveEnabledAt: currentTime,
        });

        const prodEnv = makeProdEnv({ SUBMISSION_DEDUP_WINDOW_MS: '0' });

        async function seedLiveRow(tag: string, recipientEmail: string, attempts = 0) {
          const refId = generateReferenceId(site.referencePrefix, currentTime);
          const [sub] = await handle.db
            .insert(submissions)
            .values({
              siteId: site.id,
              formType: 'contact',
              referenceId: refId,
              modeAtCapture: 'live',
              customerName: `Worker Edge ${tag}`,
              customerContact: '+1-555-0166',
              idempotencyKey: `idem-wrot-${tag}-${suffix}`,
              requestHash: crypto
                .createHash('sha256')
                .update(`wrot-${tag}-${suffix}`)
                .digest('hex'),
              createdAt: currentTime,
            })
            .returning();

          const [outboxRow] = await handle.db
            .insert(notificationOutbox)
            .values({
              siteId: site.id,
              submissionId: sub!.id,
              deliveryMode: 'live',
              testRecipientId: null,
              recipientEmail,
              status: 'pending',
              attempts,
              maxAttempts: DEFAULT_OUTBOX_MAX_ATTEMPTS,
              nextAttemptAt: currentTime,
              lastError: attempts > 0 ? 'Resend API temporary failure (HTTP 503).' : null,
              createdAt: currentTime,
              updatedAt: currentTime,
              payload: { referenceId: refId, formType: 'contact', siteSlug: site.slug },
            })
            .returning();

          return { sub: sub!, outboxRow: outboxRow! };
        }

        // Part A: Direct DB site email change (worker-side retargeting) + 503 retry reuses SAME fresh key
        {
          const { outboxRow } = await seedLiveRow('direct', emailA, 3);
          await handle.db
            .update(sites)
            .set({ notificationEmail: emailB, updatedAt: currentTime })
            .where(eq(sites.id, site.id));

          const { client: resend, sendEmail } = makeResendMock();
          sendEmail
            .mockResolvedValueOnce({
              ok: false,
              retryable: true,
              statusCode: 503,
              error: 'Resend API temporary failure (HTTP 503).',
            })
            .mockResolvedValueOnce({
              ok: true,
              messageId: 're_worker_retarget_ok',
            });

          const worker = trackWorker(
            createOutboxWorker({
              db: handle.db,
              env: prodEnv,
              resend,
              logger: makeSilentLogger(),
              now,
              random: () => 0.5,
            }),
          );

          const drain1 = await worker.drainOnce();
          expect(drain1.retried).toBe(1);
          expect(drain1.cancelled).toBe(0);
          expect(sendEmail).toHaveBeenCalledTimes(1);
          const firstCall = sendEmail.mock.calls[0]![0];
          expect(firstCall.to).toBe(emailB);
          expect(firstCall.idempotencyKey).not.toBe(outboxRow.id);

          const [afterFail] = await handle.db
            .select()
            .from(notificationOutbox)
            .where(eq(notificationOutbox.id, outboxRow.id));
          expect(afterFail?.status).toBe('pending');
          expect(afterFail?.recipientEmail).toBe(emailB);
          expect(afterFail?.attempts).toBe(1);

          currentTime = new Date(afterFail!.nextAttemptAt.getTime());
          const drain2 = await worker.drainOnce();
          expect(drain2.sent).toBe(1);
          expect(sendEmail).toHaveBeenCalledTimes(2);
          const secondCall = sendEmail.mock.calls[1]![0];
          expect(secondCall.to).toBe(emailB);
          // Retrying the same retargeted recipient preserves the exact Resend Idempotency-Key
          expect(secondCall.idempotencyKey).toBe(firstCall.idempotencyKey);
          expect(worker.hasPendingTimer()).toBe(false);
        }

        // Part B: A -> B -> A oscillation produces distinct fresh keys with zero 23505 conflicts
        {
          await handle.db
            .update(sites)
            .set({ notificationEmail: emailA, updatedAt: currentTime })
            .where(eq(sites.id, site.id));
          const { outboxRow } = await seedLiveRow('osc', emailA, 0);

          const { client: resend, sendEmail } = makeResendMock();
          const worker = trackWorker(
            createOutboxWorker({
              db: handle.db,
              env: prodEnv,
              resend,
              logger: makeSilentLogger(),
              now,
            }),
          );
          vi.spyOn(worker, 'nudge').mockImplementation(() => {});

          const { app } = await mountApp({
            env: prodEnv,
            turnstile: makeTurnstileMock().verifier,
            resend,
            outboxWorker: worker,
            now,
          });

          const patchB = await app.inject({
            method: 'PATCH',
            url: `/v1/admin/sites/${site.slug}`,
            headers: {
              authorization: `Bearer ${prodEnv.adminApiKey}`,
              'content-type': 'application/json',
            },
            payload: { notificationEmail: emailB },
          });
          expect(patchB.statusCode).toBe(200);

          const [atB] = await handle.db
            .select()
            .from(notificationOutbox)
            .where(eq(notificationOutbox.id, outboxRow.id));
          const keyAtB = (atB!.payload as Record<string, unknown>).resendIdempotencyKey;
          expect(atB?.recipientEmail).toBe(emailB);
          expect(typeof keyAtB).toBe('string');
          expect(keyAtB).not.toBe(outboxRow.id);

          const patchBackA = await app.inject({
            method: 'PATCH',
            url: `/v1/admin/sites/${site.slug}`,
            headers: {
              authorization: `Bearer ${prodEnv.adminApiKey}`,
              'content-type': 'application/json',
            },
            payload: { notificationEmail: emailA },
          });
          expect(patchBackA.statusCode).toBe(200);

          const drain = await worker.drainOnce();
          expect(drain.sent).toBe(1);
          expect(sendEmail).toHaveBeenCalledTimes(1);
          const oscCall = sendEmail.mock.calls[0]![0];
          expect(oscCall.to).toBe(emailA);
          expect(oscCall.idempotencyKey).not.toBe(outboxRow.id);
          expect(oscCall.idempotencyKey).not.toBe(keyAtB);
          expect(worker.hasPendingTimer()).toBe(false);
        }

        // Part C: PATCH serializes with in-flight processing sends via `sites FOR SHARE`
        // so an email to old emailA can NEVER be initiated or delivered after PATCH returns 200.
        {
          // Subcase C1: In-flight send to A succeeds -> PATCH waits until send commits, then rotates to B
          await handle.db
            .update(sites)
            .set({ notificationEmail: emailA, updatedAt: currentTime })
            .where(eq(sites.id, site.id));
          const { outboxRow: rowOk } = await seedLiveRow('inflight-ok', emailA, 0);

          let markOkStarted!: () => void;
          const okStarted = new Promise<void>((resolve) => {
            markOkStarted = resolve;
          });
          let releaseOkSend!: (result: ResendSendResult) => void;
          const okSendGate = new Promise<ResendSendResult>((resolve) => {
            releaseOkSend = resolve;
          });

          const { client: resendOk, sendEmail: sendEmailOk } = makeResendMock(async () => {
            markOkStarted();
            return okSendGate;
          });
          const workerOk = trackWorker(
            createOutboxWorker({
              db: handle.db,
              env: prodEnv,
              resend: resendOk,
              logger: makeSilentLogger(),
              now,
            }),
          );
          const nudgeSpyOk = vi.spyOn(workerOk, 'nudge').mockImplementation(() => {});
          const { app: appOk } = await mountApp({
            env: prodEnv,
            turnstile: makeTurnstileMock().verifier,
            resend: resendOk,
            outboxWorker: workerOk,
            now,
          });

          const drainOkPromise = workerOk.drainOnce();
          await okStarted;

          let patchOkCompleted = false;
          const patchOkPromise = appOk
            .inject({
              method: 'PATCH',
              url: `/v1/admin/sites/${site.slug}`,
              headers: {
                authorization: `Bearer ${prodEnv.adminApiKey}`,
                'content-type': 'application/json',
              },
              payload: { notificationEmail: emailB },
            })
            .then((res) => {
              patchOkCompleted = true;
              return res;
            });

          // PATCH must block on `sites FOR UPDATE` while worker holds `sites FOR SHARE`
          await new Promise((resolve) => setTimeout(resolve, 60));
          expect(patchOkCompleted).toBe(false);

          releaseOkSend({ ok: true, messageId: 're_inflight_before_patch' });
          const [summaryOk, patchOkRes] = await Promise.all([drainOkPromise, patchOkPromise]);
          expect(patchOkRes.statusCode).toBe(200);
          expect(summaryOk.sent).toBe(1);
          expect(nudgeSpyOk).not.toHaveBeenCalled();
          expect(sendEmailOk).toHaveBeenCalledTimes(1);
          expect(sendEmailOk.mock.calls[0]![0].to).toBe(emailA);

          const [persistedOk] = await handle.db
            .select()
            .from(notificationOutbox)
            .where(eq(notificationOutbox.id, rowOk.id));
          expect(persistedOk?.status).toBe('sent');
          expect(persistedOk?.recipientEmail).toBe(emailA);
          expect(workerOk.hasPendingTimer()).toBe(false);

          // Subcase C2: In-flight send to A fails retryably (503) -> worker commits pending,
          // waiting PATCH immediately unblocks, retargets the pending row to B, and nudges worker.
          await handle.db
            .update(sites)
            .set({ notificationEmail: emailA, updatedAt: currentTime })
            .where(eq(sites.id, site.id));
          const { outboxRow: row503 } = await seedLiveRow('inflight-503', emailA, 0);

          let mark503Started!: () => void;
          const started503 = new Promise<void>((resolve) => {
            mark503Started = resolve;
          });
          let release503Send!: (result: ResendSendResult) => void;
          const gate503 = new Promise<ResendSendResult>((resolve) => {
            release503Send = resolve;
          });

          let call503Idx = 0;
          const { client: resend503, sendEmail: sendEmail503 } = makeResendMock(async () => {
            call503Idx += 1;
            if (call503Idx === 1) {
              mark503Started();
              return gate503;
            }
            return { ok: true, messageId: 're_inflight_503_retargeted' };
          });
          const worker503 = trackWorker(
            createOutboxWorker({
              db: handle.db,
              env: prodEnv,
              resend: resend503,
              logger: makeSilentLogger(),
              now,
            }),
          );
          const nudgeSpy503 = vi.spyOn(worker503, 'nudge').mockImplementation(() => {});
          const { app: app503 } = await mountApp({
            env: prodEnv,
            turnstile: makeTurnstileMock().verifier,
            resend: resend503,
            outboxWorker: worker503,
            now,
          });

          const drain503Promise = worker503.drainOnce();
          await started503;

          let patch503Completed = false;
          const patch503Promise = app503
            .inject({
              method: 'PATCH',
              url: `/v1/admin/sites/${site.slug}`,
              headers: {
                authorization: `Bearer ${prodEnv.adminApiKey}`,
                'content-type': 'application/json',
              },
              payload: { notificationEmail: emailB },
            })
            .then((res) => {
              patch503Completed = true;
              return res;
            });

          await new Promise((resolve) => setTimeout(resolve, 60));
          expect(patch503Completed).toBe(false);

          release503Send({
            ok: false,
            retryable: true,
            statusCode: 503,
            error: 'Resend API temporary failure (HTTP 503).',
          });

          const [summary503First, patch503Res] = await Promise.all([
            drain503Promise,
            patch503Promise,
          ]);
          expect(summary503First.retried).toBe(1);
          expect(patch503Res.statusCode).toBe(200);
          expect(nudgeSpy503).toHaveBeenCalledTimes(1);

          // Row was immediately retargeted by PATCH with attempts=0 & nextAttemptAt=now
          const [after503Patch] = await handle.db
            .select()
            .from(notificationOutbox)
            .where(eq(notificationOutbox.id, row503.id));
          expect(after503Patch?.status).toBe('pending');
          expect(after503Patch?.recipientEmail).toBe(emailB);
          expect(after503Patch?.attempts).toBe(0);

          const summary503Second = await worker503.drainOnce();
          expect(summary503Second.sent).toBe(1);
          expect(sendEmail503).toHaveBeenCalledTimes(2);
          expect(sendEmail503.mock.calls[0]![0].to).toBe(emailA);
          expect(sendEmail503.mock.calls[1]![0].to).toBe(emailB);
          expect(sendEmail503.mock.calls[1]![0].idempotencyKey).not.toBe(row503.id);
          expect(worker503.hasPendingTimer()).toBe(false);

          // Subcase C3: In-flight send to A fails non-retryably (422) -> commits dead_letter,
          // waiting PATCH completes, and admin retry recovers directly to emailB.
          await handle.db
            .update(sites)
            .set({ notificationEmail: emailA, updatedAt: currentTime })
            .where(eq(sites.id, site.id));
          const { outboxRow: row422 } = await seedLiveRow('inflight-422', emailA, 0);

          let mark422Started!: () => void;
          const started422 = new Promise<void>((resolve) => {
            mark422Started = resolve;
          });
          let release422Send!: (result: ResendSendResult) => void;
          const gate422 = new Promise<ResendSendResult>((resolve) => {
            release422Send = resolve;
          });

          let call422Idx = 0;
          const { client: resend422, sendEmail: sendEmail422 } = makeResendMock(async () => {
            call422Idx += 1;
            if (call422Idx === 1) {
              mark422Started();
              return gate422;
            }
            return { ok: true, messageId: 're_inflight_422_recovered' };
          });
          const worker422 = trackWorker(
            createOutboxWorker({
              db: handle.db,
              env: prodEnv,
              resend: resend422,
              logger: makeSilentLogger(),
              now,
            }),
          );
          vi.spyOn(worker422, 'nudge').mockImplementation(() => {});
          const { app: app422 } = await mountApp({
            env: prodEnv,
            turnstile: makeTurnstileMock().verifier,
            resend: resend422,
            outboxWorker: worker422,
            now,
          });

          const drain422Promise = worker422.drainOnce();
          await started422;

          let patch422Completed = false;
          const patch422Promise = app422
            .inject({
              method: 'PATCH',
              url: `/v1/admin/sites/${site.slug}`,
              headers: {
                authorization: `Bearer ${prodEnv.adminApiKey}`,
                'content-type': 'application/json',
              },
              payload: { notificationEmail: emailB },
            })
            .then((res) => {
              patch422Completed = true;
              return res;
            });

          await new Promise((resolve) => setTimeout(resolve, 60));
          expect(patch422Completed).toBe(false);

          release422Send({
            ok: false,
            retryable: false,
            statusCode: 422,
            error: 'Resend API rejected request (HTTP 422: validation_error).',
          });

          const [summary422First, patch422Res] = await Promise.all([
            drain422Promise,
            patch422Promise,
          ]);
          expect(summary422First.deadLettered).toBe(1);
          expect(patch422Res.statusCode).toBe(200);

          const retry422Res = await app422.inject({
            method: 'POST',
            url: `/v1/admin/outbox/${row422.id}/retry`,
            headers: { authorization: `Bearer ${prodEnv.adminApiKey}` },
          });
          expect(retry422Res.statusCode).toBe(200);

          const summary422Second = await worker422.drainOnce();
          expect(summary422Second.sent).toBe(1);
          expect(sendEmail422).toHaveBeenCalledTimes(2);
          expect(sendEmail422.mock.calls[0]![0].to).toBe(emailA);
          expect(sendEmail422.mock.calls[1]![0].to).toBe(emailB);
          expect(sendEmail422.mock.calls[1]![0].idempotencyKey).not.toBe(row422.id);
          expect(worker422.hasPendingTimer()).toBe(false);
        }

        // Part D: Defensive conflict handling in PATCH + worker (existing sent vs existing cancelled)
        {
          await handle.db
            .update(sites)
            .set({ notificationEmail: emailA, updatedAt: currentTime })
            .where(eq(sites.id, site.id));

          // Case D1: submission already has a 'sent' row for emailB -> redundant emailA row is superseded (cancelled)
          const { sub: subSuperseded, outboxRow: redundantRow } = await seedLiveRow(
            'dup-sent',
            emailA,
            0,
          );
          await handle.db.insert(notificationOutbox).values({
            siteId: site.id,
            submissionId: subSuperseded.id,
            deliveryMode: 'live',
            testRecipientId: null,
            recipientEmail: emailB,
            status: 'sent',
            attempts: 1,
            maxAttempts: DEFAULT_OUTBOX_MAX_ATTEMPTS,
            sentAt: currentTime,
            providerMessageId: 're_existing_target',
            payload: { referenceId: subSuperseded.referenceId },
          });

          // Case D2: submission has a future-backoff pending row for emailA AND a 'cancelled' row
          // for emailB -> PATCH wakes the blocked row immediately & nudges worker, then worker
          // atomically supersedes emailA row, reactivates the cancelled emailB row with a fresh
          // Resend key, and delivers to emailB in the same drain.
          const { sub: subReactivated, outboxRow: staleRow } = await seedLiveRow(
            'dup-cancelled',
            emailA,
            3,
          );
          await handle.db
            .update(notificationOutbox)
            .set({ nextAttemptAt: new Date(currentTime.getTime() + 3_600_000) })
            .where(eq(notificationOutbox.id, staleRow.id));
          const [cancelledTargetRow] = await handle.db
            .insert(notificationOutbox)
            .values({
              siteId: site.id,
              submissionId: subReactivated.id,
              deliveryMode: 'live',
              testRecipientId: null,
              recipientEmail: emailB,
              status: 'cancelled',
              attempts: 0,
              maxAttempts: DEFAULT_OUTBOX_MAX_ATTEMPTS,
              lastError: 'Previously cancelled.',
              payload: { referenceId: subReactivated.referenceId },
            })
            .returning();

          const { client: resend, sendEmail } = makeResendMock(async () => ({
            ok: true,
            messageId: 're_reactivated_target',
          }));
          const worker = trackWorker(
            createOutboxWorker({
              db: handle.db,
              env: prodEnv,
              resend,
              logger: makeSilentLogger(),
              now,
            }),
          );
          const nudgeSpy = vi.spyOn(worker, 'nudge').mockImplementation(() => {});
          const { app: appDup } = await mountApp({
            env: prodEnv,
            turnstile: makeTurnstileMock().verifier,
            resend,
            outboxWorker: worker,
            now,
          });

          const patchDupRes = await appDup.inject({
            method: 'PATCH',
            url: `/v1/admin/sites/${site.slug}`,
            headers: {
              authorization: `Bearer ${prodEnv.adminApiKey}`,
              'content-type': 'application/json',
            },
            payload: { notificationEmail: emailB },
          });
          expect(patchDupRes.statusCode).toBe(200);
          expect(nudgeSpy).toHaveBeenCalledTimes(1);

          const [wokenStale] = await handle.db
            .select()
            .from(notificationOutbox)
            .where(eq(notificationOutbox.id, staleRow.id));
          expect(wokenStale?.status).toBe('pending');
          expect(wokenStale?.nextAttemptAt.getTime()).toBeLessThanOrEqual(currentTime.getTime());

          const summary = await worker.drainOnce();
          expect(summary.cancelled).toBe(2);
          expect(summary.sent).toBe(1);
          expect(summary.deadLettered).toBe(0);
          expect(sendEmail).toHaveBeenCalledTimes(1);
          expect(sendEmail.mock.calls[0]![0].to).toBe(emailB);
          expect(sendEmail.mock.calls[0]![0].idempotencyKey).not.toBe(staleRow.id);
          expect(sendEmail.mock.calls[0]![0].idempotencyKey).not.toBe(cancelledTargetRow!.id);

          const [afterRedundant] = await handle.db
            .select()
            .from(notificationOutbox)
            .where(eq(notificationOutbox.id, redundantRow.id));
          expect(afterRedundant?.status).toBe('cancelled');
          expect(afterRedundant?.lastError).not.toContain(emailA);
          expect(afterRedundant?.lastError).not.toContain(emailB);

          const [afterStale] = await handle.db
            .select()
            .from(notificationOutbox)
            .where(eq(notificationOutbox.id, staleRow.id));
          expect(afterStale?.status).toBe('cancelled');
          expect(afterStale?.lastError).not.toContain(emailA);
          expect(afterStale?.lastError).not.toContain(emailB);

          const [afterReactivated] = await handle.db
            .select()
            .from(notificationOutbox)
            .where(eq(notificationOutbox.id, cancelledTargetRow!.id));
          expect(afterReactivated?.status).toBe('sent');
          expect(afterReactivated?.recipientEmail).toBe(emailB);
          expect(afterReactivated?.providerMessageId).toBe('re_reactivated_target');
          expect(worker.hasPendingTimer()).toBe(false);
        }
      });

      it('survives a multi-hour Resend outage with default 10-attempt backoff and only dead-letters after spanning > 4.5 hours', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://outage-${suffix}.example.test`;
        const qaEmail = `qa-outage-${suffix}@example.test`;
        const { site } = await createSiteFixture({
          slug: `outage-${suffix}`,
          name: 'Multi-Hour Outage Site',
          referencePrefix: makePrefix('O', suffix),
          origin,
          recipients: [{ email: qaEmail }],
        });

        const outageStart = new Date('2026-06-15T12:00:00.000Z');
        let currentTime = new Date(outageStart.getTime());
        const now = () => currentTime;

        const env = makeTestEnv({ SUBMISSION_DEDUP_WINDOW_MS: '0' });
        const { verifier } = makeTurnstileMock();
        const { client: resend, sendEmail } = makeResendMock();

        const { app } = await mountApp({
          env,
          turnstile: verifier,
          resend,
          outboxWorker: makeNoopWorker(),
          now,
        });

        // Part 1: Submission survives 7 consecutive retryable 503s (> 3 hours) and recovers on attempt 8
        const submit1 = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-outage-recover-${suffix}`,
          },
          payload: validSubmissionBody({ notes: 'Recover after multi-hour outage' }),
        });
        expect(submit1.statusCode).toBe(200);

        const [row1] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, site.id));
        expect(row1).toBeDefined();
        expect(row1!.maxAttempts).toBe(DEFAULT_OUTBOX_MAX_ATTEMPTS);
        expect(row1!.maxAttempts).toBe(10);

        for (let i = 0; i < 7; i += 1) {
          sendEmail.mockResolvedValueOnce({
            ok: false,
            retryable: true,
            statusCode: 503,
            error: 'Resend API temporary failure (HTTP 503).',
          });
        }
        sendEmail.mockResolvedValueOnce({
          ok: true,
          messageId: 're_recovered_after_outage',
        });

        const worker = trackWorker(
          createOutboxWorker({
            db: handle.db,
            env,
            resend,
            logger: makeSilentLogger(),
            now,
            random: () => 0.5,
          }),
        );

        for (let attempt = 1; attempt <= 7; attempt += 1) {
          const drain = await worker.drainOnce();
          expect(drain.retried).toBe(1);
          expect(drain.deadLettered).toBe(0);

          const [afterFail] = await handle.db
            .select()
            .from(notificationOutbox)
            .where(eq(notificationOutbox.id, row1!.id));
          expect(afterFail?.status).toBe('pending');
          expect(afterFail?.attempts).toBe(attempt);
          expect(worker.hasPendingTimer()).toBe(true);

          const elapsedNextMs = afterFail!.nextAttemptAt.getTime() - outageStart.getTime();
          if (attempt === 5) {
            // Well past the old 75s ceiling (> 60 minutes elapsed) and still pending
            expect(elapsedNextMs).toBeGreaterThan(60 * 60_000);
          }
          if (attempt === 7) {
            // > 3 hours elapsed and still pending
            expect(elapsedNextMs).toBeGreaterThan(3 * 3_600_000);
          }

          currentTime = new Date(afterFail!.nextAttemptAt.getTime());
        }

        // Attempt 8 (~3+ hours after capture): Resend recovers
        const recoverDrain = await worker.drainOnce();
        expect(recoverDrain.sent).toBe(1);
        expect(recoverDrain.retried).toBe(0);

        const [recoveredRow] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, row1!.id));
        expect(recoveredRow?.status).toBe('sent');
        expect(recoveredRow?.attempts).toBe(8);
        expect(recoveredRow?.providerMessageId).toBe('re_recovered_after_outage');
        expect(recoveredRow?.leasedUntil).toBeNull();
        expect(recoveredRow?.lastError).toBeNull();
        expect(worker.hasPendingTimer()).toBe(false);

        // Part 2: A second outbox row failing all 10 attempts dead-letters ONLY after > 4.5h (18,030,000 ms)
        const outage2Start = new Date(currentTime.getTime() + 60_000);
        currentTime = new Date(outage2Start.getTime());

        const submit2 = await app.inject({
          method: 'POST',
          url: `/v1/forms/${site.slug}/submissions`,
          headers: {
            origin,
            'content-type': 'application/json',
            'idempotency-key': `idem-outage-dead-${suffix}`,
          },
          payload: validSubmissionBody({ notes: 'Exhaust all 10 attempts' }),
        });
        expect(submit2.statusCode).toBe(200);

        const allOutboxRows = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.siteId, site.id));
        const row2 = allOutboxRows.find((r) => r.id !== row1!.id);
        expect(row2).toBeDefined();
        expect(row2!.maxAttempts).toBe(DEFAULT_OUTBOX_MAX_ATTEMPTS);

        sendEmail.mockResolvedValue({
          ok: false,
          retryable: true,
          statusCode: 503,
          error: 'Resend API temporary failure (HTTP 503).',
        });

        for (let attempt = 1; attempt <= DEFAULT_OUTBOX_MAX_ATTEMPTS; attempt += 1) {
          const drain = await worker.drainOnce();
          const [afterAttempt] = await handle.db
            .select()
            .from(notificationOutbox)
            .where(eq(notificationOutbox.id, row2!.id));

          if (attempt < DEFAULT_OUTBOX_MAX_ATTEMPTS) {
            expect(drain.retried).toBe(1);
            expect(drain.deadLettered).toBe(0);
            expect(afterAttempt?.status).toBe('pending');
            expect(afterAttempt?.attempts).toBe(attempt);
            expect(worker.hasPendingTimer()).toBe(true);
            currentTime = new Date(afterAttempt!.nextAttemptAt.getTime());
          } else {
            expect(drain.retried).toBe(0);
            expect(drain.deadLettered).toBe(1);
            expect(afterAttempt?.status).toBe('dead_letter');
            expect(afterAttempt?.attempts).toBe(DEFAULT_OUTBOX_MAX_ATTEMPTS);
            expect(afterAttempt?.leasedUntil).toBeNull();
            expect(afterAttempt?.lastError).toContain('503');
            expect(worker.hasPendingTimer()).toBe(false);
          }
        }

        const totalDeadLetterSpanMs = currentTime.getTime() - outage2Start.getTime();
        expect(totalDeadLetterSpanMs).toBe(18_030_000);
        expect(totalDeadLetterSpanMs).toBeGreaterThan(4.5 * 3_600_000);
      });
    });

    // -----------------------------------------------------------------------
    // 6. Production Logger PII Sanitization on Unhandled Postgres/Drizzle Errors
    // -----------------------------------------------------------------------
    describe('Production logger PII sanitization on unhandled Postgres/Drizzle errors', () => {
      it('sanitizes real Postgres/Drizzle query errors in Fastify Pino JSON logs with zero customer PII leakage', async () => {
        const suffix = uniqueSuffix();
        const origin = `https://pii-log-${suffix}.example.test`;
        const { site } = await createSiteFixture({
          slug: `pii-log-${suffix}`,
          name: 'PII Logger Sanitization Site',
          referencePrefix: makePrefix('L', suffix),
          origin,
          recipients: [{ email: `qa-pii-log-${suffix}@example.test` }],
        });

        const pii = {
          customerName: `Morgan Vance-Sentinel-${suffix}`,
          customerContact: `+1-214-555-${suffix.slice(0, 4)}`,
          customerEmail: `morgan.vance.pii.${suffix}@example.test`,
          notes: `Gate code 918273 VIN 5YJ3E1EA1PF${suffix}`,
          userAgent: `PrivateSubmissionAgent/7.42-${suffix}`,
        };

        const logLines: string[] = [];
        const loggerOpts = buildLoggerOptions({
          nodeEnv: 'production',
          isLocalDevOrTest: false,
          logLevel: 'error',
        });
        expect(typeof loggerOpts).toBe('object');
        if (typeof loggerOpts !== 'object' || loggerOpts === null) {
          throw new Error('Expected Fastify/Pino logger options object');
        }

        const app = Fastify({
          logger: {
            ...loggerOpts,
            stream: {
              write(msg: string) {
                logLines.push(msg);
              },
            },
          },
        });

        app.setErrorHandler((err: FastifyError, request, reply) => {
          request.log.error({ err }, 'Unhandled server error');
          return reply.code(500).send({
            ok: false,
            message: 'Something went wrong while processing your request. Please try again.',
          });
        });

        const env = makeTestEnv({ SUBMISSION_DEDUP_WINDOW_MS: '0' });
        const { verifier } = makeTurnstileMock();
        await registerFormsRoutes(app, {
          db: handle.db,
          env,
          originRegistry: createOriginRegistry({ db: handle.db, env }),
          turnstile: verifier,
          outboxWorker: makeNoopWorker(),
        });

        const triggerFnName = `test_fail_pii_${suffix}`;
        const triggerName = `trg_fail_pii_${suffix}`;

        await handle.pool.query(`
          CREATE OR REPLACE FUNCTION public.${triggerFnName}() RETURNS trigger AS $$
          BEGIN
            IF NEW.site_id = '${site.id}'::uuid THEN
              RAISE EXCEPTION 'simulated submissions constraint failure'
                USING ERRCODE = '23514',
                      TABLE = 'submissions',
                      CONSTRAINT = 'submissions_pii_test_chk',
                      DETAIL = 'Key (customer_email, customer_contact, notes)=(' || COALESCE(NEW.customer_email, '') || ', ' || NEW.customer_contact || ', ' || COALESCE(NEW.notes, '') || ') failed check',
                      HINT = 'Submitted by ' || NEW.customer_name || ' via ' || COALESCE(NEW.user_agent, '');
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql;
        `);
        await handle.pool.query(`
          CREATE TRIGGER ${triggerName}
          BEFORE INSERT ON public.submissions
          FOR EACH ROW
          EXECUTE FUNCTION public.${triggerFnName}();
        `);

        try {
          const res = await app.inject({
            method: 'POST',
            url: `/v1/forms/${site.slug}/submissions`,
            headers: {
              origin,
              'content-type': 'application/json',
              'idempotency-key': `idem-pii-log-${suffix}`,
              'user-agent': pii.userAgent,
            },
            payload: validSubmissionBody({
              customerName: pii.customerName,
              customerContact: pii.customerContact,
              customerEmail: pii.customerEmail,
              notes: pii.notes,
            }),
          });

          expect(res.statusCode).toBe(500);
          expect(res.json()).toEqual({
            ok: false,
            message: 'Something went wrong while processing your request. Please try again.',
          });

          expect(logLines.length).toBeGreaterThanOrEqual(1);
          const combinedLogs = logLines.join('\n');

          for (const sentinel of Object.values(pii)) {
            expect(res.body).not.toContain(sentinel);
            expect(combinedLogs).not.toContain(sentinel);
          }
          expect(combinedLogs).not.toContain('Failed query');
          expect(combinedLogs).not.toContain('params:');
          expect(combinedLogs).not.toContain('Key (customer_email');
          expect(combinedLogs).not.toContain('DETAIL');

          const parsedLogs = logLines.map((line) => JSON.parse(line) as Record<string, unknown>);
          const unhandledEntry = parsedLogs.find((entry) => entry.msg === 'Unhandled server error');
          expect(unhandledEntry).toBeDefined();

          const serializedErr = unhandledEntry?.err as Record<string, unknown>;
          expect(serializedErr.type).toBe('DrizzleQueryError');
          expect(serializedErr.message).toBe('Database query failed');
          expect(serializedErr.query).toBeUndefined();
          expect(serializedErr.params).toBeUndefined();

          const cause = serializedErr.cause as Record<string, unknown>;
          expect(cause.code).toBe('23514');
          expect(cause.table).toBe('submissions');
          expect(cause.constraint).toBe('submissions_pii_test_chk');
          expect(cause.detail).toBeUndefined();
          expect(cause.hint).toBeUndefined();
          expect(cause.where).toBeUndefined();
          expect(cause.internalQuery).toBeUndefined();
          expect(cause.parameters).toBeUndefined();

          const persistedSubs = await handle.db
            .select()
            .from(submissions)
            .where(eq(submissions.siteId, site.id));
          expect(persistedSubs).toHaveLength(0);
        } finally {
          await app.close().catch(() => {});
          await handle.pool.query(`DROP TRIGGER IF EXISTS ${triggerName} ON public.submissions;`);
          await handle.pool.query(`DROP FUNCTION IF EXISTS public.${triggerFnName}();`);
        }
      });
    });
  },
);
