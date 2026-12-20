import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseHandle } from '../../src/db/client.js';
import { leads, notificationDeliveries, tenants } from '../../src/db/schema.js';
import {
  createTestApp,
  TEST_LIVE_WEBHOOK,
  TEST_SANDBOX_WEBHOOK,
  type TestAppHarness,
} from '../helpers/app.js';
import { createTestDatabase, resetTestDatabase } from '../helpers/db.js';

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

  it('supports explicit /v1/:niche/leads route and rejects mismatched niche domains', async () => {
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

    const storedLeads = await dbHandle.db.select().from(leads);
    expect(storedLeads).toHaveLength(1);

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

  it('HARD PRE-SALE GUARD: sandbox tenant NEVER calls liveWebhookUrl even if configured in DB', async () => {
    // Pre-populate a live webhook URL while routingMode remains 'sandbox'
    await dbHandle.db
      .update(tenants)
      .set({
        routingMode: 'sandbox',
        notificationConfig: {
          discord: {
            liveWebhookUrl: TEST_LIVE_WEBHOOK,
          },
        },
      })
      .where(eq(tenants.slug, 'gwerkz'));

    const res = await harness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      payload: {
        siteSlug: 'gwerkz',
        customer: { name: 'Preview Tester', contact: '555-9999' },
        vehicle: { model: '2024 Civic Type R' },
        scope: { service: 'Full PPF' },
      },
    });

    expect(res.statusCode).toBe(201);
    await harness.dispatcher.drain(3_000);

    expect(harness.capturedCalls).toHaveLength(1);
    expect(harness.capturedCalls[0]!.url).toBe(`${TEST_SANDBOX_WEBHOOK}?wait=true`);
    expect(harness.capturedCalls[0]!.url).not.toContain(TEST_LIVE_WEBHOOK);

    const embeds = harness.capturedCalls[0]!.body.embeds as Array<{ title: string }>;
    expect(embeds[0]!.title).toContain('[SANDBOX]');

    const deliveries = await dbHandle.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.targetEnv).toBe('sandbox');
    expect(deliveries[0]!.status).toBe('sent');
    expect(deliveries[0]!.destinationLabel).not.toContain('sandbox-mock-token');

    await harness.app.close();
  });

  it('records sink suppressed_sandbox row when sandbox tenant has no sandbox webhook configured', async () => {
    await harness.app.close();
    harness = await createTestApp(dbHandle.db, { discordSandboxWebhookUrl: null });

    const res = await harness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      payload: {
        siteSlug: 'gwerkz',
        customer: { name: 'Sink Tester', contact: '555-8888' },
        vehicle: { model: '2024 GR86' },
        scope: { service: 'Wash' },
      },
    });

    expect(res.statusCode).toBe(201);
    await harness.dispatcher.drain(3_000);
    expect(harness.capturedCalls).toHaveLength(0);

    const deliveries = await dbHandle.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.channel).toBe('sink');
    expect(deliveries[0]!.status).toBe('suppressed_sandbox');

    await harness.app.close();
  });

  it('still returns 201 immediately when Discord fails with 500 and records retry failure in audit log', async () => {
    let attempts = 0;
    harness.setFetchBehavior(async () => {
      attempts += 1;
      return new Response('Upstream Discord error', { status: 500 });
    });

    const res = await harness.app.inject({
      method: 'POST',
      url: '/v1/leads',
      payload: {
        siteSlug: 'gwerkz',
        customer: { name: 'Resilience Test', contact: '555-7777' },
        vehicle: { model: '2023 Tacoma' },
        scope: { service: 'Interior Detail' },
      },
    });

    expect(res.statusCode).toBe(201);
    await harness.dispatcher.drain(3_000);
    expect(attempts).toBe(2);

    const deliveries = await dbHandle.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.status).toBe('failed');
    expect(deliveries[0]!.httpStatus).toBe(500);
    expect(deliveries[0]!.attemptCount).toBe(2);

    await harness.app.close();
  });
});
