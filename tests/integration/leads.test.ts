import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '../../src/db/client.js';
import { leads, notificationDeliveries } from '../../src/db/schema.js';
import { seedCatalog } from '../../src/db/seed.js';
import { buildKeyring } from '../../src/lib/crypto.js';
import {
  createTestApp,
  TEST_ADMIN_API_KEY,
  TEST_ENCRYPTION_KEY_STAGING,
  TEST_LIVE_WEBHOOK,
  TEST_SANDBOX_WEBHOOK,
  type TestAppHarness,
} from '../helpers/app.js';
import { createTestDatabase, resetTestDatabase } from '../helpers/db.js';

const AUTH_HEADERS = {
  authorization: `Bearer ${TEST_ADMIN_API_KEY}`,
  'content-type': 'application/json',
};

describe('POST /v1/leads & /v1/:niche/leads integration', () => {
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
    harness = await createTestApp(dbHandle.db);
  });

  it('captures valid leads from all 4 live Astro detailing tenants with bare reference IDs', async () => {
    const payloads = [
      {
        prefix: 'APX',
        origin: 'https://demo.v3.cardetailing.hwaqar.me',
        body: {
          siteSlug: 'apex',
          businessName: 'Apex Ceramic Studio',
          submittedAt: '2026-12-20T15:00:00.000Z',
          sourceUrl: 'https://demo.v3.cardetailing.hwaqar.me/',
          customer: { name: 'Maya Lin', contact: '512-555-0101', preferredChannel: 'SMS' },
          vehicle: { model: '2025 Porsche Taycan', ownership: 'New delivery' },
          scope: { services: ['Ceramic Coating'] },
          notes: 'Looking for next week.',
          honeypot: '',
        },
      },
      {
        prefix: 'GW',
        origin: 'https://g-werkz.v3.cardetailing.hwaqar.me',
        body: {
          siteSlug: 'gwerkz',
          businessName: 'G-WERKZ DETAIL',
          submittedAt: '2026-12-20T15:01:00.000Z',
          sourceUrl: 'https://g-werkz.v3.cardetailing.hwaqar.me/',
          customer: { name: 'Devon Brooks', contact: '469-555-0102' },
          vehicle: { model: '2023 BMW M4' },
          scope: { service: 'Paint Correction' },
          notes: '',
          honeypot: '',
        },
      },
      {
        prefix: 'DD',
        origin: 'https://detail-doctor.v3.cardetailing.hwaqar.me',
        body: {
          siteSlug: 'detail-doctor',
          businessName: 'Detail Doctor',
          submittedAt: '2026-12-20T15:02:00.000Z',
          sourceUrl: 'https://detail-doctor.v3.cardetailing.hwaqar.me/',
          customer: { name: 'Priya Shah', contact: '214-555-0103' },
          vehicle: { model: '2024 Rivian R1T', sizeClass: 'Truck' },
          scope: { tier: 'Full Interior', modifiers: [], estimatedRange: '$280 - $340' },
          dropoffWindow: 'Tuesday morning',
          notes: 'Empty modifiers check',
          honeypot: '',
        },
      },
      {
        prefix: 'DGN',
        origin: 'https://dgn-garage.v3.cardetailing.hwaqar.me',
        body: {
          siteSlug: 'dgn',
          businessName: 'DGN Garage',
          submittedAt: '2026-12-20T15:03:00.000Z',
          sourceUrl: 'https://dgn-garage.v3.cardetailing.hwaqar.me/',
          customer: { name: 'Luis Ortega', contact: '972-555-0104', email: '' },
          vehicle: { model: '2022 Corvette Z06', sizeClass: 'Coupe' },
          scope: { disciplines: ['Full PPF'], targetFinish: 'Gloss' },
          notes: '',
          honeypot: '',
        },
      },
    ];

    for (const item of payloads) {
      const res = await harness.app.inject({
        method: 'POST',
        url: '/v1/leads',
        headers: {
          host: 'cardetailing-api.hwaqar.dev',
          origin: item.origin,
          'content-type': 'application/json',
        },
        payload: item.body,
      });

      expect(res.statusCode).toBe(201);
      expect(res.headers['access-control-allow-origin']).toBe(item.origin);
      const json = res.json<{ ok: boolean; referenceId: string }>();
      expect(json.ok).toBe(true);
      expect(json.referenceId).toMatch(new RegExp(`^${item.prefix}-\\d{4}-[A-Z0-9]{4}$`));
      expect(json.referenceId.startsWith('#')).toBe(false);
    }

    await harness.dispatcher.drain(3_000);
    expect(harness.capturedCalls).toHaveLength(4);

    // Verify DGN normalized blank email "" -> null in Postgres
    const [dgnLead] = await dbHandle.db
      .select()
      .from(leads)
      .where(eq(leads.siteSlug, 'dgn'))
      .limit(1);
    expect(dgnLead?.customerEmail).toBeNull();

    // Verify Detail Doctor persisted dropoffWindow and empty modifiers []
    const [ddLead] = await dbHandle.db
      .select()
      .from(leads)
      .where(eq(leads.siteSlug, 'detail-doctor'))
      .limit(1);
    expect(ddLead?.details).toMatchObject({
      dropoffWindow: 'Tuesday morning',
      scope: { modifiers: [] },
    });

    await harness.app.close();
  });

  it('blocks cross-tenant Origin spoofing (gwerkz origin cannot submit for apex)', async () => {
    const res = await harness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      headers: {
        host: 'api.hwaqar.dev',
        origin: 'https://g-werkz.v3.cardetailing.hwaqar.me',
        'content-type': 'application/json',
      },
      payload: {
        siteSlug: 'apex',
        customer: { name: 'Spoofer', contact: '555-0000' },
        vehicle: { model: 'BMW M3' },
        scope: { services: ['Ceramic'] },
      },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual({
      ok: false,
      message: 'Request origin is not authorized for this site.',
    });

    await harness.app.close();
  });

  it('supports explicit /v1/:niche/leads route, niche kill-switch, and rejects unknown niche', async () => {
    const okRes = await harness.app.inject({
      method: 'POST',
      url: '/v1/car-detailing/leads',
      headers: { host: 'api.hwaqar.dev', 'content-type': 'application/json' },
      payload: {
        siteSlug: 'gwerkz',
        customer: { name: 'Noah', contact: '555-0111' },
        vehicle: { model: 'Supra' },
        scope: { service: 'Wash & Seal' },
      },
    });
    expect(okRes.statusCode).toBe(201);

    const unknownNicheRes = await harness.app.inject({
      method: 'POST',
      url: '/v1/roofing/leads',
      headers: { host: 'api.hwaqar.dev', 'content-type': 'application/json' },
      payload: {
        siteSlug: 'gwerkz',
        customer: { name: 'Noah', contact: '555-0111' },
        vehicle: { model: 'Supra' },
        scope: { service: 'Wash & Seal' },
      },
    });
    expect(unknownNicheRes.statusCode).toBe(404);
    expect(unknownNicheRes.json()).toEqual({ ok: false, message: 'Unknown niche endpoint.' });

    // Flip niche kill-switch OFF and verify db:seed does NOT silently re-enable it
    const disableNiche = await harness.app.inject({
      method: 'PATCH',
      url: '/v1/admin/niches/car-detailing',
      headers: AUTH_HEADERS,
      payload: { isActive: false, reason: 'Maintenance window' },
    });
    expect(disableNiche.statusCode).toBe(200);
    await seedCatalog(dbHandle.db);

    const blockedRes = await harness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      payload: {
        siteSlug: 'gwerkz',
        customer: { name: 'Blocked', contact: '555-0222' },
        vehicle: { model: 'M2' },
        scope: { service: 'Wash' },
      },
    });
    expect(blockedRes.statusCode).toBe(403);

    await harness.dispatcher.drain(3_000);
    await harness.app.close();
  });

  it('deduplicates repeated submissions within 5 minutes and only notifies once', async () => {
    const payload = {
      siteSlug: 'gwerkz',
      customer: { name: 'Double Clicker', contact: '555-0123' },
      vehicle: { model: '2024 Mustang Dark Horse' },
      scope: { service: 'Ceramic Coating' },
    };

    const first = await harness.app.inject({ method: 'POST', url: '/v1/leads', payload });
    const second = await harness.app.inject({ method: 'POST', url: '/v1/leads', payload });

    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(second.json<{ referenceId: string }>().referenceId).toBe(
      first.json<{ referenceId: string }>().referenceId,
    );

    await harness.dispatcher.drain(3_000);
    expect(harness.capturedCalls).toHaveLength(1);
    expect(await dbHandle.db.select().from(leads)).toHaveLength(1);

    await harness.app.close();
  });

  it('silently drops honeypot spam with 200 OK, zero DB rows, and zero Discord calls', async () => {
    const res = await harness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      payload: {
        siteSlug: 'apex',
        customer: { name: 'Bot', contact: 'spam@bot.invalid' },
        vehicle: { model: 'Spam Mobile' },
        scope: { services: ['Ceramic'] },
        honeypot: 'http://buy-links.example',
      },
    });

    expect(res.statusCode).toBe(200);
    const json = res.json<{ ok: boolean; referenceId: string }>();
    expect(json.ok).toBe(true);
    expect(json.referenceId).toMatch(/^APX-\d{4}-[A-Z0-9]{4}$/);

    await harness.dispatcher.drain(3_000);
    expect(harness.capturedCalls).toHaveLength(0);
    expect(await dbHandle.db.select().from(leads)).toHaveLength(0);

    await harness.app.close();
  });

  it('HARD PRE-SALE & REPLAY GUARDS: Postgres CHECK rejects demo->live, sandbox lead never replays to live, kill-switch & wrong env key block live sends', async () => {
    // 1. Postgres CHECK constraint blocks raw SQL demo -> live promotion!
    let checkErr: unknown;
    try {
      await dbHandle.db.execute(
        sql`UPDATE tenants SET routing_mode = 'live', live_enabled_at = now(), live_enabled_by = 'rogue' WHERE slug = 'gwerkz'`,
      );
    } catch (err) {
      checkErr = err;
    }
    expect(checkErr).toBeDefined();
    const cause = (checkErr as { cause?: { code?: string; constraint?: string } }).cause;
    expect(cause?.code).toBe('23514');
    expect(cause?.constraint).toBe('tenants_live_only_when_active_chk');

    // 2. Capture a sandbox lead while gwerkz is onboarding with a verified live channel staged
    await harness.app.inject({
      method: 'PATCH',
      url: '/v1/admin/tenants/gwerkz',
      headers: AUTH_HEADERS,
      payload: { lifecycleStage: 'onboarding' },
    });
    const chanRes = await harness.app.inject({
      method: 'POST',
      url: '/v1/admin/tenants/gwerkz/channels',
      headers: AUTH_HEADERS,
      payload: {
        environment: 'live',
        label: 'Erik Live Discord',
        webhookUrl: TEST_LIVE_WEBHOOK,
        autoVerify: true,
      },
    });
    expect(chanRes.statusCode).toBe(201);

    const sandboxLeadRes = await harness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      payload: {
        siteSlug: 'gwerkz',
        customer: { name: 'Sandbox Lead', contact: '555-9999' },
        vehicle: { model: '2024 Civic Type R' },
        scope: { service: 'Full PPF' },
      },
    });
    expect(sandboxLeadRes.statusCode).toBe(201);
    const { referenceId: sandboxRef } = sandboxLeadRes.json<{ referenceId: string }>();
    await harness.dispatcher.drain(3_000);

    // Must ONLY call sandbox webhook, NEVER live webhook
    expect(harness.capturedCalls).toHaveLength(1);
    expect(harness.capturedCalls[0]!.url).toBe(`${TEST_SANDBOX_WEBHOOK}?wait=true`);

    // 3. Promote gwerkz to LIVE, then replay the OLD sandbox lead -> MUST STILL route to SANDBOX!
    const promoteRes = await harness.app.inject({
      method: 'POST',
      url: '/v1/admin/tenants/gwerkz/promote-live',
      headers: AUTH_HEADERS,
      payload: { reason: 'Client signed and verified' },
    });
    expect(promoteRes.statusCode).toBe(200);

    const replayOld = await harness.app.inject({
      method: 'POST',
      url: `/v1/admin/leads/${sandboxRef}/replay-notifications`,
      headers: AUTH_HEADERS,
      payload: {},
    });
    expect(replayOld.statusCode).toBe(200);
    expect(
      replayOld.json<{ deliveries: Array<{ targetEnv: string }> }>().deliveries[0]?.targetEnv,
    ).toBe('sandbox');
    expect(harness.capturedCalls.every((c) => c.url === `${TEST_SANDBOX_WEBHOOK}?wait=true`)).toBe(
      true,
    );

    // 4. Environment kill-switch (ALLOW_LIVE_DELIVERY=false, e.g. Heroku Staging) blocks live sends
    await harness.app.close();
    const stagingKillSwitch = await createTestApp(dbHandle.db, { allowLiveDelivery: false });
    const liveLeadStaging = await stagingKillSwitch.app.inject({
      method: 'POST',
      url: '/v1/leads',
      payload: {
        siteSlug: 'gwerkz',
        customer: { name: 'Staging Clone Test', contact: '555-4444' },
        vehicle: { model: '2025 M3' },
        scope: { service: 'Ceramic' },
      },
    });
    expect(liveLeadStaging.statusCode).toBe(201);
    await stagingKillSwitch.dispatcher.drain(3_000);
    expect(stagingKillSwitch.capturedCalls).toHaveLength(0);

    const deliveriesAfterKillSwitch = await dbHandle.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.status, 'suppressed_env_killswitch'));
    expect(deliveriesAfterKillSwitch).toHaveLength(1);
    await stagingKillSwitch.app.close();

    // 5. Wrong SECRETS_ENCRYPTION_KEY (cloned Neon branch) fails decryption cleanly without hitting Discord
    const wrongKeyHarness = await createTestApp(dbHandle.db, {
      allowLiveDelivery: true,
      secretsKeyring: buildKeyring({
        activeVersion: 1,
        activeKeyRaw: TEST_ENCRYPTION_KEY_STAGING,
      }),
    });
    const liveLeadWrongKey = await wrongKeyHarness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      payload: {
        siteSlug: 'gwerkz',
        customer: { name: 'Wrong Key Clone Test', contact: '555-5555' },
        vehicle: { model: '2025 RS3' },
        scope: { service: 'PPF' },
      },
    });
    expect(liveLeadWrongKey.statusCode).toBe(201);
    await wrongKeyHarness.dispatcher.drain(3_000);
    expect(wrongKeyHarness.capturedCalls).toHaveLength(0);

    const failedDecryptRows = await dbHandle.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.status, 'failed'));
    expect(failedDecryptRows).toHaveLength(1);
    expect(failedDecryptRows[0]!.errorMessage).toContain('Unable to decrypt');
    await wrongKeyHarness.app.close();
  });

  it('records sink suppressed_sandbox row when no sandbox webhook is configured and handles Discord 500 retries gracefully', async () => {
    await harness.app.close();
    harness = await createTestApp(dbHandle.db, { discordSandboxWebhookUrl: null });

    const sinkRes = await harness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      payload: {
        siteSlug: 'gwerkz',
        customer: { name: 'Sink Tester', contact: '555-8888' },
        vehicle: { model: '2024 GR86' },
        scope: { service: 'Wash' },
      },
    });
    expect(sinkRes.statusCode).toBe(201);
    await harness.dispatcher.drain(3_000);
    expect(harness.capturedCalls).toHaveLength(0);

    const sinkRows = await dbHandle.db.select().from(notificationDeliveries);
    expect(sinkRows).toHaveLength(1);
    expect(sinkRows[0]!.channel).toBe('sink');
    expect(sinkRows[0]!.status).toBe('suppressed_sandbox');
    await harness.app.close();

    // Now test Discord 500 retry resilience
    harness = await createTestApp(dbHandle.db);
    let attempts = 0;
    harness.setFetchBehavior(async () => {
      attempts += 1;
      return new Response('Upstream Discord error', { status: 500 });
    });

    const retryRes = await harness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      payload: {
        siteSlug: 'gwerkz',
        customer: { name: 'Resilience Test', contact: '555-7777' },
        vehicle: { model: '2023 Tacoma' },
        scope: { service: 'Interior Detail' },
      },
    });
    expect(retryRes.statusCode).toBe(201);
    await harness.dispatcher.drain(3_000);
    expect(attempts).toBe(2);

    const failedRows = await dbHandle.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.status, 'failed'));
    expect(failedRows).toHaveLength(1);
    expect(failedRows[0]!.httpStatus).toBe(500);
    expect(failedRows[0]!.attemptCount).toBe(2);

    await harness.app.close();
  });
});
