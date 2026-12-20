import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '../../src/db/client.js';
import { seedCatalog } from '../../src/db/seed.js';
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

describe('Admin REST API (/v1/admin/*) full tenant, domain, channel & audit lifecycle', () => {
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

  it('lists niches and all 4 seeded demo tenants with verified bootstrap domains', async () => {
    const nichesRes = await harness.app.inject({
      method: 'GET',
      url: '/v1/admin/niches',
      headers: AUTH_HEADERS,
    });
    expect(nichesRes.statusCode).toBe(200);
    const nichesJson = nichesRes.json<{
      ok: boolean;
      niches: Array<{ slug: string; isActive: boolean }>;
    }>();
    expect(nichesJson.niches).toMatchObject([{ slug: 'car-detailing', isActive: true }]);

    const tenantsRes = await harness.app.inject({
      method: 'GET',
      url: '/v1/admin/tenants',
      headers: AUTH_HEADERS,
    });
    expect(tenantsRes.statusCode).toBe(200);
    const tenantsJson = tenantsRes.json<{
      ok: boolean;
      tenants: Array<{ slug: string; lifecycleStage: string; routingMode: string }>;
    }>();
    expect(tenantsJson.tenants.map((t) => t.slug)).toEqual([
      'apex',
      'detail-doctor',
      'dgn',
      'gwerkz',
    ]);
    expect(
      tenantsJson.tenants.every((t) => t.lifecycleStage === 'demo' && t.routingMode === 'sandbox'),
    ).toBe(true);

    const gwerkzDetail = await harness.app.inject({
      method: 'GET',
      url: '/v1/admin/tenants/gwerkz',
      headers: AUTH_HEADERS,
    });
    expect(gwerkzDetail.statusCode).toBe(200);
    expect(
      gwerkzDetail.json<{ tenant: { domains: Array<{ hostname: string; status: string }> } }>()
        .tenant.domains,
    ).toMatchObject([{ hostname: 'g-werkz.v3.cardetailing.hwaqar.me', status: 'verified' }]);

    await harness.app.close();
  });

  it('executes full onboarding lifecycle: create -> custom domain verify -> Clerk org -> encrypted channel -> explicit promote-live -> live lead + audit -> idempotent seed -> archive', async () => {
    // 1. Create dynamic detailing tenant in demo/sandbox
    const createRes = await harness.app.inject({
      method: 'POST',
      url: '/v1/admin/tenants',
      headers: AUTH_HEADERS,
      payload: {
        slug: 'mint-garage',
        nicheSlug: 'car-detailing',
        displayName: 'Mint Garage Auto Spa',
        referencePrefix: 'MNT',
        hostnames: ['mint-garage.v3.cardetailing.hwaqar.me'],
        businessProfile: { city: 'Plano', state: 'TX' },
      },
    });
    expect(createRes.statusCode).toBe(201);

    // 2. Add custom domain -> starts 'pending' with TXT verification token, not yet in CORS
    const customDomainRes = await harness.app.inject({
      method: 'POST',
      url: '/v1/admin/tenants/mint-garage/domains',
      headers: AUTH_HEADERS,
      payload: { hostname: 'mintgarage.com', isPrimary: true },
    });
    expect(customDomainRes.statusCode).toBe(201);
    const { domain: customDomain, dnsVerification } = customDomainRes.json<{
      domain: { id: string; status: string };
      dnsVerification: { recordName: string; recordValue: string };
    }>();
    expect(customDomain.status).toBe('pending');
    expect(dnsVerification.recordName).toBe('_hwaqar-verify.mintgarage.com');

    const preflightBeforeVerify = await harness.app.inject({
      method: 'OPTIONS',
      url: '/v1/leads',
      headers: { origin: 'https://mintgarage.com', 'access-control-request-method': 'POST' },
    });
    expect(preflightBeforeVerify.headers['access-control-allow-origin']).toBeUndefined();

    // Verify custom domain -> immediately enters CORS allowlist
    const verifyDomainRes = await harness.app.inject({
      method: 'PATCH',
      url: `/v1/admin/tenants/mint-garage/domains/${customDomain.id}`,
      headers: AUTH_HEADERS,
      payload: { status: 'verified', reason: 'TXT record confirmed' },
    });
    expect(verifyDomainRes.statusCode).toBe(200);

    const preflightAfterVerify = await harness.app.inject({
      method: 'OPTIONS',
      url: '/v1/leads',
      headers: { origin: 'https://mintgarage.com', 'access-control-request-method': 'POST' },
    });
    expect(preflightAfterVerify.headers['access-control-allow-origin']).toBe(
      'https://mintgarage.com',
    );

    // 3. Reject linking Clerk org while still in 'demo' stage
    const badOrgLink = await harness.app.inject({
      method: 'PATCH',
      url: '/v1/admin/tenants/mint-garage',
      headers: AUTH_HEADERS,
      payload: { clerkOrgId: 'org_MintGarage01' },
    });
    expect(badOrgLink.statusCode).toBe(400);

    // Move to onboarding + link Clerk org
    const onboardRes = await harness.app.inject({
      method: 'PATCH',
      url: '/v1/admin/tenants/mint-garage',
      headers: AUTH_HEADERS,
      payload: { lifecycleStage: 'onboarding', clerkOrgId: 'org_MintGarage01' },
    });
    expect(onboardRes.statusCode).toBe(200);

    // 4. Reject SSRF webhook & generic PATCH routingMode='live'
    const ssrfChannel = await harness.app.inject({
      method: 'POST',
      url: '/v1/admin/tenants/mint-garage/channels',
      headers: AUTH_HEADERS,
      payload: {
        environment: 'live',
        label: 'Bad Hook',
        webhookUrl: 'https://evil.example/hook',
      },
    });
    expect(ssrfChannel.statusCode).toBe(400);

    const genericPatchLive = await harness.app.inject({
      method: 'PATCH',
      url: '/v1/admin/tenants/mint-garage',
      headers: AUTH_HEADERS,
      payload: { routingMode: 'live' },
    });
    expect(genericPatchLive.statusCode).toBe(400);

    // 5. Register encrypted live Discord channel (response NEVER exposes raw token or ciphertext!)
    const channelCreate = await harness.app.inject({
      method: 'POST',
      url: '/v1/admin/tenants/mint-garage/channels',
      headers: AUTH_HEADERS,
      payload: {
        environment: 'live',
        label: 'Mint Garage Live Alerts',
        webhookUrl: TEST_LIVE_WEBHOOK,
      },
    });
    expect(channelCreate.statusCode).toBe(201);
    expect(channelCreate.body).not.toContain('live-mock-token');
    expect(channelCreate.body).not.toContain('secretCiphertext');
    const createdChannel = channelCreate.json<{
      channel: { id: string; destinationHint: string };
    }>().channel;
    expect(createdChannel.destinationHint).toBe('discord:webhook/222222222222222222/...4444');

    // Cannot promote before verifying the live channel
    const promoteUnverified = await harness.app.inject({
      method: 'POST',
      url: '/v1/admin/tenants/mint-garage/promote-live',
      headers: AUTH_HEADERS,
      payload: { reason: 'Trying too early' },
    });
    expect(promoteUnverified.statusCode).toBe(400);

    // Verify channel & promote to live with reason
    await harness.app.inject({
      method: 'PATCH',
      url: `/v1/admin/tenants/mint-garage/channels/${createdChannel.id}`,
      headers: AUTH_HEADERS,
      payload: { verified: true },
    });
    const promoteRes = await harness.app.inject({
      method: 'POST',
      url: '/v1/admin/tenants/mint-garage/promote-live',
      headers: AUTH_HEADERS,
      payload: { reason: 'Client signed contract and verified live Discord webhook' },
    });
    expect(promoteRes.statusCode).toBe(200);
    expect(promoteRes.json()).toMatchObject({
      ok: true,
      tenant: {
        lifecycleStage: 'active',
        routingMode: 'live',
        liveEnabledBy: 'admin_api_key',
      },
    });

    // 6. Submit live lead from verified custom origin -> fires live webhook + internal audit mirror
    const leadRes = await harness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      headers: {
        origin: 'https://mintgarage.com',
        'content-type': 'application/json',
      },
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

    // 7. Inspect leads & audit_logs
    const listRes = await harness.app.inject({
      method: 'GET',
      url: '/v1/admin/leads?siteSlug=mint-garage&q=Live',
      headers: AUTH_HEADERS,
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json<{ leads: Array<Record<string, unknown>> }>().leads[0]).not.toHaveProperty(
      'rawPayload',
    );

    const detailRes = await harness.app.inject({
      method: 'GET',
      url: `/v1/admin/leads/${referenceId}`,
      headers: AUTH_HEADERS,
    });
    expect(detailRes.statusCode).toBe(200);
    expect(
      detailRes.json<{ notificationDeliveries: unknown[] }>().notificationDeliveries,
    ).toHaveLength(2);

    const auditRes = await harness.app.inject({
      method: 'GET',
      url: '/v1/admin/audit-logs?siteSlug=mint-garage',
      headers: AUTH_HEADERS,
    });
    expect(auditRes.statusCode).toBe(200);
    const actions = auditRes
      .json<{ auditLogs: Array<{ action: string }> }>()
      .auditLogs.map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'tenant.created',
        'domain.created',
        'domain.verified',
        'channel.created',
        'channel.verified',
        'tenant.promoted_live',
      ]),
    );

    // 8. Re-running idempotent seed NEVER overwrites promoted tenant or resurrects revoked domains
    const seedRes = await seedCatalog(dbHandle.db);
    expect(seedRes.insertedTenants).toEqual([]);

    // 9. Soft-archive tenant -> revokes live channel and blocks future leads with 403
    const delRes = await harness.app.inject({
      method: 'DELETE',
      url: '/v1/admin/tenants/mint-garage',
      headers: AUTH_HEADERS,
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toMatchObject({
      ok: true,
      tenant: { lifecycleStage: 'archived', routingMode: 'disabled' },
    });

    const blockedRes = await harness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      payload: {
        siteSlug: 'mint-garage',
        customer: { name: 'After Archive', contact: '555-3030' },
        vehicle: { model: 'Tesla' },
      },
    });
    expect(blockedRes.statusCode).toBe(403);

    await harness.app.close();
  });
});
