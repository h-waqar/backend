import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '../../src/db/client.js';
import { seedTenants } from '../../src/db/seed.js';
import {
  createTestApp,
  TEST_ADMIN_API_KEY,
  TEST_AUDIT_WEBHOOK,
  TEST_LIVE_WEBHOOK,
  type TestAppHarness,
} from '../helpers/app.js';
import { createTestDatabase, resetTestDatabase } from '../helpers/db.js';

const AUTH_HEADERS = {
  authorization: `Bearer ${TEST_ADMIN_API_KEY}`,
  'content-type': 'application/json',
};

describe('Admin REST API (/v1/admin/*) integration', () => {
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
      discordInternalAuditWebhookUrl: TEST_AUDIT_WEBHOOK,
    });
  });

  it('rejects missing or invalid ADMIN_API_KEY with 401 { ok: false, message }', async () => {
    const noAuth = await harness.app.inject({ method: 'GET', url: '/v1/admin/tenants' });
    expect(noAuth.statusCode).toBe(401);
    expect(noAuth.json()).toMatchObject({ ok: false, message: expect.any(String) });

    const wrongAuth = await harness.app.inject({
      method: 'GET',
      url: '/v1/admin/tenants',
      headers: { authorization: 'Bearer wrong-key' },
    });
    expect(wrongAuth.statusCode).toBe(401);
    expect(wrongAuth.json()).toMatchObject({ ok: false, message: expect.any(String) });

    await harness.app.close();
  });

  it('lists niches and seeded tenants with masked webhook destinations', async () => {
    const nichesRes = await harness.app.inject({
      method: 'GET',
      url: '/v1/admin/niches',
      headers: AUTH_HEADERS,
    });
    expect(nichesRes.statusCode).toBe(200);
    const nichesJson = nichesRes.json<{ ok: boolean; niches: Array<{ slug: string }> }>();
    expect(nichesJson.niches.map((n) => n.slug)).toContain('car-detailing');

    const tenantsRes = await harness.app.inject({
      method: 'GET',
      url: '/v1/admin/tenants',
      headers: AUTH_HEADERS,
    });
    expect(tenantsRes.statusCode).toBe(200);
    const tenantsJson = tenantsRes.json<{
      ok: boolean;
      tenants: Array<{ slug: string; routingMode: string }>;
    }>();
    expect(tenantsJson.tenants.map((t) => t.slug)).toEqual([
      'apex',
      'detail-doctor',
      'dgn',
      'gwerkz',
    ]);
    expect(tenantsJson.tenants.every((t) => t.routingMode === 'sandbox')).toBe(true);

    await harness.app.close();
  });

  it('supports full tenant lifecycle: create -> CORS refresh -> promote live -> audit mirror -> idempotent seed -> soft-disable', async () => {
    // 1. Create dynamic detailing tenant in sandbox mode
    const createRes = await harness.app.inject({
      method: 'POST',
      url: '/v1/admin/tenants',
      headers: AUTH_HEADERS,
      payload: {
        slug: 'mint-garage',
        niche: 'car-detailing',
        displayName: 'Mint Garage Auto Spa',
        referencePrefix: 'MNT',
        allowedOrigins: ['https://mint-garage.hwaqar.me'],
      },
    });
    expect(createRes.statusCode).toBe(201);

    // 2. Verify CORS cache invalidated immediately and allows new origin
    const preflight = await harness.app.inject({
      method: 'OPTIONS',
      url: '/v1/leads',
      headers: {
        origin: 'https://mint-garage.hwaqar.me',
        'access-control-request-method': 'POST',
      },
    });
    expect(preflight.headers['access-control-allow-origin']).toBe('https://mint-garage.hwaqar.me');

    // 3. Reject switching to live without liveWebhookUrl
    const badPromote = await harness.app.inject({
      method: 'PATCH',
      url: '/v1/admin/tenants/mint-garage',
      headers: AUTH_HEADERS,
      payload: { routingMode: 'live' },
    });
    expect(badPromote.statusCode).toBe(400);

    // 4. Reject SSRF webhook URL
    const ssrfPromote = await harness.app.inject({
      method: 'PATCH',
      url: '/v1/admin/tenants/mint-garage',
      headers: AUTH_HEADERS,
      payload: {
        routingMode: 'live',
        notificationConfig: { discord: { liveWebhookUrl: 'https://evil.example/hook' } },
      },
    });
    expect(ssrfPromote.statusCode).toBe(400);

    // 5. Promote to live with valid Discord webhook URL (masked in response!)
    const promoteRes = await harness.app.inject({
      method: 'PATCH',
      url: '/v1/admin/tenants/mint-garage',
      headers: AUTH_HEADERS,
      payload: {
        routingMode: 'live',
        notificationConfig: { discord: { liveWebhookUrl: TEST_LIVE_WEBHOOK } },
      },
    });
    expect(promoteRes.statusCode).toBe(200);
    expect(promoteRes.body).not.toContain('live-mock-token');
    expect(promoteRes.json()).toMatchObject({
      ok: true,
      tenant: {
        routingMode: 'live',
        notifications: {
          discord: {
            liveConfigured: true,
            liveDestination: 'discord:webhook/222222222222222222/...4444',
          },
        },
      },
    });

    // 6. Verify re-running idempotent seed NEVER reverts a promoted tenant
    await harness.app.inject({
      method: 'PATCH',
      url: '/v1/admin/tenants/gwerkz',
      headers: AUTH_HEADERS,
      payload: {
        routingMode: 'live',
        notificationConfig: { discord: { liveWebhookUrl: TEST_LIVE_WEBHOOK } },
      },
    });
    const seedRes = await seedTenants(dbHandle.db);
    expect(seedRes.insertedSlugs).toEqual([]);
    const gwerkzAfterSeed = await harness.app.inject({
      method: 'GET',
      url: '/v1/admin/tenants/gwerkz',
      headers: AUTH_HEADERS,
    });
    expect(gwerkzAfterSeed.json<{ tenant: { routingMode: string } }>().tenant.routingMode).toBe(
      'live',
    );

    // 7. Submit live lead -> calls BOTH live webhook AND internal audit mirror
    const leadRes = await harness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      payload: {
        siteSlug: 'mint-garage',
        customer: { name: 'Live Buyer', contact: '555-2026', email: '' },
        vehicle: { model: '2025 Lucid Air' },
        scope: { package: 'Ceramic' },
      },
    });
    expect(leadRes.statusCode).toBe(201);
    const { referenceId } = leadRes.json<{ referenceId: string }>();
    await harness.dispatcher.drain(3_000);

    expect(harness.capturedCalls.map((c) => c.url)).toEqual([
      `${TEST_LIVE_WEBHOOK}?wait=true`,
      `${TEST_AUDIT_WEBHOOK}?wait=true`,
    ]);

    // 8. Inspect lead via list (omits rawPayload) & detail (includes rawPayload + deliveries)
    const listRes = await harness.app.inject({
      method: 'GET',
      url: '/v1/admin/leads?siteSlug=mint-garage&q=Live',
      headers: AUTH_HEADERS,
    });
    expect(listRes.statusCode).toBe(200);
    const listJson = listRes.json<{ leads: Array<Record<string, unknown>> }>();
    expect(listJson.leads).toHaveLength(1);
    expect(listJson.leads[0]).not.toHaveProperty('rawPayload');

    const detailRes = await harness.app.inject({
      method: 'GET',
      url: `/v1/admin/leads/${referenceId}`,
      headers: AUTH_HEADERS,
    });
    expect(detailRes.statusCode).toBe(200);
    const detailJson = detailRes.json<{
      lead: Record<string, unknown>;
      notificationDeliveries: unknown[];
    }>();
    expect(detailJson.lead).toHaveProperty('rawPayload');
    expect(detailJson.notificationDeliveries).toHaveLength(2);

    // 9. Replay notification with forceSandbox=true
    const replayRes = await harness.app.inject({
      method: 'POST',
      url: `/v1/admin/leads/${referenceId}/replay-notifications`,
      headers: AUTH_HEADERS,
      payload: { forceSandbox: true },
    });
    expect(replayRes.statusCode).toBe(200);
    expect(
      replayRes.json<{ deliveries: Array<{ targetEnv: string }> }>().deliveries[0]?.targetEnv,
    ).toBe('sandbox');

    // 10. Soft-disable tenant -> blocks new leads with 403 while keeping historical leads intact
    const delRes = await harness.app.inject({
      method: 'DELETE',
      url: '/v1/admin/tenants/mint-garage',
      headers: AUTH_HEADERS,
    });
    expect(delRes.statusCode).toBe(200);

    const blockedRes = await harness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      payload: {
        siteSlug: 'mint-garage',
        customer: { name: 'After Disable', contact: '555-3030' },
        vehicle: { model: 'Tesla' },
      },
    });
    expect(blockedRes.statusCode).toBe(403);
    expect(blockedRes.json()).toMatchObject({ ok: false, message: expect.any(String) });

    await harness.app.close();
  });
});
