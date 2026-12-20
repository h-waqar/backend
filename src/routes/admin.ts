import { and, desc, eq, gte, ilike, lte, or, sql, type SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppDatabase } from '../db/client.js';
import {
  leads,
  leadStatusEnum,
  notificationDeliveries,
  routingModeEnum,
  tenants,
  type TenantNotificationConfig,
  type TenantRow,
} from '../db/schema.js';
import { createAdminAuthPreHandler } from '../lib/admin-auth.js';
import type { OriginAllowlistCache } from '../lib/cors.js';
import { normalizeOrigin, type AppEnv } from '../lib/env.js';
import { isValidDiscordWebhookUrl, maskTenantNotificationConfig } from '../lib/webhook-url.js';
import { getNiche, getPayloadProfile, listNiches } from '../niches/registry.js';
import type { NotificationDispatcher } from '../services/notification-dispatcher.js';

export interface AdminRoutesDeps {
  db: AppDatabase;
  env: AppEnv;
  originCache: OriginAllowlistCache;
  dispatcher: NotificationDispatcher;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const nullableWebhookSchema = z
  .string()
  .trim()
  .nullable()
  .optional()
  .transform((v) => (v === '' ? null : v))
  .refine(
    (v) => v === undefined || v === null || isValidDiscordWebhookUrl(v),
    'Must be a valid https://discord.com/api/webhooks/<id>/<token> URL.',
  );

const notificationConfigInputSchema = z
  .object({
    discord: z
      .object({
        liveWebhookUrl: nullableWebhookSchema,
        sandboxWebhookUrl: nullableWebhookSchema,
      })
      .optional(),
  })
  .optional();

const originArraySchema = z
  .array(z.string().trim().min(1))
  .max(30)
  .transform((origins, ctx) => {
    const normalized: string[] = [];
    for (const raw of origins) {
      const clean = normalizeOrigin(raw);
      if (!clean) {
        ctx.addIssue({
          code: 'custom',
          message: `Invalid origin URL: ${raw}`,
        });
        return z.NEVER;
      }
      if (!normalized.includes(clean)) {
        normalized.push(clean);
      }
    }
    return normalized;
  });

const createTenantSchema = z.object({
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(
      /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/,
      'slug must be 3-50 lowercase alphanumeric/hyphen characters.',
    ),
  niche: z.string().trim().toLowerCase().min(2).max(64),
  displayName: z.string().trim().min(1).max(160),
  referencePrefix: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{2,6}$/, 'referencePrefix must be 2-6 uppercase alphanumeric characters.'),
  payloadProfile: z.string().trim().min(1).max(120).optional(),
  routingMode: z.enum(routingModeEnum.enumValues).default('sandbox'),
  allowedOrigins: originArraySchema.default([]),
  notificationConfig: notificationConfigInputSchema,
});

const patchTenantSchema = z.object({
  displayName: z.string().trim().min(1).max(160).optional(),
  referencePrefix: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{2,6}$/, 'referencePrefix must be 2-6 uppercase alphanumeric characters.')
    .optional(),
  payloadProfile: z.string().trim().min(1).max(120).optional(),
  routingMode: z.enum(routingModeEnum.enumValues).optional(),
  allowedOrigins: originArraySchema.optional(),
  notificationConfig: notificationConfigInputSchema,
});

const listTenantsQuerySchema = z.object({
  niche: z.string().trim().toLowerCase().optional(),
  routingMode: z.enum(routingModeEnum.enumValues).optional(),
});

const listLeadsQuerySchema = z.object({
  niche: z.string().trim().toLowerCase().optional(),
  siteSlug: z.string().trim().toLowerCase().optional(),
  status: z.enum(leadStatusEnum.enumValues).optional(),
  q: z.string().trim().max(120).optional(),
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().trim().optional(),
});

const patchLeadSchema = z.object({
  status: z.enum(leadStatusEnum.enumValues),
});

const replayNotificationsBodySchema = z
  .object({
    forceSandbox: z.boolean().optional(),
  })
  .optional();

function formatTenantResponse(row: TenantRow) {
  return {
    id: row.id,
    slug: row.slug,
    niche: row.niche,
    displayName: row.displayName,
    payloadProfile: row.payloadProfile,
    referencePrefix: row.referencePrefix,
    routingMode: row.routingMode,
    allowedOrigins: row.allowedOrigins,
    notifications: maskTenantNotificationConfig(row.notificationConfig),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mergeNotificationConfig(
  existing: TenantNotificationConfig,
  patch: z.infer<typeof notificationConfigInputSchema>,
): TenantNotificationConfig {
  if (!patch) return existing;
  const nextDiscord = { ...(existing.discord ?? {}) };
  if (patch.discord) {
    if (patch.discord.liveWebhookUrl !== undefined) {
      nextDiscord.liveWebhookUrl = patch.discord.liveWebhookUrl;
    }
    if (patch.discord.sandboxWebhookUrl !== undefined) {
      nextDiscord.sandboxWebhookUrl = patch.discord.sandboxWebhookUrl;
    }
  }
  return { ...existing, discord: nextDiscord };
}

function encodeCursor(createdAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ c: createdAt.toISOString(), i: id }), 'utf8').toString(
    'base64url',
  );
}

function decodeCursor(raw: string): { createdAt: Date; id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as {
      c?: unknown;
      i?: unknown;
    };
    if (typeof parsed.c !== 'string' || typeof parsed.i !== 'string') return null;
    if (!UUID_REGEX.test(parsed.i)) return null;
    const date = new Date(parsed.c);
    if (Number.isNaN(date.getTime())) return null;
    return { createdAt: date, id: parsed.i };
  } catch {
    return null;
  }
}

function firstZodIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return 'Invalid request input.';
  const path = issue.path.join('.');
  return path ? `${path}: ${issue.message}` : issue.message;
}

function findLeadCondition(idOrRef: string) {
  const trimmed = idOrRef.trim();
  if (UUID_REGEX.test(trimmed)) {
    return eq(leads.id, trimmed);
  }
  return eq(leads.referenceId, trimmed.toUpperCase());
}

export function registerAdminRoutes(app: FastifyInstance, deps: AdminRoutesDeps): void {
  const adminAuth = createAdminAuthPreHandler(deps.env.adminApiKey);

  app.register(async (admin) => {
    admin.addHook('preHandler', adminAuth);

    const rateLimitConfig = {
      rateLimit: {
        max: deps.env.rateLimitAdminMax,
        timeWindow: deps.env.rateLimitWindowMs,
      },
    };

    // 1. Niches registry
    admin.get('/v1/admin/niches', { config: rateLimitConfig }, async () => {
      const niches = listNiches().map((niche) => ({
        slug: niche.slug,
        displayName: niche.displayName,
        hosts: niche.hosts,
        defaultPayloadProfile: niche.defaultPayloadProfile,
        profiles: niche.profiles.map((p) => ({
          profileKey: p.profileKey,
          description: p.description,
        })),
      }));
      return { ok: true, niches };
    });

    // 2. List tenants
    admin.get('/v1/admin/tenants', { config: rateLimitConfig }, async (request, reply) => {
      const query = listTenantsQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply.code(400).send({ ok: false, message: firstZodIssue(query.error) });
      }

      const conditions: SQL[] = [];
      if (query.data.niche) conditions.push(eq(tenants.niche, query.data.niche));
      if (query.data.routingMode) conditions.push(eq(tenants.routingMode, query.data.routingMode));

      const rows = await deps.db
        .select()
        .from(tenants)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(tenants.niche, tenants.slug);

      return { ok: true, tenants: rows.map(formatTenantResponse) };
    });

    // 3. Get single tenant
    admin.get<{ Params: { slug: string } }>(
      '/v1/admin/tenants/:slug',
      { config: rateLimitConfig },
      async (request, reply) => {
        const slug = request.params.slug.trim().toLowerCase();
        const [tenant] = await deps.db
          .select()
          .from(tenants)
          .where(eq(tenants.slug, slug))
          .limit(1);

        if (!tenant) {
          return reply.code(404).send({ ok: false, message: `Tenant '${slug}' not found.` });
        }

        const [countRow] = await deps.db
          .select({ count: sql<number>`count(*)::int` })
          .from(leads)
          .where(eq(leads.tenantId, tenant.id));

        return {
          ok: true,
          tenant: {
            ...formatTenantResponse(tenant),
            leadCount: countRow?.count ?? 0,
          },
        };
      },
    );

    // 4. Create tenant
    admin.post('/v1/admin/tenants', { config: rateLimitConfig }, async (request, reply) => {
      const parsed = createTenantSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ ok: false, message: firstZodIssue(parsed.error) });
      }

      const data = parsed.data;
      const nicheDef = getNiche(data.niche);
      if (!nicheDef) {
        return reply.code(400).send({
          ok: false,
          message: `Unknown niche '${data.niche}'. Register the niche first in src/niches/registry.ts.`,
        });
      }

      const payloadProfile = data.payloadProfile ?? nicheDef.defaultPayloadProfile;
      if (!getPayloadProfile(payloadProfile)) {
        return reply.code(400).send({
          ok: false,
          message: `Unknown payloadProfile '${payloadProfile}'.`,
        });
      }

      const mergedConfig = mergeNotificationConfig({}, data.notificationConfig);
      if (data.routingMode === 'live' && !mergedConfig.discord?.liveWebhookUrl) {
        return reply.code(400).send({
          ok: false,
          message:
            'Cannot create a tenant directly in live mode without a valid discord.liveWebhookUrl.',
        });
      }

      const [existing] = await deps.db
        .select({ id: tenants.id })
        .from(tenants)
        .where(eq(tenants.slug, data.slug))
        .limit(1);

      if (existing) {
        return reply.code(409).send({
          ok: false,
          message: `Tenant '${data.slug}' already exists.`,
        });
      }

      const [created] = await deps.db
        .insert(tenants)
        .values({
          slug: data.slug,
          niche: nicheDef.slug,
          displayName: data.displayName,
          payloadProfile,
          referencePrefix: data.referencePrefix,
          routingMode: data.routingMode,
          allowedOrigins: data.allowedOrigins,
          notificationConfig: mergedConfig,
        })
        .returning();

      deps.originCache.invalidate();
      return reply.code(201).send({ ok: true, tenant: formatTenantResponse(created!) });
    });

    // 5. Update tenant (including sandbox <-> live <-> disabled transitions)
    admin.patch<{ Params: { slug: string } }>(
      '/v1/admin/tenants/:slug',
      { config: rateLimitConfig },
      async (request, reply) => {
        const slug = request.params.slug.trim().toLowerCase();
        const parsed = patchTenantSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ ok: false, message: firstZodIssue(parsed.error) });
        }

        const [existing] = await deps.db
          .select()
          .from(tenants)
          .where(eq(tenants.slug, slug))
          .limit(1);

        if (!existing) {
          return reply.code(404).send({ ok: false, message: `Tenant '${slug}' not found.` });
        }

        const data = parsed.data;
        if (data.payloadProfile && !getPayloadProfile(data.payloadProfile)) {
          return reply.code(400).send({
            ok: false,
            message: `Unknown payloadProfile '${data.payloadProfile}'.`,
          });
        }

        const nextConfig = mergeNotificationConfig(
          existing.notificationConfig,
          data.notificationConfig,
        );
        const nextRoutingMode = data.routingMode ?? existing.routingMode;

        if (nextRoutingMode === 'live' && !nextConfig.discord?.liveWebhookUrl) {
          return reply.code(400).send({
            ok: false,
            message:
              'Cannot enable live routing mode without a valid discord.liveWebhookUrl configured.',
          });
        }

        const [updated] = await deps.db
          .update(tenants)
          .set({
            ...(data.displayName !== undefined ? { displayName: data.displayName } : {}),
            ...(data.referencePrefix !== undefined
              ? { referencePrefix: data.referencePrefix }
              : {}),
            ...(data.payloadProfile !== undefined ? { payloadProfile: data.payloadProfile } : {}),
            routingMode: nextRoutingMode,
            ...(data.allowedOrigins !== undefined ? { allowedOrigins: data.allowedOrigins } : {}),
            notificationConfig: nextConfig,
            updatedAt: new Date(),
          })
          .where(eq(tenants.id, existing.id))
          .returning();

        deps.originCache.invalidate();
        return { ok: true, tenant: formatTenantResponse(updated!) };
      },
    );

    // 6. Soft-disable tenant (preserves lead & audit history)
    admin.delete<{ Params: { slug: string } }>(
      '/v1/admin/tenants/:slug',
      { config: rateLimitConfig },
      async (request, reply) => {
        const slug = request.params.slug.trim().toLowerCase();
        const [updated] = await deps.db
          .update(tenants)
          .set({ routingMode: 'disabled', updatedAt: new Date() })
          .where(eq(tenants.slug, slug))
          .returning();

        if (!updated) {
          return reply.code(404).send({ ok: false, message: `Tenant '${slug}' not found.` });
        }

        deps.originCache.invalidate();
        return { ok: true, tenant: formatTenantResponse(updated) };
      },
    );

    // 7. List leads (paginated, egress-conscious: omits rawPayload)
    admin.get('/v1/admin/leads', { config: rateLimitConfig }, async (request, reply) => {
      const query = listLeadsQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply.code(400).send({ ok: false, message: firstZodIssue(query.error) });
      }

      const { niche, siteSlug, status, q, from, to, limit, cursor } = query.data;
      const conditions: SQL[] = [];

      if (niche) conditions.push(eq(leads.niche, niche));
      if (siteSlug) conditions.push(eq(leads.siteSlug, siteSlug));
      if (status) conditions.push(eq(leads.status, status));

      if (from) {
        const fromDate = new Date(from);
        if (Number.isNaN(fromDate.getTime())) {
          return reply.code(400).send({ ok: false, message: 'Invalid "from" date filter.' });
        }
        conditions.push(gte(leads.createdAt, fromDate));
      }

      if (to) {
        const toDate = new Date(to);
        if (Number.isNaN(toDate.getTime())) {
          return reply.code(400).send({ ok: false, message: 'Invalid "to" date filter.' });
        }
        conditions.push(lte(leads.createdAt, toDate));
      }

      if (q && q.length > 0) {
        const pattern = `%${q}%`;
        const searchCondition = or(
          ilike(leads.customerName, pattern),
          ilike(leads.customerContact, pattern),
          ilike(leads.referenceId, pattern),
        );
        if (searchCondition) conditions.push(searchCondition);
      }

      if (cursor) {
        const decoded = decodeCursor(cursor);
        if (!decoded) {
          return reply.code(400).send({ ok: false, message: 'Invalid pagination cursor.' });
        }
        conditions.push(
          sql`(${leads.createdAt}, ${leads.id}) < (${decoded.createdAt}, ${decoded.id})`,
        );
      }

      const rows = await deps.db
        .select({
          id: leads.id,
          tenantId: leads.tenantId,
          niche: leads.niche,
          siteSlug: leads.siteSlug,
          referenceId: leads.referenceId,
          status: leads.status,
          routingModeAtCapture: leads.routingModeAtCapture,
          customerName: leads.customerName,
          customerContact: leads.customerContact,
          customerEmail: leads.customerEmail,
          sourceUrl: leads.sourceUrl,
          notes: leads.notes,
          details: leads.details,
          submittedAt: leads.submittedAt,
          createdAt: leads.createdAt,
        })
        .from(leads)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(leads.createdAt), desc(leads.id))
        .limit(limit + 1);

      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const last = pageRows[pageRows.length - 1];
      const nextCursor = hasMore && last ? encodeCursor(last.createdAt, last.id) : null;

      return {
        ok: true,
        leads: pageRows.map((row) => ({
          ...row,
          submittedAt: row.submittedAt.toISOString(),
          createdAt: row.createdAt.toISOString(),
        })),
        nextCursor,
      };
    });

    // 8. Get single lead (by UUID or referenceId) with delivery audit trail
    admin.get<{ Params: { idOrRef: string } }>(
      '/v1/admin/leads/:idOrRef',
      { config: rateLimitConfig },
      async (request, reply) => {
        const [lead] = await deps.db
          .select()
          .from(leads)
          .where(findLeadCondition(request.params.idOrRef))
          .limit(1);

        if (!lead) {
          return reply.code(404).send({ ok: false, message: 'Lead not found.' });
        }

        const deliveries = await deps.db
          .select()
          .from(notificationDeliveries)
          .where(eq(notificationDeliveries.leadId, lead.id))
          .orderBy(desc(notificationDeliveries.createdAt));

        return {
          ok: true,
          lead: {
            ...lead,
            submittedAt: lead.submittedAt.toISOString(),
            createdAt: lead.createdAt.toISOString(),
          },
          notificationDeliveries: deliveries.map((d) => ({
            ...d,
            createdAt: d.createdAt.toISOString(),
            completedAt: d.completedAt ? d.completedAt.toISOString() : null,
          })),
        };
      },
    );

    // 9. Update lead triage status
    admin.patch<{ Params: { idOrRef: string } }>(
      '/v1/admin/leads/:idOrRef',
      { config: rateLimitConfig },
      async (request, reply) => {
        const parsed = patchLeadSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ ok: false, message: firstZodIssue(parsed.error) });
        }

        const [updated] = await deps.db
          .update(leads)
          .set({ status: parsed.data.status })
          .where(findLeadCondition(request.params.idOrRef))
          .returning();

        if (!updated) {
          return reply.code(404).send({ ok: false, message: 'Lead not found.' });
        }

        return {
          ok: true,
          lead: {
            id: updated.id,
            referenceId: updated.referenceId,
            status: updated.status,
          },
        };
      },
    );

    // 10. Replay notifications for a lead (strictly preserves sandbox safety invariant)
    admin.post<{ Params: { idOrRef: string } }>(
      '/v1/admin/leads/:idOrRef/replay-notifications',
      { config: rateLimitConfig },
      async (request, reply) => {
        const parsed = replayNotificationsBodySchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ ok: false, message: firstZodIssue(parsed.error) });
        }

        const [lead] = await deps.db
          .select()
          .from(leads)
          .where(findLeadCondition(request.params.idOrRef))
          .limit(1);

        if (!lead) {
          return reply.code(404).send({ ok: false, message: 'Lead not found.' });
        }

        const [tenant] = await deps.db
          .select()
          .from(tenants)
          .where(eq(tenants.id, lead.tenantId))
          .limit(1);

        if (!tenant) {
          return reply.code(404).send({ ok: false, message: 'Associated tenant not found.' });
        }

        if (tenant.routingMode === 'disabled') {
          return reply.code(400).send({
            ok: false,
            message: 'Cannot replay notifications for a disabled tenant.',
          });
        }

        const deliveries = await deps.dispatcher.replay(lead, tenant, {
          forceSandbox: parsed.data?.forceSandbox ?? false,
        });

        return {
          ok: true,
          deliveries: deliveries.map((d) => ({
            ...d,
            createdAt: d.createdAt.toISOString(),
            completedAt: d.completedAt ? d.completedAt.toISOString() : null,
          })),
        };
      },
    );
  });
}
