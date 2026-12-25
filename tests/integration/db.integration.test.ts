import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import {
  createDatabase,
  isLocalConnectionString,
  type DatabaseHandle,
} from '../../src/db/client.js';
import {
  notificationOutbox,
  siteOrigins,
  sites,
  submissions,
  testRecipients,
} from '../../src/db/schema.js';
import { parseEnv } from '../../src/lib/env.js';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim() ?? '';

if (process.env.CI === 'true' && !TEST_DATABASE_URL) {
  throw new Error(
    'TEST_DATABASE_URL must be configured when CI=true so Postgres 18 integration tests cannot silently skip.',
  );
}

describe.skipIf(!TEST_DATABASE_URL)(
  'Postgres 18 integration: schema invariants & /health/ready',
  () => {
    let handle: DatabaseHandle;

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
        max: 4,
      });
    });

    afterAll(async () => {
      if (handle) {
        await handle.close();
      }
    });

    it('returns 200 ready on GET /health/ready against migrated Postgres 18', async () => {
      const env = parseEnv({
        NODE_ENV: 'test',
        DATABASE_URL: TEST_DATABASE_URL,
        DATABASE_SSL: 'disable',
        ADMIN_API_KEY: 'K8mP2xQ9vL4nR7tW3yZ6bC1dF5gH8jM0pN4qS7uV',
        HEALTH_READY_TOKEN: 'R3vN8pL2kM6xQ1wZ9cB4fG7hJ0sT5yD2eU8aK6mP',
        IP_HASH_SALT: 'X9qM4vL7pK2wN5zR8bT1cF6g',
      });

      const { app } = await buildApp({ env, db: handle.db });
      try {
        const res = await app.inject({
          method: 'GET',
          url: '/health/ready',
          headers: { authorization: `Bearer ${env.healthReadyToken}` },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ ok: true, status: 'ready', db: 'ok' });
      } finally {
        await app.close();
      }
    });

    it('enforces demo-containment composite FKs, live CHECKs, and unique constraints in Postgres', async () => {
      const suffix = crypto.randomBytes(3).toString('hex');
      const prefixA = `A${suffix.slice(0, 4).toUpperCase()}`;
      const prefixB = `B${suffix.slice(0, 4).toUpperCase()}`;

      const [siteA] = await handle.db
        .insert(sites)
        .values({
          slug: `site-a-${suffix}`,
          name: 'Site A Demo',
          timezone: 'Asia/Karachi',
          referencePrefix: prefixA,
        })
        .returning();

      const [siteB] = await handle.db
        .insert(sites)
        .values({
          slug: `site-b-${suffix}`,
          name: 'Site B Demo',
          timezone: 'Europe/Kyiv',
          referencePrefix: prefixB,
        })
        .returning();

      expect(siteA).toBeDefined();
      expect(siteB).toBeDefined();
      const siteAId = siteA!.id;
      const siteBId = siteB!.id;

      try {
        // Raw SQL UPDATE sites SET mode = 'live' without notification_email/live_enabled_at fails with PG 23514
        let rawUpdatePgCode: string | undefined;
        try {
          await handle.pool.query('UPDATE public.sites SET mode = $1 WHERE id = $2', [
            'live',
            siteAId,
          ]);
        } catch (err) {
          rawUpdatePgCode = (err as { code?: string }).code;
        }
        expect(rawUpdatePgCode).toBe('23514');

        // Live site without notificationEmail / liveEnabledAt must be rejected by DB CHECK
        await expect(
          handle.db.insert(sites).values({
            slug: `bad-live-${suffix}`,
            name: 'Bad Live',
            mode: 'live',
            timezone: 'UTC',
            referencePrefix: `C${suffix.slice(0, 4).toUpperCase()}`,
          }),
        ).rejects.toThrow();

        // Lowercase non-canonical timezone rejected by DB CHECK
        await expect(
          handle.db.insert(sites).values({
            slug: `bad-tz-${suffix}`,
            name: 'Bad Timezone',
            timezone: 'asia/karachi',
            referencePrefix: `D${suffix.slice(0, 4).toUpperCase()}`,
          }),
        ).rejects.toThrow();

        // IPv4 literal site_origins rejected by DB CHECK
        await expect(
          handle.db.insert(siteOrigins).values({ siteId: siteAId, origin: 'https://1.2.3.4' }),
        ).rejects.toThrow();

        // 1:1 global uniqueness on site_origins.origin
        const originUrl = `https://site-${suffix}.example.com`;
        await handle.db.insert(siteOrigins).values({ siteId: siteAId, origin: originUrl });
        await expect(
          handle.db.insert(siteOrigins).values({ siteId: siteBId, origin: originUrl }),
        ).rejects.toThrow();

        // Register test recipients on site A and site B
        const [recipientA] = await handle.db
          .insert(testRecipients)
          .values({ siteId: siteAId, email: `qa-a-${suffix}@example.com` })
          .returning();
        const [recipientB] = await handle.db
          .insert(testRecipients)
          .values({ siteId: siteBId, email: `qa-b-${suffix}@example.com` })
          .returning();

        // Insert a demo submission for site A
        const reqHash = 'a'.repeat(64);
        const [subA] = await handle.db
          .insert(submissions)
          .values({
            siteId: siteAId,
            formType: 'contact',
            referenceId: `${prefixA}-2026-4K9M`,
            modeAtCapture: 'demo',
            customerName: 'Alex Rivera',
            customerContact: '+1-555-0100',
            idempotencyKey: `idem-key-${suffix}`,
            requestHash: reqHash,
          })
          .returning();

        // Multi-address customerEmail (Reply-To injection vector) rejected by DB CHECK
        await expect(
          handle.db.insert(submissions).values({
            siteId: siteAId,
            formType: 'contact',
            referenceId: `${prefixA}-2026-9M2K`,
            modeAtCapture: 'demo',
            customerName: 'Alex Rivera',
            customerContact: '+1-555-0100',
            customerEmail: 'a@example.com, b@example.com',
            idempotencyKey: `idem-bad-email-${suffix}`,
            requestHash: reqHash,
          }),
        ).rejects.toThrow();

        // Duplicate (site_id, idempotency_key) rejected
        await expect(
          handle.db.insert(submissions).values({
            siteId: siteAId,
            formType: 'contact',
            referenceId: `${prefixA}-2026-7N3P`,
            modeAtCapture: 'demo',
            customerName: 'Alex Rivera',
            customerContact: '+1-555-0100',
            idempotencyKey: `idem-key-${suffix}`,
            requestHash: reqHash,
          }),
        ).rejects.toThrow();

        // Demo submission CANNOT create a live outbox row (3-col composite FK)
        await expect(
          handle.db.insert(notificationOutbox).values({
            siteId: siteAId,
            submissionId: subA!.id,
            deliveryMode: 'live',
            testRecipientId: null,
            recipientEmail: 'real-owner@example.com',
          }),
        ).rejects.toThrow();

        // Demo outbox row CANNOT use site B's test_recipient_id (cross-site containment FK)
        await expect(
          handle.db.insert(notificationOutbox).values({
            siteId: siteAId,
            submissionId: subA!.id,
            deliveryMode: 'demo',
            testRecipientId: recipientB!.id,
            recipientEmail: recipientB!.email,
          }),
        ).rejects.toThrow();

        // Demo outbox row CANNOT substitute an email different from test_recipients.email
        await expect(
          handle.db.insert(notificationOutbox).values({
            siteId: siteAId,
            submissionId: subA!.id,
            deliveryMode: 'demo',
            testRecipientId: recipientA!.id,
            recipientEmail: 'spoofed@example.com',
          }),
        ).rejects.toThrow();

        // Valid demo outbox row referencing site A's approved test recipient succeeds
        const [outboxRow] = await handle.db
          .insert(notificationOutbox)
          .values({
            siteId: siteAId,
            submissionId: subA!.id,
            deliveryMode: 'demo',
            testRecipientId: recipientA!.id,
            recipientEmail: recipientA!.email,
          })
          .returning();
        expect(outboxRow?.deliveryMode).toBe('demo');

        // ON DELETE RESTRICT prevents deleting a site or submission while referenced
        await expect(
          handle.db.delete(submissions).where(eq(submissions.id, subA!.id)),
        ).rejects.toThrow();

        // Clean up test rows in FK-safe order
        await handle.db.delete(notificationOutbox).where(eq(notificationOutbox.id, outboxRow!.id));
        await handle.db.delete(submissions).where(eq(submissions.id, subA!.id));
        await handle.db.delete(testRecipients).where(eq(testRecipients.siteId, siteAId));
        await handle.db.delete(testRecipients).where(eq(testRecipients.siteId, siteBId));
        await handle.db.delete(siteOrigins).where(eq(siteOrigins.siteId, siteAId));
      } finally {
        await handle.db
          .delete(sites)
          .where(eq(sites.id, siteAId))
          .catch(() => {});
        await handle.db
          .delete(sites)
          .where(eq(sites.id, siteBId))
          .catch(() => {});
      }
    });
  },
);
