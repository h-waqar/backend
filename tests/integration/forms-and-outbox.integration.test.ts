import crypto from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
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
import { parseEnv, type AppEnv } from '../../src/lib/env.js';
import { generateReferenceId } from '../../src/lib/reference-id.js';
import {
  createOutboxWorker,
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
    });
  },
);
