import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '../../src/db/client.js';
import { createTestApp, TEST_ADMIN_ORIGIN, type TestAppHarness } from '../helpers/app.js';
import { createTestDatabase, resetTestDatabase } from '../helpers/db.js';

describe('Health, route-split CORS, rate limiting & { ok: false, message } error contract', () => {
  let dbHandle: DatabaseHandle;
  let harness: TestAppHarness;

  beforeAll(async () => {
    dbHandle = await createTestDatabase();
  });

  afterAll(async () => {
    await dbHandle.close();
  });

  beforeEach(async () => {
    await resetTestDatabase(dbHandle.db);
    harness = await createTestApp(dbHandle.db, {
      rateLimitLeadsMax: 2,
      rateLimitWindowMs: 60_000,
    });
  });

  it('serves /health (all services), /healthz, and /readyz cleanly', async () => {
    const health = await harness.app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toMatchObject({
      ok: true,
      status: 'ok',
      service: 'hwaqar-backend',
      environment: 'test',
      services: {
        api: {
          status: 'ok',
          runtime: 'fastify',
        },
        database: {
          status: 'ok',
          latencyMs: expect.any(Number),
        },
        tenants: {
          status: 'ok',
          registryNiches: 1,
          schemaReady: true,
        },
        cors: {
          status: 'ok',
          allowlistReady: true,
        },
        encryption: {
          status: 'ok',
          algorithm: 'aes-256-gcm',
          keyVersion: 1,
        },
        notifications: {
          status: 'ok',
          liveDeliveryEnabled: true,
          sandboxWebhookConfigured: true,
          auditWebhookConfigured: false,
        },
      },
    });

    const healthz = await harness.app.inject({ method: 'GET', url: '/healthz' });
    expect(healthz.statusCode).toBe(200);
    expect(healthz.json()).toMatchObject({
      ok: true,
      status: 'ok',
      service: 'hwaqar-backend',
      environment: 'test',
    });

    const ready = await harness.app.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json()).toEqual({ ok: true, db: 'ok' });

    await harness.app.close();
  });

  it('returns 503 with { ok: false, message } on /health when database is unreachable', async () => {
    const failingDb = {
      execute: async () => {
        throw new Error('simulated connection refused');
      },
    } as unknown as DatabaseHandle['db'];
    const degradedHarness = await createTestApp(failingDb, { appEnv: 'staging' });

    const res = await degradedHarness.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      ok: false,
      status: 'degraded',
      message: 'One or more critical services are unavailable.',
      environment: 'staging',
      services: {
        api: { status: 'ok' },
        database: { status: 'down' },
        tenants: { status: 'down', schemaReady: false },
        cors: { status: 'down', allowlistReady: false },
        encryption: { status: 'ok', keyVersion: 1 },
        notifications: { status: 'ok' },
      },
    });

    await degradedHarness.app.close();
  });

  it('enforces route-split CORS: tenant origins allowed on /v1/leads but NEVER on /v1/admin/*', async () => {
    const tenantOrigin = 'https://demo.v3.cardetailing.hwaqar.me';

    const leadPreflight = await harness.app.inject({
      method: 'OPTIONS',
      url: '/v1/leads',
      headers: { origin: tenantOrigin, 'access-control-request-method': 'POST' },
    });
    expect(leadPreflight.headers['access-control-allow-origin']).toBe(tenantOrigin);
    expect(leadPreflight.headers['access-control-allow-credentials']).toBeUndefined();

    // Tenant origin MUST NOT receive CORS access on /v1/admin/*
    const tenantToAdmin = await harness.app.inject({
      method: 'OPTIONS',
      url: '/v1/admin/tenants',
      headers: { origin: tenantOrigin, 'access-control-request-method': 'GET' },
    });
    expect(tenantToAdmin.headers['access-control-allow-origin']).toBeUndefined();

    // First-party ADMIN_ALLOWED_ORIGINS receives CORS access on /v1/admin/*
    const adminOriginPreflight = await harness.app.inject({
      method: 'OPTIONS',
      url: '/v1/admin/tenants',
      headers: { origin: TEST_ADMIN_ORIGIN, 'access-control-request-method': 'GET' },
    });
    expect(adminOriginPreflight.headers['access-control-allow-origin']).toBe(TEST_ADMIN_ORIGIN);
    expect(adminOriginPreflight.headers['access-control-allow-credentials']).toBe('true');

    await harness.app.close();
  });

  it('guarantees { ok: false, message } across 400, 404, 413, and 429 error paths with CORS preserved', async () => {
    const apexOrigin = 'https://demo.v3.cardetailing.hwaqar.me';

    // 400 malformed JSON + CORS header preserved so Apex browser UI can read json.message
    const badJson = await harness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      headers: {
        origin: apexOrigin,
        'content-type': 'application/json',
        'x-forwarded-for': '198.51.100.10',
      },
      payload: '{"broken": ',
    });
    expect(badJson.statusCode).toBe(400);
    expect(badJson.headers['access-control-allow-origin']).toBe(apexOrigin);
    expect(badJson.json()).toEqual({ ok: false, message: 'Invalid JSON request body.' });

    // 404 unknown route
    const notFound = await harness.app.inject({ method: 'GET', url: '/v1/nonexistent' });
    expect(notFound.statusCode).toBe(404);
    expect(notFound.json()).toEqual({ ok: false, message: 'Route not found.' });

    // 413 oversized payload (> 32 KB)
    const huge = await harness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      headers: {
        origin: apexOrigin,
        'content-type': 'application/json',
        'x-forwarded-for': '198.51.100.11',
      },
      payload: JSON.stringify({ siteSlug: 'apex', notes: 'a'.repeat(40_000) }),
    });
    expect(huge.statusCode).toBe(413);
    expect(huge.json()).toEqual({ ok: false, message: 'Request payload is too large.' });

    // 429 rate limit exceeded (max=2 per IP)
    const rateIp = '198.51.100.99';
    for (let i = 0; i < 2; i += 1) {
      await harness.app.inject({
        method: 'POST',
        url: '/v1/leads',
        headers: {
          origin: apexOrigin,
          'content-type': 'application/json',
          'x-forwarded-for': rateIp,
        },
        payload: { siteSlug: 'unknown-slug' },
      });
    }
    const limited = await harness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      headers: {
        origin: apexOrigin,
        'content-type': 'application/json',
        'x-forwarded-for': rateIp,
      },
      payload: { siteSlug: 'unknown-slug' },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['access-control-allow-origin']).toBe(apexOrigin);
    expect(limited.json()).toMatchObject({ ok: false, message: expect.any(String) });

    // Disallowed origin does NOT receive Access-Control-Allow-Origin
    const evilCors = await harness.app.inject({
      method: 'OPTIONS',
      url: '/v1/leads',
      headers: {
        origin: 'https://evil-phishing-site.example',
        'access-control-request-method': 'POST',
      },
    });
    expect(evilCors.headers['access-control-allow-origin']).toBeUndefined();

    await harness.app.close();
  });
});
