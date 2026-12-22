import { describe, expect, it } from 'vitest';
import {
  computeIdempotencyKey,
  generateReferenceId,
  hashClientIp,
} from '../../../src/lib/reference-id.js';
import { genericDetailingProfile } from '../../../src/niches/car-detailing/schema.js';
import { apexTenant } from '../../../src/niches/car-detailing/tenants/apex.js';
import { detailDoctorTenant } from '../../../src/niches/car-detailing/tenants/detail-doctor.js';
import { dgnTenant } from '../../../src/niches/car-detailing/tenants/dgn.js';
import { gwerkzTenant } from '../../../src/niches/car-detailing/tenants/gwerkz.js';

describe('car-detailing payload validation profiles', () => {
  it('validates apex payload with preferredChannel, ownership, and services array', () => {
    const result = apexTenant.profile.parse({
      siteSlug: 'apex',
      businessName: 'Apex Ceramic Studio',
      submittedAt: '2026-12-20T15:00:00.000Z',
      sourceUrl: 'https://demo.v3.cardetailing.hwaqar.me/#quote',
      customer: {
        name: 'Jordan Miles',
        contact: '(512) 555-0192',
        preferredChannel: 'SMS',
      },
      vehicle: {
        model: '2024 Porsche 911 Carrera',
        ownership: 'Just purchased',
      },
      scope: {
        services: ['Full Front PPF', '5-Year Ceramic Coating'],
      },
      notes: 'Garage kept, minor swirl marks on hood.',
      honeypot: '',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.customer.name).toBe('Jordan Miles');
    expect(result.data.customer.extra).toEqual({ preferredChannel: 'SMS' });
    expect(result.data.details).toEqual({
      customerExtra: { preferredChannel: 'SMS' },
      vehicle: { model: '2024 Porsche 911 Carrera', ownership: 'Just purchased' },
      scope: { services: ['Full Front PPF', '5-Year Ceramic Coating'] },
    });
  });

  it('rejects apex payload with empty services array', () => {
    const result = apexTenant.profile.parse({
      siteSlug: 'apex',
      submittedAt: '2026-12-20T15:00:00.000Z',
      customer: { name: 'Jordan', contact: '512-555-0100' },
      vehicle: { model: 'BMW M3' },
      scope: { services: [] },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain('at least one service');
  });

  it('validates gwerkz payload with singular scope.service', () => {
    const result = gwerkzTenant.profile.parse({
      siteSlug: 'gwerkz',
      businessName: 'G-WERKZ DETAIL',
      submittedAt: '2026-12-20T15:00:00.000Z',
      sourceUrl: 'https://g-werkz.v3.cardetailing.hwaqar.me/',
      customer: { name: 'Erik Client', contact: 'erik@example.com' },
      vehicle: { model: '2023 Ford F-150 Raptor' },
      scope: { service: '2-Step Paint Correction' },
      notes: '',
      honeypot: '',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.notes).toBeNull();
    expect(result.data.details).toEqual({
      vehicle: { model: '2023 Ford F-150 Raptor' },
      scope: { service: '2-Step Paint Correction' },
    });
  });

  it('validates detail-doctor payload with top-level dropoffWindow and empty modifiers []', () => {
    const result = detailDoctorTenant.profile.parse({
      siteSlug: 'detail-doctor',
      businessName: 'Detail Doctor',
      submittedAt: '2026-12-20T15:00:00.000Z',
      sourceUrl: 'https://detail-doctor.v3.cardetailing.hwaqar.me/',
      customer: { name: 'Priya Patel', contact: '469-555-0144' },
      vehicle: { model: '2022 Tesla Model Y', sizeClass: 'Midsize SUV' },
      scope: {
        tier: 'Signature Interior + Exterior',
        modifiers: [],
        estimatedRange: '$320 - $380',
      },
      dropoffWindow: 'Weekday Morning (8am - 10am)',
      notes: 'Pet hair in rear cargo area.',
      honeypot: '',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.details).toEqual({
      vehicle: { model: '2022 Tesla Model Y', sizeClass: 'Midsize SUV' },
      scope: {
        tier: 'Signature Interior + Exterior',
        modifiers: [],
        estimatedRange: '$320 - $380',
      },
      dropoffWindow: 'Weekday Morning (8am - 10am)',
    });
  });

  it('validates dgn payload and normalizes blank customer.email "" to null', () => {
    const blankEmailResult = dgnTenant.profile.parse({
      siteSlug: 'dgn',
      businessName: 'DGN Garage',
      submittedAt: '2026-12-20T15:00:00.000Z',
      sourceUrl: 'https://dgn-garage.v3.cardetailing.hwaqar.me/',
      customer: {
        name: 'Carlos Vega',
        contact: '(214) 555-0188',
        email: '',
      },
      vehicle: { model: '2021 Audi RS6 Avant', sizeClass: 'Wagon / SUV' },
      scope: {
        disciplines: ['Stealth PPF', 'Window Tint'],
        targetFinish: 'Satin Matte',
      },
      notes: '',
      honeypot: '',
    });

    expect(blankEmailResult.ok).toBe(true);
    if (!blankEmailResult.ok) return;
    expect(blankEmailResult.data.customer.email).toBeNull();

    const validEmailResult = dgnTenant.profile.parse({
      siteSlug: 'dgn',
      customer: { name: 'Carlos', contact: '214-555-0188', email: ' CARLOS@Example.COM ' },
      vehicle: { model: 'Audi RS6', sizeClass: 'SUV' },
      scope: { disciplines: ['Ceramic'], targetFinish: 'Gloss' },
    });
    expect(validEmailResult.ok).toBe(true);
    if (!validEmailResult.ok) return;
    expect(validEmailResult.data.customer.email).toBe('carlos@example.com');

    const badEmailResult = dgnTenant.profile.parse({
      siteSlug: 'dgn',
      customer: { name: 'Carlos', contact: '214-555-0188', email: 'not-an-email' },
      vehicle: { model: 'Audi RS6', sizeClass: 'SUV' },
      scope: { disciplines: ['Ceramic'] },
    });
    expect(badEmailResult.ok).toBe(false);
    if (badEmailResult.ok) return;
    expect(badEmailResult.message).toContain('valid email');
  });

  it('validates generic car-detailing profile for dynamically onboarded shops', () => {
    const result = genericDetailingProfile.parse({
      siteSlug: 'new-shop',
      customer: { name: 'Alex', contact: '555-1234', email: '' },
      vehicle: { model: '2025 Rivian R1S' },
      scope: { package: 'Full Detail' },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.customer.email).toBeNull();
  });
});

describe('reference IDs, idempotency, and IP hashing', () => {
  it('generates bare reference IDs without a leading #', () => {
    const ref = generateReferenceId('gw', new Date('2026-06-15T12:00:00Z'));
    expect(ref).toMatch(/^GW-2026-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/);
    expect(ref.startsWith('#')).toBe(false);
  });

  it('produces identical idempotency keys within the same 5-minute window regardless of key order', () => {
    const t1 = new Date('2026-12-20T12:01:00.000Z');
    const t2 = new Date('2026-12-20T12:04:30.000Z');
    const tLater = new Date('2026-12-20T12:06:00.000Z');

    const k1 = computeIdempotencyKey({
      siteSlug: 'gwerkz',
      customerName: 'Erik',
      customerContact: '555-0100',
      details: { vehicle: { model: 'M3' }, scope: { service: 'Ceramic' } },
      now: t1,
    });
    const k2 = computeIdempotencyKey({
      siteSlug: 'GWERKZ',
      customerName: ' erik ',
      customerContact: '555-0100',
      details: { scope: { service: 'Ceramic' }, vehicle: { model: 'M3' } },
      now: t2,
    });
    const k3 = computeIdempotencyKey({
      siteSlug: 'gwerkz',
      customerName: 'Erik',
      customerContact: '555-0100',
      details: { vehicle: { model: 'M3' }, scope: { service: 'Ceramic' } },
      now: tLater,
    });

    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
  });

  it('hashes client IPs deterministically without storing raw values', () => {
    const h1 = hashClientIp('203.0.113.42', 'salt-a');
    const h2 = hashClientIp('203.0.113.42', 'salt-b');
    expect(h1).toHaveLength(64);
    expect(h1).not.toBe(h2);
    expect(h1).not.toContain('203.0.113.42');
    expect(hashClientIp(undefined, 'salt-a')).toBeNull();
  });
});
