import crypto from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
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
} from '../../src/db/schema.js';
import { DEMO_SEED_SITES, seedDemoCatalog } from '../../src/db/seed.js';
import { createOriginRegistry } from '../../src/lib/cors.js';
import { parseEnv, type AppEnv } from '../../src/lib/env.js';
import { generateReferenceId } from '../../src/lib/reference-id.js';
import type {
  AdminOutboxItemDto,
  AdminSiteDto,
  AdminSiteOriginDto,
} from '../../src/modules/admin/index.js';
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

function makeTurnstileMock(): TurnstileVerifier {
  const verify = vi.fn<TurnstileVerifier['verify']>(
    async (params: TurnstileVerifyParams): Promise<TurnstileVerifyResult> => ({
      ok: true,
      hostname: params.expectedHostname,
      action: params.expectedAction,
      challengeTs: new Date().toISOString(),
    }),
  );
  return { verify };
}

function makeResendMock(impl?: (email: ResendEmailPayload) => Promise<ResendSendResult>) {
  let seq = 0;
  const sendEmail = vi.fn<ResendClient['sendEmail']>(
    impl ??
      (async () => {
        seq += 1;
        return { ok: true, messageId: `re_admin_${seq}` };
      }),
  );
  return {
    client: { sendEmail } satisfies ResendClient,
    sendEmail,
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

async function cleanupSitesBySlugs(db: AppDatabase, slugs: readonly string[]): Promise<void> {
  const uniqueSlugs = [...new Set(slugs)];
  if (uniqueSlugs.length === 0) return;

  const rows = await db
    .select({ id: sites.id })
    .from(sites)
    .where(inArray(sites.slug, uniqueSlugs));
  await cleanupSitesByIds(
    db,
    rows.map((r) => r.id),
  );
}

describe.skipIf(!TEST_DATABASE_URL)(
  'Postgres 18 integration: admin API & demo catalog seed',
  () => {
    let handle: DatabaseHandle;
    let trackedSiteIds: string[] = [];
    let trackedSlugs: string[] = [];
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
        max: 6,
      });
    });

    beforeEach(() => {
      trackedSiteIds = [];
      trackedSlugs = [];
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
      await cleanupSitesBySlugs(handle.db, trackedSlugs.splice(0));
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

    // -----------------------------------------------------------------------
    // 1. Admin Bearer Authentication & Deferred Routes
    // -----------------------------------------------------------------------
    describe('Admin Bearer auth & deferred routes', () => {
      it('rejects missing, wrong, and HEALTH_READY_TOKEN auth headers with 401 Unauthorized', async () => {
        const env = makeTestEnv();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env,
          turnstile: makeTurnstileMock(),
          resend,
        });

        const missingAuth = await app.inject({
          method: 'GET',
          url: '/v1/admin/sites',
        });
        expect(missingAuth.statusCode).toBe(401);
        expect(missingAuth.json()).toEqual({ ok: false, message: 'Unauthorized.' });
        expect(missingAuth.headers['www-authenticate']).toBe('Bearer');

        const wrongAuth = await app.inject({
          method: 'GET',
          url: '/v1/admin/sites',
          headers: { authorization: 'Bearer completely-wrong-secret-token' },
        });
        expect(wrongAuth.statusCode).toBe(401);
        expect(wrongAuth.json()).toEqual({ ok: false, message: 'Unauthorized.' });

        const healthTokenAuth = await app.inject({
          method: 'GET',
          url: '/v1/admin/sites',
          headers: { authorization: `Bearer ${env.healthReadyToken}` },
        });
        expect(healthTokenAuth.statusCode).toBe(401);
        expect(healthTokenAuth.json()).toEqual({ ok: false, message: 'Unauthorized.' });

        const validAuth = await app.inject({
          method: 'GET',
          url: '/v1/admin/sites',
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(validAuth.statusCode).toBe(200);
        expect(validAuth.json<{ ok: boolean }>().ok).toBe(true);
      });

      it('does not mount test_recipients admin CRUD endpoints (returns 404)', async () => {
        const suffix = uniqueSuffix();
        const env = makeTestEnv();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env,
          turnstile: makeTurnstileMock(),
          resend,
        });

        const slug = `no-recip-${suffix}`;
        trackedSlugs.push(slug);

        const createRes = await app.inject({
          method: 'POST',
          url: '/v1/admin/sites',
          headers: {
            authorization: `Bearer ${env.adminApiKey}`,
            'content-type': 'application/json',
          },
          payload: {
            slug,
            name: 'No Recipient CRUD Site',
            timezone: 'America/Chicago',
            referencePrefix: makePrefix('R', suffix),
          },
        });
        expect(createRes.statusCode).toBe(201);

        const getRecipientsRes = await app.inject({
          method: 'GET',
          url: `/v1/admin/sites/${slug}/test-recipients`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(getRecipientsRes.statusCode).toBe(404);
        expect(getRecipientsRes.json()).toEqual({ ok: false, message: 'Route not found.' });

        const postRecipientsRes = await app.inject({
          method: 'POST',
          url: `/v1/admin/sites/${slug}/test-recipients`,
          headers: {
            authorization: `Bearer ${env.adminApiKey}`,
            'content-type': 'application/json',
          },
          payload: { email: `qa-unmounted-${suffix}@example.test` },
        });
        expect(postRecipientsRes.statusCode).toBe(404);
        expect(postRecipientsRes.json()).toEqual({ ok: false, message: 'Route not found.' });
      });
    });

    // -----------------------------------------------------------------------
    // 2. Full Sites CRUD & Live Promotion
    // -----------------------------------------------------------------------
    describe('Sites CRUD & promote-live', () => {
      it('creates sites in demo mode, validates canonical IANA timezones, and returns 409 on duplicate slug or referencePrefix', async () => {
        const suffix = uniqueSuffix();
        const env = makeTestEnv();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env,
          turnstile: makeTurnstileMock(),
          resend,
        });

        const headers = {
          authorization: `Bearer ${env.adminApiKey}`,
          'content-type': 'application/json',
        };

        const slug1 = `crud-one-${suffix}`;
        const slug2 = `crud-two-${suffix}`;
        const prefix1 = makePrefix('A', suffix);
        const prefix2 = makePrefix('B', suffix);
        trackedSlugs.push(slug1, slug2);

        // Missing timezone -> 400
        const missingTz = await app.inject({
          method: 'POST',
          url: '/v1/admin/sites',
          headers,
          payload: { slug: `bad-tz-0-${suffix}`, name: 'No TZ', referencePrefix: prefix1 },
        });
        expect(missingTz.statusCode).toBe(400);
        expect(missingTz.json<{ ok: boolean }>().ok).toBe(false);

        // Invalid, lowercase, and legacy abbreviation timezones -> 400
        for (const badTimezone of ['Mars/Olympus', 'america/chicago', 'CST', 'EST5EDT']) {
          const badTzRes = await app.inject({
            method: 'POST',
            url: '/v1/admin/sites',
            headers,
            payload: {
              slug: `bad-tz-${suffix}`,
              name: 'Bad TZ',
              timezone: badTimezone,
              referencePrefix: prefix1,
            },
          });
          expect(badTzRes.statusCode).toBe(400);
          expect(badTzRes.json<{ ok: boolean }>().ok).toBe(false);
        }

        // Valid creation -> 201 in mode 'demo'
        const createdRes = await app.inject({
          method: 'POST',
          url: '/v1/admin/sites',
          headers,
          payload: {
            slug: slug1,
            name: 'Apex Test Studio',
            timezone: 'America/Chicago',
            referencePrefix: prefix1,
          },
        });
        expect(createdRes.statusCode).toBe(201);
        const created = createdRes.json<{ ok: true; site: AdminSiteDto }>();
        expect(created.ok).toBe(true);
        expect(created.site.slug).toBe(slug1);
        expect(created.site.mode).toBe('demo');
        expect(created.site.liveEnabledAt).toBeNull();
        expect(created.site.notificationEmail).toBeNull();
        expect(created.site.origins).toEqual([]);
        expect(created.site.activeTestRecipientCount).toBe(0);

        // Duplicate slug -> 409
        const dupSlugRes = await app.inject({
          method: 'POST',
          url: '/v1/admin/sites',
          headers,
          payload: {
            slug: slug1,
            name: 'Duplicate Slug',
            timezone: 'UTC',
            referencePrefix: prefix2,
          },
        });
        expect(dupSlugRes.statusCode).toBe(409);
        expect(dupSlugRes.json()).toEqual({
          ok: false,
          message: 'A site with this slug already exists.',
        });

        // Duplicate referencePrefix -> 409
        const dupPrefixRes = await app.inject({
          method: 'POST',
          url: '/v1/admin/sites',
          headers,
          payload: {
            slug: slug2,
            name: 'Duplicate Prefix',
            timezone: 'UTC',
            referencePrefix: prefix1,
          },
        });
        expect(dupPrefixRes.statusCode).toBe(409);
        expect(dupPrefixRes.json()).toEqual({
          ok: false,
          message: 'A site with this reference prefix already exists.',
        });
      });

      it('returns origins and activeTestRecipientCount on GET /sites and GET /sites/:slug without leaking recipient email strings', async () => {
        const suffix = uniqueSuffix();
        const env = makeTestEnv();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env,
          turnstile: makeTurnstileMock(),
          resend,
        });

        const slug = `list-get-${suffix}`;
        const origin = `https://list-get-${suffix}.example.test`;
        const activeEmail1 = `qa-secret-active1-${suffix}@example.test`;
        const activeEmail2 = `qa-secret-active2-${suffix}@example.test`;
        const revokedEmail = `qa-secret-revoked-${suffix}@example.test`;
        const expiredEmail = `qa-secret-expired-${suffix}@example.test`;

        const [site] = await handle.db
          .insert(sites)
          .values({
            slug,
            name: 'List & Get Studio',
            timezone: 'America/Chicago',
            referencePrefix: makePrefix('G', suffix),
          })
          .returning();
        trackedSiteIds.push(site!.id);

        await handle.db.insert(siteOrigins).values({ siteId: site!.id, origin });
        await handle.db.insert(testRecipients).values([
          { siteId: site!.id, email: activeEmail1 },
          { siteId: site!.id, email: activeEmail2, expiresAt: new Date(Date.now() + 3_600_000) },
          { siteId: site!.id, email: revokedEmail, revokedAt: new Date(Date.now() - 60_000) },
          { siteId: site!.id, email: expiredEmail, expiresAt: new Date(Date.now() - 60_000) },
        ]);

        const listRes = await app.inject({
          method: 'GET',
          url: '/v1/admin/sites',
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(listRes.statusCode).toBe(200);
        const listBody = listRes.json<{ ok: true; sites: AdminSiteDto[] }>();
        const foundInList = listBody.sites.find((s) => s.slug === slug);
        expect(foundInList).toBeDefined();
        expect(foundInList?.activeTestRecipientCount).toBe(2);
        expect(foundInList?.origins.map((o) => o.origin)).toEqual([origin]);

        const getRes = await app.inject({
          method: 'GET',
          url: `/v1/admin/sites/${slug}`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(getRes.statusCode).toBe(200);
        const getBody = getRes.json<{ ok: true; site: AdminSiteDto }>();
        expect(getBody.site.activeTestRecipientCount).toBe(2);
        expect(getBody.site.origins.map((o) => o.origin)).toEqual([origin]);

        // Zero test_recipients email leakage in either response
        for (const secretEmail of [activeEmail1, activeEmail2, revokedEmail, expiredEmail]) {
          expect(listRes.body).not.toContain(secretEmail);
          expect(getRes.body).not.toContain(secretEmail);
        }

        const missingRes = await app.inject({
          method: 'GET',
          url: `/v1/admin/sites/missing-${suffix}`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(missingRes.statusCode).toBe(404);
        expect(missingRes.json()).toEqual({ ok: false, message: 'Site not found.' });
      });

      it('patches editable fields, enforces mode/timezone/live-email guards, and promotes to live only when notificationEmail and site_origins exist', async () => {
        const suffix = uniqueSuffix();
        const env = makeTestEnv();
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env,
          turnstile: makeTurnstileMock(),
          resend,
        });

        const headers = {
          authorization: `Bearer ${env.adminApiKey}`,
          'content-type': 'application/json',
        };
        const slug = `patch-prom-${suffix}`;
        const origin = `https://patch-prom-${suffix}.example.test`;
        const ownerEmail = `owner-prom-${suffix}@example.test`;
        trackedSlugs.push(slug);

        const createRes = await app.inject({
          method: 'POST',
          url: '/v1/admin/sites',
          headers,
          payload: {
            slug,
            name: 'Initial Name',
            timezone: 'America/Chicago',
            referencePrefix: makePrefix('P', suffix),
          },
        });
        expect(createRes.statusCode).toBe(201);

        // PATCH rejects mode: 'live' -> 400
        const patchLiveRes = await app.inject({
          method: 'PATCH',
          url: `/v1/admin/sites/${slug}`,
          headers,
          payload: { mode: 'live' },
        });
        expect(patchLiveRes.statusCode).toBe(400);
        expect(patchLiveRes.json()).toEqual({
          ok: false,
          message: 'Use POST /v1/admin/sites/:slug/promote-live to promote a site to live mode.',
        });

        // PATCH rejects invalid timezone -> 400
        const patchBadTz = await app.inject({
          method: 'PATCH',
          url: `/v1/admin/sites/${slug}`,
          headers,
          payload: { timezone: 'america/chicago' },
        });
        expect(patchBadTz.statusCode).toBe(400);

        // promote-live rejects without notificationEmail -> 400
        const promoteNoEmail = await app.inject({
          method: 'POST',
          url: `/v1/admin/sites/${slug}/promote-live`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(promoteNoEmail.statusCode).toBe(400);
        expect(promoteNoEmail.json()).toEqual({
          ok: false,
          message: 'Cannot promote site to live mode without a notificationEmail.',
        });

        // PATCH updates name, timezone, notificationEmail, demoEmailDailyLimit, and mode demo -> disabled -> demo
        const patchDisable = await app.inject({
          method: 'PATCH',
          url: `/v1/admin/sites/${slug}`,
          headers,
          payload: {
            name: 'Updated Studio Name',
            timezone: 'Europe/Kyiv',
            notificationEmail: ownerEmail.toUpperCase(),
            demoEmailDailyLimit: 25,
            mode: 'disabled',
          },
        });
        expect(patchDisable.statusCode).toBe(200);
        const disabledSite = patchDisable.json<{ ok: true; site: AdminSiteDto }>().site;
        expect(disabledSite.name).toBe('Updated Studio Name');
        expect(disabledSite.timezone).toBe('Europe/Kyiv');
        expect(disabledSite.notificationEmail).toBe(ownerEmail);
        expect(disabledSite.demoEmailDailyLimit).toBe(25);
        expect(disabledSite.mode).toBe('disabled');

        const patchBackToDemo = await app.inject({
          method: 'PATCH',
          url: `/v1/admin/sites/${slug}`,
          headers,
          payload: { mode: 'demo' },
        });
        expect(patchBackToDemo.statusCode).toBe(200);
        expect(patchBackToDemo.json<{ ok: true; site: AdminSiteDto }>().site.mode).toBe('demo');

        // promote-live rejects without site_origins -> 400
        const promoteNoOrigins = await app.inject({
          method: 'POST',
          url: `/v1/admin/sites/${slug}/promote-live`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(promoteNoOrigins.statusCode).toBe(400);
        expect(promoteNoOrigins.json()).toEqual({
          ok: false,
          message: 'Cannot promote site to live mode without at least one registered origin.',
        });

        // Register an origin and promote to live -> 200
        const addOriginRes = await app.inject({
          method: 'POST',
          url: `/v1/admin/sites/${slug}/origins`,
          headers,
          payload: { origin },
        });
        expect(addOriginRes.statusCode).toBe(201);

        const promoteOk = await app.inject({
          method: 'POST',
          url: `/v1/admin/sites/${slug}/promote-live`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(promoteOk.statusCode).toBe(200);
        const liveSite = promoteOk.json<{ ok: true; site: AdminSiteDto }>().site;
        expect(liveSite.mode).toBe('live');
        expect(liveSite.liveEnabledAt).not.toBeNull();
        expect(Number.isFinite(Date.parse(liveSite.liveEnabledAt!))).toBe(true);

        // PATCH rejects clearing notificationEmail while site is live -> 400
        const clearEmailWhileLive = await app.inject({
          method: 'PATCH',
          url: `/v1/admin/sites/${slug}`,
          headers,
          payload: { notificationEmail: null },
        });
        expect(clearEmailWhileLive.statusCode).toBe(400);
        expect(clearEmailWhileLive.json()).toEqual({
          ok: false,
          message: 'Cannot clear notificationEmail while site is in live mode.',
        });
      });
    });

    // -----------------------------------------------------------------------
    // 3. site_origins CRUD & CORS Cache Invalidation
    // -----------------------------------------------------------------------
    describe('site_origins CRUD & OriginRegistry invalidation', () => {
      it('validates origins, rejects cross-site duplicates and malformed UUIDs, and immediately invalidates cached OriginRegistry lookups on add/delete', async () => {
        const suffix = uniqueSuffix();
        const env = makeTestEnv();
        // Use a 60s cache TTL so we genuinely verify immediate cache invalidation on POST/DELETE
        const originRegistry = createOriginRegistry({
          db: handle.db,
          env,
          cacheTtlMs: 60_000,
        });
        const { client: resend } = makeResendMock();
        const { app } = await mountApp({
          env,
          originRegistry,
          turnstile: makeTurnstileMock(),
          resend,
        });

        const headers = {
          authorization: `Bearer ${env.adminApiKey}`,
          'content-type': 'application/json',
        };
        const slugA = `orig-a-${suffix}`;
        const slugB = `orig-b-${suffix}`;
        trackedSlugs.push(slugA, slugB);

        const createA = await app.inject({
          method: 'POST',
          url: '/v1/admin/sites',
          headers,
          payload: {
            slug: slugA,
            name: 'Origin Site A',
            timezone: 'America/Chicago',
            referencePrefix: makePrefix('1', suffix),
          },
        });
        expect(createA.statusCode).toBe(201);

        const createB = await app.inject({
          method: 'POST',
          url: '/v1/admin/sites',
          headers,
          payload: {
            slug: slugB,
            name: 'Origin Site B',
            timezone: 'America/Chicago',
            referencePrefix: makePrefix('2', suffix),
          },
        });
        expect(createB.statusCode).toBe(201);

        const newOrigin = `https://fresh-${suffix}.example.test`;

        // Prime cache with miss
        expect(await originRegistry.isAllowedFormOrigin(newOrigin)).toBe(false);

        // Reject plain http:// and IPv4 literals -> 400
        const httpRes = await app.inject({
          method: 'POST',
          url: `/v1/admin/sites/${slugA}/origins`,
          headers,
          payload: { origin: `http://plain-${suffix}.example.test` },
        });
        expect(httpRes.statusCode).toBe(400);

        const ipv4Res = await app.inject({
          method: 'POST',
          url: `/v1/admin/sites/${slugA}/origins`,
          headers,
          payload: { origin: 'https://1.2.3.4' },
        });
        expect(ipv4Res.statusCode).toBe(400);

        // Add valid https:// origin -> 201 and immediately reflected in OriginRegistry
        const addRes = await app.inject({
          method: 'POST',
          url: `/v1/admin/sites/${slugA}/origins`,
          headers,
          payload: { origin: newOrigin },
        });
        expect(addRes.statusCode).toBe(201);
        const createdOrigin = addRes.json<{ ok: true; origin: AdminSiteOriginDto }>().origin;
        expect(createdOrigin.origin).toBe(newOrigin);

        expect(await originRegistry.isAllowedFormOrigin(newOrigin)).toBe(true);

        const listOriginsRes = await app.inject({
          method: 'GET',
          url: `/v1/admin/sites/${slugA}/origins`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(listOriginsRes.statusCode).toBe(200);
        expect(
          listOriginsRes
            .json<{ ok: true; origins: AdminSiteOriginDto[] }>()
            .origins.map((o) => o.origin),
        ).toEqual([newOrigin]);

        const formsPreflightAfterAdd = await app.inject({
          method: 'OPTIONS',
          url: `/v1/forms/${slugA}/submissions`,
          headers: {
            origin: newOrigin,
            'access-control-request-method': 'POST',
          },
        });
        expect(formsPreflightAfterAdd.headers['access-control-allow-origin']).toBe(newOrigin);

        // Duplicate across another site -> 409
        const dupAcrossSites = await app.inject({
          method: 'POST',
          url: `/v1/admin/sites/${slugB}/origins`,
          headers,
          payload: { origin: newOrigin },
        });
        expect(dupAcrossSites.statusCode).toBe(409);
        expect(dupAcrossSites.json()).toEqual({
          ok: false,
          message: 'Origin is already registered.',
        });

        // Malformed UUID on DELETE -> 400
        const badUuidDelete = await app.inject({
          method: 'DELETE',
          url: `/v1/admin/sites/${slugA}/origins/not-a-valid-uuid`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(badUuidDelete.statusCode).toBe(400);
        expect(badUuidDelete.json<{ ok: boolean }>().ok).toBe(false);

        // Delete valid origin -> 200 and immediately returns false from OriginRegistry
        const deleteRes = await app.inject({
          method: 'DELETE',
          url: `/v1/admin/sites/${slugA}/origins/${createdOrigin.id}`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(deleteRes.statusCode).toBe(200);
        expect(deleteRes.json()).toEqual({ ok: true, deletedId: createdOrigin.id });

        expect(await originRegistry.isAllowedFormOrigin(newOrigin)).toBe(false);

        const formsPreflightAfterDelete = await app.inject({
          method: 'OPTIONS',
          url: `/v1/forms/${slugA}/submissions`,
          headers: {
            origin: newOrigin,
            'access-control-request-method': 'POST',
          },
        });
        expect(formsPreflightAfterDelete.headers['access-control-allow-origin']).toBeUndefined();
      });
    });

    // -----------------------------------------------------------------------
    // 4. Dead-Letter Outbox Inspect & Manual Retry
    // -----------------------------------------------------------------------
    describe('Dead-letter outbox inspect & manual retry', () => {
      it('lists dead-letter rows with siteSlug/limit filters without customer PII and retries dead-letter items end-to-end', async () => {
        const suffix = uniqueSuffix();
        const env = makeTestEnv();

        const [siteA] = await handle.db
          .insert(sites)
          .values({
            slug: `dlq-a-${suffix}`,
            name: 'DLQ Site A',
            timezone: 'America/Chicago',
            referencePrefix: makePrefix('D', suffix),
          })
          .returning();
        const [siteB] = await handle.db
          .insert(sites)
          .values({
            slug: `dlq-b-${suffix}`,
            name: 'DLQ Site B',
            timezone: 'America/Chicago',
            referencePrefix: makePrefix('E', suffix),
          })
          .returning();
        trackedSiteIds.push(siteA!.id, siteB!.id);

        const qaEmailA = `qa-dlq-a-${suffix}@example.test`;
        const qaEmailB = `qa-dlq-b-${suffix}@example.test`;
        const [recipA] = await handle.db
          .insert(testRecipients)
          .values({ siteId: siteA!.id, email: qaEmailA })
          .returning();
        const [recipB] = await handle.db
          .insert(testRecipients)
          .values({ siteId: siteB!.id, email: qaEmailB })
          .returning();

        const sensitiveNotes = `PRIVATE-CUSTOMER-NOTES-${suffix}`;
        const sensitiveCustomerName = `Secret Customer ${suffix}`;
        const sensitiveCustomerEmail = `private-lead-${suffix}@example.test`;

        const refA1 = generateReferenceId(siteA!.referencePrefix);
        const refA2 = generateReferenceId(siteA!.referencePrefix);
        const refASent = generateReferenceId(siteA!.referencePrefix);
        const refB1 = generateReferenceId(siteB!.referencePrefix);

        const [subA1, subA2, subASent, subB1] = await handle.db
          .insert(submissions)
          .values([
            {
              siteId: siteA!.id,
              formType: 'contact',
              referenceId: refA1,
              modeAtCapture: 'demo',
              customerName: sensitiveCustomerName,
              customerContact: '+1-555-0188',
              customerEmail: sensitiveCustomerEmail,
              notes: sensitiveNotes,
              idempotencyKey: `idem-dlq-a1-${suffix}`,
              requestHash: '1'.repeat(64),
            },
            {
              siteId: siteA!.id,
              formType: 'contact',
              referenceId: refA2,
              modeAtCapture: 'demo',
              customerName: sensitiveCustomerName,
              customerContact: '+1-555-0188',
              customerEmail: sensitiveCustomerEmail,
              notes: sensitiveNotes,
              idempotencyKey: `idem-dlq-a2-${suffix}`,
              requestHash: '2'.repeat(64),
            },
            {
              siteId: siteA!.id,
              formType: 'contact',
              referenceId: refASent,
              modeAtCapture: 'demo',
              customerName: 'Already Sent',
              customerContact: '+1-555-0189',
              idempotencyKey: `idem-dlq-asent-${suffix}`,
              requestHash: '3'.repeat(64),
            },
            {
              siteId: siteB!.id,
              formType: 'contact',
              referenceId: refB1,
              modeAtCapture: 'demo',
              customerName: sensitiveCustomerName,
              customerContact: '+1-555-0190',
              notes: sensitiveNotes,
              idempotencyKey: `idem-dlq-b1-${suffix}`,
              requestHash: '4'.repeat(64),
            },
          ])
          .returning();

        const [dlqA1, dlqA2, sentA, dlqB1] = await handle.db
          .insert(notificationOutbox)
          .values([
            {
              siteId: siteA!.id,
              submissionId: subA1!.id,
              deliveryMode: 'demo',
              testRecipientId: recipA!.id,
              recipientEmail: qaEmailA,
              status: 'dead_letter',
              attempts: 5,
              maxAttempts: 5,
              lastError: 'Resend API temporary failure (HTTP 503).',
              payload: { referenceId: refA1, formType: 'contact', siteSlug: siteA!.slug },
            },
            {
              siteId: siteA!.id,
              submissionId: subA2!.id,
              deliveryMode: 'demo',
              testRecipientId: recipA!.id,
              recipientEmail: qaEmailA,
              status: 'dead_letter',
              attempts: 5,
              maxAttempts: 5,
              lastError: 'Resend API rejected request (HTTP 422).',
              payload: { referenceId: refA2, formType: 'contact', siteSlug: siteA!.slug },
            },
            {
              siteId: siteA!.id,
              submissionId: subASent!.id,
              deliveryMode: 'demo',
              testRecipientId: recipA!.id,
              recipientEmail: qaEmailA,
              status: 'sent',
              attempts: 1,
              maxAttempts: 5,
              sentAt: new Date(),
              providerMessageId: 're_already_sent',
              payload: { referenceId: refASent, formType: 'contact', siteSlug: siteA!.slug },
            },
            {
              siteId: siteB!.id,
              submissionId: subB1!.id,
              deliveryMode: 'demo',
              testRecipientId: recipB!.id,
              recipientEmail: qaEmailB,
              status: 'dead_letter',
              attempts: 5,
              maxAttempts: 5,
              lastError: 'Worker lease expired after max attempts',
              payload: { referenceId: refB1, formType: 'contact', siteSlug: siteB!.slug },
            },
          ])
          .returning();

        const { client: resend, sendEmail } = makeResendMock(async () => ({
          ok: true,
          messageId: 're_retried_success',
        }));

        const worker = createOutboxWorker({
          db: handle.db,
          env,
          resend,
          logger: makeSilentLogger(),
        });
        trackedWorkers.push(worker);
        const nudgeSpy = vi.spyOn(worker, 'nudge');

        const { app } = await mountApp({
          env,
          turnstile: makeTurnstileMock(),
          resend,
          outboxWorker: worker,
        });

        // List all dead-letter items (must include our 3 DLQ items, exclude sentA, leak zero customer PII)
        const listAllRes = await app.inject({
          method: 'GET',
          url: '/v1/admin/outbox/dead-letter',
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(listAllRes.statusCode).toBe(200);
        const listAll = listAllRes.json<{ ok: true; items: AdminOutboxItemDto[] }>();
        const ourIds = new Set([dlqA1!.id, dlqA2!.id, dlqB1!.id]);
        const returnedOurItems = listAll.items.filter((item) => ourIds.has(item.id));
        expect(returnedOurItems).toHaveLength(3);
        expect(listAll.items.some((item) => item.id === sentA!.id)).toBe(false);

        const dlqA1Item = returnedOurItems.find((item) => item.id === dlqA1!.id);
        expect(dlqA1Item?.referenceId).toBe(refA1);
        expect(dlqA1Item?.lastError).toBe('Resend API temporary failure (HTTP 503).');

        // Confirm raw customer notes / PII are NOT dumped
        expect(listAllRes.body).not.toContain(sensitiveNotes);
        expect(listAllRes.body).not.toContain(sensitiveCustomerName);
        expect(listAllRes.body).not.toContain(sensitiveCustomerEmail);

        // Filter by siteSlug and limit
        const filteredRes = await app.inject({
          method: 'GET',
          url: `/v1/admin/outbox/dead-letter?siteSlug=${siteA!.slug}&limit=1`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(filteredRes.statusCode).toBe(200);
        const filtered = filteredRes.json<{ ok: true; items: AdminOutboxItemDto[] }>();
        expect(filtered.items).toHaveLength(1);
        expect(filtered.items[0]?.siteSlug).toBe(siteA!.slug);

        // Malformed UUID -> 400
        const badUuidRes = await app.inject({
          method: 'POST',
          url: '/v1/admin/outbox/not-a-uuid/retry',
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(badUuidRes.statusCode).toBe(400);
        expect(badUuidRes.json<{ ok: boolean }>().ok).toBe(false);

        // Non-dead-letter row -> 409
        const nonDlqRes = await app.inject({
          method: 'POST',
          url: `/v1/admin/outbox/${sentA!.id}/retry`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(nonDlqRes.statusCode).toBe(409);
        expect(nonDlqRes.json<{ ok: boolean; message: string }>().message).toContain('dead_letter');

        // Valid dead-letter retry -> transitions to pending (attempts=0), nudges worker, delivers on drain
        const retryRes = await app.inject({
          method: 'POST',
          url: `/v1/admin/outbox/${dlqA1!.id}/retry`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(retryRes.statusCode).toBe(200);
        const retriedItem = retryRes.json<{ ok: true; item: AdminOutboxItemDto }>().item;
        expect(retriedItem.status).toBe('pending');
        expect(retriedItem.attempts).toBe(0);
        expect(retriedItem.lastError).toBeNull();
        expect(nudgeSpy).toHaveBeenCalledTimes(1);

        await worker.drainOnce();

        expect(sendEmail).toHaveBeenCalledTimes(1);
        expect(sendEmail.mock.calls[0]?.[0].idempotencyKey).toBe(dlqA1!.id);
        expect(sendEmail.mock.calls[0]?.[0].to).toBe(qaEmailA);

        const [delivered] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, dlqA1!.id));
        expect(delivered?.status).toBe('sent');
        expect(delivered?.providerMessageId).toBe('re_retried_success');
        expect(delivered?.sentAt).toBeInstanceOf(Date);
        expect(worker.hasPendingTimer()).toBe(false);
      });

      async function seedLiveDeadLetterFixture(params: {
        suffix: string;
        slugPrefix: string;
        prefixTag: string;
        notificationEmail: string;
        lastError?: string;
      }) {
        const originalLastError = params.lastError ?? 'Resend API temporary failure (HTTP 503).';
        const [site] = await handle.db
          .insert(sites)
          .values({
            slug: `${params.slugPrefix}-${params.suffix}`,
            name: `Live DLQ ${params.slugPrefix}`,
            mode: 'live',
            timezone: 'America/Chicago',
            referencePrefix: makePrefix(params.prefixTag, params.suffix),
            notificationEmail: params.notificationEmail,
            liveEnabledAt: new Date(),
          })
          .returning();
        trackedSiteIds.push(site!.id);

        const referenceId = generateReferenceId(site!.referencePrefix);
        const [submission] = await handle.db
          .insert(submissions)
          .values({
            siteId: site!.id,
            formType: 'contact',
            referenceId,
            modeAtCapture: 'live',
            customerName: 'Jordan Lee',
            customerContact: '+1-555-0191',
            customerEmail: `customer-${params.suffix}@example.test`,
            notes: 'Requesting service quote.',
            idempotencyKey: `idem-${params.slugPrefix}-${params.suffix}`,
            requestHash: 'a'.repeat(64),
          })
          .returning();

        const [outboxRow] = await handle.db
          .insert(notificationOutbox)
          .values({
            siteId: site!.id,
            submissionId: submission!.id,
            deliveryMode: 'live',
            testRecipientId: null,
            recipientEmail: params.notificationEmail,
            status: 'dead_letter',
            attempts: 5,
            maxAttempts: 5,
            lastError: originalLastError,
            payload: { referenceId, formType: 'contact', siteSlug: site!.slug },
          })
          .returning();

        return {
          site: site!,
          submission: submission!,
          outboxRow: outboxRow!,
          originalLastError,
        };
      }

      async function seedDemoDeadLetterFixture(params: {
        suffix: string;
        slugPrefix: string;
        prefixTag: string;
        recipientEmail: string;
        lastError?: string;
      }) {
        const originalLastError = params.lastError ?? 'Resend API temporary failure (HTTP 503).';
        const [site] = await handle.db
          .insert(sites)
          .values({
            slug: `${params.slugPrefix}-${params.suffix}`,
            name: `Demo DLQ ${params.slugPrefix}`,
            mode: 'demo',
            timezone: 'America/Chicago',
            referencePrefix: makePrefix(params.prefixTag, params.suffix),
          })
          .returning();
        trackedSiteIds.push(site!.id);

        const [recipient] = await handle.db
          .insert(testRecipients)
          .values({
            siteId: site!.id,
            email: params.recipientEmail,
          })
          .returning();

        const referenceId = generateReferenceId(site!.referencePrefix);
        const [submission] = await handle.db
          .insert(submissions)
          .values({
            siteId: site!.id,
            formType: 'contact',
            referenceId,
            modeAtCapture: 'demo',
            customerName: 'Taylor Morgan',
            customerContact: '+1-555-0192',
            customerEmail: `customer-${params.suffix}@example.test`,
            notes: 'Demo form submission.',
            idempotencyKey: `idem-${params.slugPrefix}-${params.suffix}`,
            requestHash: 'b'.repeat(64),
          })
          .returning();

        const [outboxRow] = await handle.db
          .insert(notificationOutbox)
          .values({
            siteId: site!.id,
            submissionId: submission!.id,
            deliveryMode: 'demo',
            testRecipientId: recipient!.id,
            recipientEmail: params.recipientEmail,
            status: 'dead_letter',
            attempts: 5,
            maxAttempts: 5,
            lastError: originalLastError,
            payload: { referenceId, formType: 'contact', siteSlug: site!.slug },
          })
          .returning();

        return {
          site: site!,
          recipient: recipient!,
          submission: submission!,
          outboxRow: outboxRow!,
          originalLastError,
        };
      }

      it('rejects retrying a live dead-letter row with 409 when ALLOW_LIVE_DELIVERY=false without mutating status or nudging worker', async () => {
        const suffix = uniqueSuffix();
        const env = makeTestEnv();
        expect(env.allowLiveDelivery).toBe(false);

        const { outboxRow, originalLastError } = await seedLiveDeadLetterFixture({
          suffix,
          slugPrefix: 'dlq-live-off',
          prefixTag: 'L',
          notificationEmail: `owner-live-off-${suffix}@example.test`,
        });

        const { client: resend, sendEmail } = makeResendMock();
        const worker = createOutboxWorker({
          db: handle.db,
          env,
          resend,
          logger: makeSilentLogger(),
        });
        trackedWorkers.push(worker);
        const nudgeSpy = vi.spyOn(worker, 'nudge');

        const { app } = await mountApp({
          env,
          turnstile: makeTurnstileMock(),
          resend,
          outboxWorker: worker,
        });

        const retryRes = await app.inject({
          method: 'POST',
          url: `/v1/admin/outbox/${outboxRow.id}/retry`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(retryRes.statusCode).toBe(409);
        const retryBody = retryRes.json<{ ok: boolean; message: string }>();
        expect(retryBody.ok).toBe(false);
        expect(retryBody.message).toContain('ALLOW_LIVE_DELIVERY');
        expect(nudgeSpy).not.toHaveBeenCalled();
        expect(sendEmail).not.toHaveBeenCalled();

        const [persisted] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, outboxRow.id));
        expect(persisted?.status).toBe('dead_letter');
        expect(persisted?.attempts).toBe(5);
        expect(persisted?.lastError).toBe(originalLastError);
        expect(persisted?.leasedUntil).toBeNull();
      });

      it('rejects retrying a live dead-letter row with 409 when site was demoted from live to demo', async () => {
        const suffix = uniqueSuffix();
        const env = makeProdEnv();
        expect(env.allowLiveDelivery).toBe(true);

        const { site, outboxRow, originalLastError } = await seedLiveDeadLetterFixture({
          suffix,
          slugPrefix: 'dlq-demoted',
          prefixTag: 'M',
          notificationEmail: `owner-demoted-${suffix}@example.test`,
        });

        await handle.db
          .update(sites)
          .set({ mode: 'demo', updatedAt: new Date() })
          .where(eq(sites.id, site.id));

        const { client: resend, sendEmail } = makeResendMock();
        const worker = createOutboxWorker({
          db: handle.db,
          env,
          resend,
          logger: makeSilentLogger(),
        });
        trackedWorkers.push(worker);
        const nudgeSpy = vi.spyOn(worker, 'nudge');

        const { app } = await mountApp({
          env,
          turnstile: makeTurnstileMock(),
          resend,
          outboxWorker: worker,
        });

        const retryRes = await app.inject({
          method: 'POST',
          url: `/v1/admin/outbox/${outboxRow.id}/retry`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(retryRes.statusCode).toBe(409);
        const retryBody = retryRes.json<{ ok: boolean; message: string }>();
        expect(retryBody.ok).toBe(false);
        expect(retryBody.message).toContain('live mode');
        expect(nudgeSpy).not.toHaveBeenCalled();
        expect(sendEmail).not.toHaveBeenCalled();

        const [persisted] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, outboxRow.id));
        expect(persisted?.status).toBe('dead_letter');
        expect(persisted?.attempts).toBe(5);
        expect(persisted?.lastError).toBe(originalLastError);
        expect(persisted?.leasedUntil).toBeNull();
      });

      it('retargets and retries a live dead-letter row to the updated site notificationEmail with a fresh idempotency key (including A -> B -> A oscillation)', async () => {
        const suffix = uniqueSuffix();
        const env = makeProdEnv();
        const oldEmail = `owner-old-${suffix}@example.test`;
        const newEmail = `owner-new-${suffix}@example.test`;

        const { site, outboxRow, originalLastError } = await seedLiveDeadLetterFixture({
          suffix,
          slugPrefix: 'dlq-rotated',
          prefixTag: 'N',
          notificationEmail: oldEmail,
        });

        const { client: resend, sendEmail } = makeResendMock();
        sendEmail
          .mockResolvedValueOnce({
            ok: false,
            retryable: false,
            statusCode: 422,
            error: 'Resend API rejected request (HTTP 422: validation_error).',
          })
          .mockResolvedValueOnce({
            ok: true,
            messageId: 're_dlq_osc_success',
          });

        const worker = createOutboxWorker({
          db: handle.db,
          env,
          resend,
          logger: makeSilentLogger(),
        });
        trackedWorkers.push(worker);
        const nudgeSpy = vi.spyOn(worker, 'nudge').mockImplementation(() => {});

        const { app } = await mountApp({
          env,
          turnstile: makeTurnstileMock(),
          resend,
          outboxWorker: worker,
        });

        // PATCH site email A -> B: dead_letter row stays in dead_letter without auto-nudge
        const patchToNew = await app.inject({
          method: 'PATCH',
          url: `/v1/admin/sites/${site.slug}`,
          headers: {
            authorization: `Bearer ${env.adminApiKey}`,
            'content-type': 'application/json',
          },
          payload: { notificationEmail: newEmail },
        });
        expect(patchToNew.statusCode).toBe(200);
        expect(nudgeSpy).not.toHaveBeenCalled();

        const [stillDlq] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, outboxRow.id));
        expect(stillDlq?.status).toBe('dead_letter');
        expect(stillDlq?.recipientEmail).toBe(oldEmail);
        expect(stillDlq?.lastError).toBe(originalLastError);

        // Retry retargets dead-letter row in-place to newEmail with a fresh Resend key
        const retryToNew = await app.inject({
          method: 'POST',
          url: `/v1/admin/outbox/${outboxRow.id}/retry`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(retryToNew.statusCode).toBe(200);
        const retriedItem = retryToNew.json<{ ok: true; item: AdminOutboxItemDto }>().item;
        expect(retriedItem.id).toBe(outboxRow.id);
        expect(retriedItem.recipientEmail).toBe(newEmail);
        expect(retriedItem.status).toBe('pending');
        expect(retriedItem.attempts).toBe(0);
        expect(retriedItem.lastError).toBeNull();
        expect(nudgeSpy).toHaveBeenCalledTimes(1);

        // Drain 1 fails with 422 -> back to dead_letter with newEmail and key1
        const drain1 = await worker.drainOnce();
        expect(drain1.deadLettered).toBe(1);
        expect(sendEmail).toHaveBeenCalledTimes(1);
        const call1 = sendEmail.mock.calls[0]![0];
        expect(call1.to).toBe(newEmail);
        expect(call1.idempotencyKey).not.toBe(outboxRow.id);

        // Oscillate site email B -> A, then retry again -> succeeds with distinct key2
        const patchBackToOld = await app.inject({
          method: 'PATCH',
          url: `/v1/admin/sites/${site.slug}`,
          headers: {
            authorization: `Bearer ${env.adminApiKey}`,
            'content-type': 'application/json',
          },
          payload: { notificationEmail: oldEmail },
        });
        expect(patchBackToOld.statusCode).toBe(200);

        const retryBackToOld = await app.inject({
          method: 'POST',
          url: `/v1/admin/outbox/${outboxRow.id}/retry`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(retryBackToOld.statusCode).toBe(200);
        expect(
          retryBackToOld.json<{ ok: true; item: AdminOutboxItemDto }>().item.recipientEmail,
        ).toBe(oldEmail);

        const drain2 = await worker.drainOnce();
        expect(drain2.sent).toBe(1);
        expect(sendEmail).toHaveBeenCalledTimes(2);
        const call2 = sendEmail.mock.calls[1]![0];
        expect(call2.to).toBe(oldEmail);
        expect(call2.idempotencyKey).not.toBe(outboxRow.id);
        expect(call2.idempotencyKey).not.toBe(call1.idempotencyKey);

        const [delivered] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, outboxRow.id));
        expect(delivered?.status).toBe('sent');
        expect(delivered?.recipientEmail).toBe(oldEmail);
        expect(delivered?.providerMessageId).toBe('re_dlq_osc_success');
        expect(worker.hasPendingTimer()).toBe(false);
      });

      it('rejects retrying a rotated live dead-letter row with 409 without leaking emails when a row for the current notificationEmail already exists', async () => {
        const suffix = uniqueSuffix();
        const env = makeProdEnv();
        const oldEmail = `owner-dup-old-${suffix}@example.test`;
        const newEmail = `owner-dup-new-${suffix}@example.test`;

        const { site, submission, outboxRow, originalLastError } = await seedLiveDeadLetterFixture({
          suffix,
          slugPrefix: 'dlq-rot-dup',
          prefixTag: 'Q',
          notificationEmail: oldEmail,
        });

        await handle.db
          .update(sites)
          .set({ notificationEmail: newEmail, updatedAt: new Date() })
          .where(eq(sites.id, site.id));

        await handle.db.insert(notificationOutbox).values({
          siteId: site.id,
          submissionId: submission.id,
          deliveryMode: 'live',
          testRecipientId: null,
          recipientEmail: newEmail,
          status: 'sent',
          attempts: 1,
          maxAttempts: 5,
          sentAt: new Date(),
          providerMessageId: 're_existing_new_email',
          payload: { referenceId: submission.referenceId },
        });

        const { client: resend, sendEmail } = makeResendMock();
        const worker = createOutboxWorker({
          db: handle.db,
          env,
          resend,
          logger: makeSilentLogger(),
        });
        trackedWorkers.push(worker);
        const nudgeSpy = vi.spyOn(worker, 'nudge').mockImplementation(() => {});

        const { app } = await mountApp({
          env,
          turnstile: makeTurnstileMock(),
          resend,
          outboxWorker: worker,
        });

        const retryRes = await app.inject({
          method: 'POST',
          url: `/v1/admin/outbox/${outboxRow.id}/retry`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(retryRes.statusCode).toBe(409);
        const retryBody = retryRes.json<{ ok: boolean; message: string }>();
        expect(retryBody.ok).toBe(false);
        expect(retryBody.message).toContain('notificationEmail');
        expect(retryRes.body).not.toContain(oldEmail);
        expect(retryRes.body).not.toContain(newEmail);
        expect(nudgeSpy).not.toHaveBeenCalled();
        expect(sendEmail).not.toHaveBeenCalled();

        const [persisted] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, outboxRow.id));
        expect(persisted?.status).toBe('dead_letter');
        expect(persisted?.attempts).toBe(5);
        expect(persisted?.lastError).toBe(originalLastError);
        expect(persisted?.recipientEmail).toBe(oldEmail);
        expect(persisted?.leasedUntil).toBeNull();
      });

      it('reactivates a conflicting cancelled target row and delivers when retrying a rotated live dead-letter item', async () => {
        const suffix = uniqueSuffix();
        const env = makeProdEnv();
        const oldEmail = `owner-cxl-old-${suffix}@example.test`;
        const newEmail = `owner-cxl-new-${suffix}@example.test`;

        const { site, submission, outboxRow } = await seedLiveDeadLetterFixture({
          suffix,
          slugPrefix: 'dlq-rot-cxl',
          prefixTag: 'Z',
          notificationEmail: oldEmail,
        });

        await handle.db
          .update(sites)
          .set({ notificationEmail: newEmail, updatedAt: new Date() })
          .where(eq(sites.id, site.id));

        const [cancelledTarget] = await handle.db
          .insert(notificationOutbox)
          .values({
            siteId: site.id,
            submissionId: submission.id,
            deliveryMode: 'live',
            testRecipientId: null,
            recipientEmail: newEmail,
            status: 'cancelled',
            attempts: 0,
            maxAttempts: 5,
            lastError: 'Previously cancelled.',
            payload: { referenceId: submission.referenceId },
          })
          .returning();

        const { client: resend, sendEmail } = makeResendMock(async () => ({
          ok: true,
          messageId: 're_retry_reactivated_ok',
        }));
        const worker = createOutboxWorker({
          db: handle.db,
          env,
          resend,
          logger: makeSilentLogger(),
        });
        trackedWorkers.push(worker);
        const nudgeSpy = vi.spyOn(worker, 'nudge').mockImplementation(() => {});

        const { app } = await mountApp({
          env,
          turnstile: makeTurnstileMock(),
          resend,
          outboxWorker: worker,
        });

        const retryRes = await app.inject({
          method: 'POST',
          url: `/v1/admin/outbox/${outboxRow.id}/retry`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(retryRes.statusCode).toBe(200);
        const retriedItem = retryRes.json<{ ok: true; item: AdminOutboxItemDto }>().item;
        expect(retriedItem.id).toBe(cancelledTarget!.id);
        expect(retriedItem.recipientEmail).toBe(newEmail);
        expect(retriedItem.status).toBe('pending');
        expect(retriedItem.attempts).toBe(0);
        expect(retriedItem.lastError).toBeNull();
        expect(nudgeSpy).toHaveBeenCalledTimes(1);

        const [oldSuperseded] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, outboxRow.id));
        expect(oldSuperseded?.status).toBe('cancelled');
        expect(oldSuperseded?.lastError).not.toContain(oldEmail);
        expect(oldSuperseded?.lastError).not.toContain(newEmail);

        const drain = await worker.drainOnce();
        expect(drain.sent).toBe(1);
        expect(sendEmail).toHaveBeenCalledTimes(1);
        expect(sendEmail.mock.calls[0]![0].to).toBe(newEmail);
        expect(sendEmail.mock.calls[0]![0].idempotencyKey).not.toBe(outboxRow.id);
        expect(sendEmail.mock.calls[0]![0].idempotencyKey).not.toBe(cancelledTarget!.id);

        const [delivered] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, cancelledTarget!.id));
        expect(delivered?.status).toBe('sent');
        expect(delivered?.providerMessageId).toBe('re_retry_reactivated_ok');
        expect(worker.hasPendingTimer()).toBe(false);
      });

      it('does not retarget pending live rows or nudge worker on PATCH when ALLOW_LIVE_DELIVERY=false', async () => {
        const suffix = uniqueSuffix();
        const env = makeTestEnv();
        expect(env.allowLiveDelivery).toBe(false);

        const oldEmail = `owner-ks-old-${suffix}@example.test`;
        const newEmail = `owner-ks-new-${suffix}@example.test`;

        const { site, outboxRow } = await seedLiveDeadLetterFixture({
          suffix,
          slugPrefix: 'patch-ks',
          prefixTag: 'K',
          notificationEmail: oldEmail,
        });

        await handle.db
          .update(notificationOutbox)
          .set({ status: 'pending', attempts: 0, lastError: null })
          .where(eq(notificationOutbox.id, outboxRow.id));

        const { client: resend, sendEmail } = makeResendMock();
        const worker = createOutboxWorker({
          db: handle.db,
          env,
          resend,
          logger: makeSilentLogger(),
        });
        trackedWorkers.push(worker);
        const nudgeSpy = vi.spyOn(worker, 'nudge').mockImplementation(() => {});

        const { app } = await mountApp({
          env,
          turnstile: makeTurnstileMock(),
          resend,
          outboxWorker: worker,
        });

        const patchRes = await app.inject({
          method: 'PATCH',
          url: `/v1/admin/sites/${site.slug}`,
          headers: {
            authorization: `Bearer ${env.adminApiKey}`,
            'content-type': 'application/json',
          },
          payload: { notificationEmail: newEmail },
        });
        expect(patchRes.statusCode).toBe(200);
        expect(nudgeSpy).not.toHaveBeenCalled();
        expect(sendEmail).not.toHaveBeenCalled();

        const [persisted] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, outboxRow.id));
        expect(persisted?.status).toBe('pending');
        expect(persisted?.recipientEmail).toBe(oldEmail);
      });

      it('rejects retrying a demo dead-letter row with 409 when linked test_recipient is revoked', async () => {
        const suffix = uniqueSuffix();
        const env = makeTestEnv();

        const { recipient, outboxRow, originalLastError } = await seedDemoDeadLetterFixture({
          suffix,
          slugPrefix: 'dlq-revoked',
          prefixTag: 'V',
          recipientEmail: `qa-revoked-${suffix}@example.test`,
        });

        await handle.db
          .update(testRecipients)
          .set({ revokedAt: new Date() })
          .where(eq(testRecipients.id, recipient.id));

        const { client: resend, sendEmail } = makeResendMock();
        const worker = createOutboxWorker({
          db: handle.db,
          env,
          resend,
          logger: makeSilentLogger(),
        });
        trackedWorkers.push(worker);
        const nudgeSpy = vi.spyOn(worker, 'nudge');

        const { app } = await mountApp({
          env,
          turnstile: makeTurnstileMock(),
          resend,
          outboxWorker: worker,
        });

        const retryRes = await app.inject({
          method: 'POST',
          url: `/v1/admin/outbox/${outboxRow.id}/retry`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(retryRes.statusCode).toBe(409);
        const retryBody = retryRes.json<{ ok: boolean; message: string }>();
        expect(retryBody.ok).toBe(false);
        expect(retryBody.message).toContain('revoked');
        expect(nudgeSpy).not.toHaveBeenCalled();
        expect(sendEmail).not.toHaveBeenCalled();

        const [persisted] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, outboxRow.id));
        expect(persisted?.status).toBe('dead_letter');
        expect(persisted?.attempts).toBe(5);
        expect(persisted?.lastError).toBe(originalLastError);
        expect(persisted?.leasedUntil).toBeNull();
      });

      it('rejects retrying a demo dead-letter row with 409 when linked test_recipient is expired (expiresAt <= now)', async () => {
        const suffix = uniqueSuffix();
        const env = makeTestEnv();

        const { recipient, outboxRow, originalLastError } = await seedDemoDeadLetterFixture({
          suffix,
          slugPrefix: 'dlq-expired',
          prefixTag: 'X',
          recipientEmail: `qa-expired-${suffix}@example.test`,
        });

        // Pin expiresAt ahead of wall clock and inject now === expiresAt so this verifies
        // both exact inclusive expiresAt <= now boundary enforcement and deps.now injection.
        const expiresAt = new Date(Date.now() + 60_000);
        const clockNow = () => new Date(expiresAt.getTime());

        await handle.db
          .update(testRecipients)
          .set({ expiresAt })
          .where(eq(testRecipients.id, recipient.id));

        const { client: resend, sendEmail } = makeResendMock();
        const worker = createOutboxWorker({
          db: handle.db,
          env,
          resend,
          logger: makeSilentLogger(),
          now: clockNow,
        });
        trackedWorkers.push(worker);
        const nudgeSpy = vi.spyOn(worker, 'nudge');

        const { app } = await mountApp({
          env,
          turnstile: makeTurnstileMock(),
          resend,
          outboxWorker: worker,
          now: clockNow,
        });

        const retryRes = await app.inject({
          method: 'POST',
          url: `/v1/admin/outbox/${outboxRow.id}/retry`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(retryRes.statusCode).toBe(409);
        const retryBody = retryRes.json<{ ok: boolean; message: string }>();
        expect(retryBody.ok).toBe(false);
        expect(retryBody.message).toContain('expired');
        expect(nudgeSpy).not.toHaveBeenCalled();
        expect(sendEmail).not.toHaveBeenCalled();

        const [persisted] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, outboxRow.id));
        expect(persisted?.status).toBe('dead_letter');
        expect(persisted?.attempts).toBe(5);
        expect(persisted?.lastError).toBe(originalLastError);
        expect(persisted?.leasedUntil).toBeNull();
      });

      it('retries a live dead-letter row end-to-end when ALLOW_LIVE_DELIVERY=true, site is live, and notificationEmail matches', async () => {
        const suffix = uniqueSuffix();
        const env = makeProdEnv();
        expect(env.allowLiveDelivery).toBe(true);

        const ownerEmail = `owner-live-ok-${suffix}@example.test`;
        const { outboxRow } = await seedLiveDeadLetterFixture({
          suffix,
          slugPrefix: 'dlq-live-ok',
          prefixTag: 'H',
          notificationEmail: ownerEmail,
        });

        const { client: resend, sendEmail } = makeResendMock(async () => ({
          ok: true,
          messageId: 're_live_retried_success',
        }));
        const worker = createOutboxWorker({
          db: handle.db,
          env,
          resend,
          logger: makeSilentLogger(),
        });
        trackedWorkers.push(worker);
        const nudgeSpy = vi.spyOn(worker, 'nudge');

        const { app } = await mountApp({
          env,
          turnstile: makeTurnstileMock(),
          resend,
          outboxWorker: worker,
        });

        const retryRes = await app.inject({
          method: 'POST',
          url: `/v1/admin/outbox/${outboxRow.id}/retry`,
          headers: { authorization: `Bearer ${env.adminApiKey}` },
        });
        expect(retryRes.statusCode).toBe(200);
        const retriedItem = retryRes.json<{ ok: true; item: AdminOutboxItemDto }>().item;
        expect(retriedItem.id).toBe(outboxRow.id);
        expect(retriedItem.deliveryMode).toBe('live');
        expect(retriedItem.recipientEmail).toBe(ownerEmail);
        expect(retriedItem.status).toBe('pending');
        expect(retriedItem.attempts).toBe(0);
        expect(retriedItem.lastError).toBeNull();
        expect(nudgeSpy).toHaveBeenCalledTimes(1);

        await worker.drainOnce();

        expect(sendEmail).toHaveBeenCalledTimes(1);
        expect(sendEmail.mock.calls[0]?.[0].idempotencyKey).toBe(outboxRow.id);
        expect(sendEmail.mock.calls[0]?.[0].to).toBe(ownerEmail);

        const [delivered] = await handle.db
          .select()
          .from(notificationOutbox)
          .where(eq(notificationOutbox.id, outboxRow.id));
        expect(delivered?.status).toBe('sent');
        expect(delivered?.attempts).toBe(1);
        expect(delivered?.providerMessageId).toBe('re_live_retried_success');
        expect(delivered?.sentAt).toBeInstanceOf(Date);
        expect(delivered?.lastError).toBeNull();
        expect(worker.hasPendingTimer()).toBe(false);
      });
    });

    // -----------------------------------------------------------------------
    // 5. seedDemoCatalog Postgres 18 Integration
    // -----------------------------------------------------------------------
    describe('seedDemoCatalog Postgres 18 integration', () => {
      it('idempotently seeds all 4 demo sites, origins, and test_recipients without resurrecting deleted origins or overwriting live sites', async () => {
        const suffix = uniqueSuffix();
        const demoSlugs = DEMO_SEED_SITES.map((s) => s.slug);
        const seedEmail1 = `qa-seed1-${suffix}@example.test`;
        const seedEmail2 = `qa-seed2-${suffix}@example.test`;

        const preExistingRows = await handle.db
          .select({ slug: sites.slug })
          .from(sites)
          .where(inArray(sites.slug, demoSlugs));
        const preExistingSlugs = new Set(preExistingRows.map((r) => r.slug));

        try {
          if (preExistingSlugs.size === 0) {
            // 1st run on clean DB: inserts all 4 demo sites, 4 origins, 4 test_recipients
            const run1 = await seedDemoCatalog(handle.db, { demoRecipientEmail: seedEmail1 });
            expect(run1).toEqual({
              sitesInserted: 4,
              sitesExisting: 0,
              originsInserted: 4,
              recipientsInserted: 4,
              recipientsExisting: 0,
            });

            const seededSites = await handle.db
              .select()
              .from(sites)
              .where(inArray(sites.slug, demoSlugs));
            expect(seededSites.map((s) => s.slug).sort()).toEqual([
              'apex',
              'detail-doctor',
              'dgn',
              'gwerkz',
            ]);
            expect(seededSites.every((s) => s.mode === 'demo')).toBe(true);

            const seededSiteIds = seededSites.map((s) => s.id);
            const seededOrigins = await handle.db
              .select()
              .from(siteOrigins)
              .where(inArray(siteOrigins.siteId, seededSiteIds));
            expect(seededOrigins).toHaveLength(4);

            const seededRecipients = await handle.db
              .select()
              .from(testRecipients)
              .where(inArray(testRecipients.siteId, seededSiteIds));
            expect(seededRecipients).toHaveLength(4);
            expect(seededRecipients.every((r) => r.email === seedEmail1)).toBe(true);

            // 2nd run: strictly idempotent (0 duplicates inserted)
            const run2 = await seedDemoCatalog(handle.db, { demoRecipientEmail: seedEmail1 });
            expect(run2).toEqual({
              sitesInserted: 0,
              sitesExisting: 4,
              originsInserted: 0,
              recipientsInserted: 0,
              recipientsExisting: 4,
            });

            // Delete apex's origin AND promote dgn to live before 3rd run
            const apexSite = seededSites.find((s) => s.slug === 'apex')!;
            const dgnSite = seededSites.find((s) => s.slug === 'dgn')!;
            const dgnOwnerEmail = `owner-dgn-${suffix}@example.test`;
            const liveTs = new Date();

            await handle.db.delete(siteOrigins).where(eq(siteOrigins.siteId, apexSite.id));
            await handle.db
              .update(sites)
              .set({
                mode: 'live',
                notificationEmail: dgnOwnerEmail,
                liveEnabledAt: liveTs,
              })
              .where(eq(sites.id, dgnSite.id));

            // 3rd run with a second email: MUST NOT resurrect apex origin or overwrite live dgn site
            const run3 = await seedDemoCatalog(handle.db, { demoRecipientEmail: seedEmail2 });
            expect(run3).toEqual({
              sitesInserted: 0,
              sitesExisting: 4,
              originsInserted: 0,
              recipientsInserted: 3, // apex, detail-doctor, gwerkz only (NOT live dgn)
              recipientsExisting: 0,
            });

            const apexOriginsAfter = await handle.db
              .select()
              .from(siteOrigins)
              .where(eq(siteOrigins.siteId, apexSite.id));
            expect(apexOriginsAfter).toHaveLength(0);

            const [dgnAfter] = await handle.db.select().from(sites).where(eq(sites.id, dgnSite.id));
            expect(dgnAfter?.mode).toBe('live');
            expect(dgnAfter?.notificationEmail).toBe(dgnOwnerEmail);
            expect(dgnAfter?.liveEnabledAt).not.toBeNull();

            const dgnRecipientsAfter = await handle.db
              .select()
              .from(testRecipients)
              .where(eq(testRecipients.siteId, dgnSite.id));
            expect(dgnRecipientsAfter.some((r) => r.email === seedEmail2)).toBe(false);
          } else {
            // Safe fallback when run against a pre-seeded local dev DB: verify idempotency without altering pre-existing sites
            const run1 = await seedDemoCatalog(handle.db, { demoRecipientEmail: seedEmail1 });
            expect(run1.sitesInserted + run1.sitesExisting).toBe(4);

            const run2 = await seedDemoCatalog(handle.db, { demoRecipientEmail: seedEmail1 });
            expect(run2.sitesInserted).toBe(0);
            expect(run2.originsInserted).toBe(0);
            expect(run2.recipientsInserted).toBe(0);
          }
        } finally {
          // Only remove test recipients added by this test on pre-existing sites
          await handle.db
            .delete(testRecipients)
            .where(inArray(testRecipients.email, [seedEmail1, seedEmail2]));

          // Clean up ONLY the demo slugs that were NOT present prior to this test
          const slugsToClean = demoSlugs.filter((slug) => !preExistingSlugs.has(slug));
          await cleanupSitesBySlugs(handle.db, slugsToClean);
        }
      });
    });
  },
);
