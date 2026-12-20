import crypto from 'node:crypto';
import {
  and,
  desc,
  eq,
  gte,
  ilike,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppDatabase } from '../db/client.js';
import {
  auditLogs,
  channelEnvironmentEnum,
  domainKindEnum,
  domainStatusEnum,
  leads,
  leadStatusEnum,
  niches,
  notificationDeliveries,
  routingModeEnum,
  tenantChannels,
  tenantDomains,
  tenantLifecycleEnum,
  tenants,
  type TenantChannelRow,
  type TenantDomainRow,
  type TenantRow,
} from '../db/schema.js';
import { createAdminAuthPreHandler } from '../lib/admin-auth.js';
import { recordAuditLog } from '../lib/audit.js';
import type { OriginAllowlistCache } from '../lib/cors.js';
import { encryptChannelSecret } from '../lib/crypto.js';
import { normalizeHostname, type AppEnv } from '../lib/env.js';
import { hashClientIp } from '../lib/reference-id.js';
import { parseDiscordWebhookUrl } from '../lib/webhook-url.js';
import { getNiche, getPayloadProfile, listNiches } from '../niches/registry.js';
import type { NotificationDispatcher } from '../services/notification-dispatcher.js';

export interface AdminRoutesDeps {
  db: AppDatabase;
  env: AppEnv;
  originCache: OriginAllowlistCache;
  dispatcher: NotificationDispatcher;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PLATFORM_HOST_REGEX = /(^|\.)hwaqar\.(me|dev)$/;

const businessProfileSchema = z
  .object({
    legalName: z.string().trim().max(160).optional(),
    phone: z.string().trim().max(40).optional(),
    email: z.email().optional(),
    websiteUrl: z.url().optional(),
    city: z.string().trim().max(100).optional(),
    state: z.string().trim().max(100).optional(),
    address: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const hostnameSchema = z
  .string()
  .trim()
  .transform((raw, ctx) => {
    const clean = normalizeHostname(raw);
    if (!clean) {
      ctx.addIssue({ code: 'custom', message: `Invalid hostname: ${raw}` });
      return z.NEVER;
    }
    return clean;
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
  nicheSlug: z.string().trim().toLowerCase().min(2).max(64),
  displayName: z.string().trim().min(1).max(160),
  referencePrefix: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9]{2,6}$/, 'referencePrefix must be 2-6 uppercase alphanumeric characters.'),
  payloadProfile: z.string().trim().min(1).max(120).optional(),
  // Pre-sale safety invariant: new tenants MUST start as demo or prospect (and routingMode = sandbox)
  lifecycleStage: z.enum(['demo', 'prospect']).default('demo'),
  timezone: z.string().trim().min(2).max(64).default('America/Chicago'),
  enabledModules: z.array(z.string().trim().min(1).max(40)).max(20).default(['leads']),
  businessProfile: businessProfileSchema.default({}),
  metadata: z.record(z.string(), z.unknown()).default({}),
  hostnames: z.array(hostnameSchema).max(10).default([]),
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
  lifecycleStage: z.enum(tenantLifecycleEnum.enumValues).optional(),
  // Live promotion is intentionally handled ONLY by POST /v1/admin/tenants/:slug/promote-live
  routingMode: z.enum(['sandbox', 'disabled']).optional(),
  clerkOrgId: z
    .string()
    .trim()
    .regex(/^org_[A-Za-z0-9]+$/, 'clerkOrgId must match Clerk org_... format.')
    .nullable()
    .optional(),
  timezone: z.string().trim().min(2).max(64).optional(),
  enabledModules: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
  businessProfile: businessProfileSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  reason: z.string().trim().max(300).optional(),
});

const promoteLiveSchema = z.object({
  reason: z.string().trim().min(3, 'A promotion reason (min 3 chars) is required.').max(300),
});

const patchNicheSchema = z.object({
  isActive: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  reason: z.string().trim().max(300).optional(),
});

const createDomainSchema = z.object({
  hostname: hostnameSchema,
  kind: z.enum(domainKindEnum.enumValues).optional(),
  isPrimary: z.boolean().default(false),
});

const patchDomainSchema = z.object({
  status: z.enum(domainStatusEnum.enumValues).optional(),
  isPrimary: z.boolean().optional(),
  reason: z.string().trim().max(300).optional(),
});

const createChannelSchema = z.object({
  environment: z.enum(channelEnvironmentEnum.enumValues),
  provider: z.literal('discord').default('discord'),
  label: z.string().trim().min(1).max(120),
  webhookUrl: z.string().trim().min(1),
  settings: z.record(z.string(), z.unknown()).default({}),
  autoVerify: z.boolean().default(false),
});

const patchChannelSchema = z.object({
  label: z.string().trim().min(1).max(120).optional(),
  isEnabled: z.boolean().optional(),
  verified: z.boolean().optional(),
  revoked: z.boolean().optional(),
  reason: z.string().trim().max(300).optional(),
});

const listTenantsQuerySchema = z.object({
  nicheSlug: z.string().trim().toLowerCase().optional(),
  niche: z.string().trim().toLowerCase().optional(),
  lifecycleStage: z.enum(tenantLifecycleEnum.enumValues).optional(),
  routingMode: z.enum(routingModeEnum.enumValues).optional(),
});

const listAuditLogsQuerySchema = z.object({
  siteSlug: z.string().trim().toLowerCase().optional(),
  action: z.string().trim().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const listLeadsQuerySchema = z.object({
  nicheSlug: z.string().trim().toLowerCase().optional(),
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
    nicheSlug: row.nicheSlug,
    displayName: row.displayName,
    lifecycleStage: row.lifecycleStage,
    routingMode: row.routingMode,
    payloadProfile: row.payloadProfile,
    referencePrefix: row.referencePrefix,
    clerkOrgId: row.clerkOrgId,
    timezone: row.timezone,
    enabledModules: row.enabledModules,
    businessProfile: row.businessProfile,
    metadata: row.metadata,
    liveEnabledAt: row.liveEnabledAt ? row.liveEnabledAt.toISOString() : null,
    liveEnabledBy: row.liveEnabledBy,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function formatDomainResponse(row: TenantDomainRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    hostname: row.hostname,
    origin: row.origin,
    kind: row.kind,
    status: row.status,
    isPrimary: row.isPrimary,
    verifiedAt: row.verifiedAt ? row.verifiedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Write-only secret discipline: NEVER returns ciphertext, nonce, auth tag, or raw URL.
 */
function formatChannelResponse(row: TenantChannelRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    environment: row.environment,
    provider: row.provider,
    label: row.label,
    destinationHint: row.destinationHint,
    providerResourceId: row.providerResourceId,
    secretKeyVersion: row.secretKeyVersion,
    settings: row.settings,
    isEnabled: row.isEnabled,
    verifiedAt: row.verifiedAt ? row.verifiedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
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

function extractPgConstraint(err: unknown): { code?: string; constraint?: string } {
  if (!err || typeof err !== 'object') return {};
  const direct = err as { code?: string; constraint?: string; cause?: unknown };
  if (typeof direct.code === 'string') {
    return { code: direct.code, constraint: direct.constraint };
  }
  if (direct.cause && typeof direct.cause === 'object') {
    const cause = direct.cause as { code?: string; constraint?: string };
    return { code: cause.code, constraint: cause.constraint };
  }
  return {};
}

export function registerAdminRoutes(app: FastifyInstance, deps: AdminRoutesDeps): void {
  const adminAuth = createAdminAuthPreHandler(deps.env.adminApiKey);

  const actorContext = (request: FastifyRequest) => ({
    actorType: 'api_key' as const,
    actorId: 'admin_api_key',
    requestId: request.id,
    ipHash: hashClientIp(request.ip, deps.env.ipHashSalt),
  });

  app.register(async (admin) => {
    admin.addHook('preHandler', adminAuth);

    const rateLimitConfig = {
      rateLimit: {
        max: deps.env.rateLimitAdminMax,
        timeWindow: deps.env.rateLimitWindowMs,
      },
    };

    // -----------------------------------------------------------------------
    // 1. Niches (DB catalog merged with code registry)
    // -----------------------------------------------------------------------
    admin.get('/v1/admin/niches', { config: rateLimitConfig }, async () => {
      const dbRows = await deps.db.select().from(niches).orderBy(niches.slug);
      const dbBySlug = new Map(dbRows.map((row) => [row.slug, row]));

      const merged = listNiches().map((codeNiche) => {
        const dbRow = dbBySlug.get(codeNiche.slug);
        return {
          slug: codeNiche.slug,
          displayName: dbRow?.displayName ?? codeNiche.displayName,
          defaultPayloadProfile: dbRow?.defaultPayloadProfile ?? codeNiche.defaultPayloadProfile,
          isActive: dbRow?.isActive ?? true,
          config: dbRow?.config ?? {},
          hosts: codeNiche.hosts,
          profiles: codeNiche.profiles.map((p) => ({
            profileKey: p.profileKey,
            description: p.description,
          })),
          createdAt: dbRow?.createdAt.toISOString() ?? null,
          updatedAt: dbRow?.updatedAt.toISOString() ?? null,
        };
      });

      return { ok: true, niches: merged };
    });

    admin.patch<{ Params: { slug: string } }>(
      '/v1/admin/niches/:slug',
      { config: rateLimitConfig },
      async (request, reply) => {
        const slug = request.params.slug.trim().toLowerCase();
        const parsed = patchNicheSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ ok: false, message: firstZodIssue(parsed.error) });
        }

        const [existing] = await deps.db
          .select()
          .from(niches)
          .where(eq(niches.slug, slug))
          .limit(1);
        if (!existing) {
          return reply.code(404).send({ ok: false, message: `Niche '${slug}' not found.` });
        }

        const updated = await deps.db.transaction(async (tx) => {
          const [row] = await tx
            .update(niches)
            .set({
              ...(parsed.data.isActive !== undefined ? { isActive: parsed.data.isActive } : {}),
              ...(parsed.data.config !== undefined ? { config: parsed.data.config } : {}),
              updatedAt: new Date(),
            })
            .where(eq(niches.slug, slug))
            .returning();

          await recordAuditLog(tx, {
            ...actorContext(request),
            action: 'niche.updated',
            targetType: 'niche',
            targetId: slug,
            reason: parsed.data.reason ?? null,
            changes: {
              ...(parsed.data.isActive !== undefined
                ? { isActive: { from: existing.isActive, to: parsed.data.isActive } }
                : {}),
            },
          });

          return row!;
        });

        return {
          ok: true,
          niche: {
            slug: updated.slug,
            displayName: updated.displayName,
            defaultPayloadProfile: updated.defaultPayloadProfile,
            isActive: updated.isActive,
            config: updated.config,
            updatedAt: updated.updatedAt.toISOString(),
          },
        };
      },
    );

    // -----------------------------------------------------------------------
    // 2. Tenants
    // -----------------------------------------------------------------------
    admin.get('/v1/admin/tenants', { config: rateLimitConfig }, async (request, reply) => {
      const query = listTenantsQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply.code(400).send({ ok: false, message: firstZodIssue(query.error) });
      }

      const conditions: SQL[] = [];
      const nicheFilter = query.data.nicheSlug ?? query.data.niche;
      if (nicheFilter) conditions.push(eq(tenants.nicheSlug, nicheFilter));
      if (query.data.lifecycleStage) {
        conditions.push(eq(tenants.lifecycleStage, query.data.lifecycleStage));
      }
      if (query.data.routingMode) conditions.push(eq(tenants.routingMode, query.data.routingMode));

      const rows = await deps.db
        .select()
        .from(tenants)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(tenants.nicheSlug, tenants.slug);

      return { ok: true, tenants: rows.map(formatTenantResponse) };
    });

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

        const [domains, channels, countRows] = await Promise.all([
          deps.db
            .select()
            .from(tenantDomains)
            .where(eq(tenantDomains.tenantId, tenant.id))
            .orderBy(desc(tenantDomains.isPrimary), tenantDomains.hostname),
          deps.db
            .select()
            .from(tenantChannels)
            .where(eq(tenantChannels.tenantId, tenant.id))
            .orderBy(tenantChannels.environment, tenantChannels.provider),
          deps.db
            .select({ count: sql<number>`count(*)::int` })
            .from(leads)
            .where(eq(leads.tenantId, tenant.id)),
        ]);

        return {
          ok: true,
          tenant: {
            ...formatTenantResponse(tenant),
            leadCount: countRows[0]?.count ?? 0,
            domains: domains.map(formatDomainResponse),
            channels: channels.map(formatChannelResponse),
          },
        };
      },
    );

    admin.post('/v1/admin/tenants', { config: rateLimitConfig }, async (request, reply) => {
      const parsed = createTenantSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.code(400).send({ ok: false, message: firstZodIssue(parsed.error) });
      }

      const data = parsed.data;
      const nicheDef = getNiche(data.nicheSlug);
      if (!nicheDef) {
        return reply.code(400).send({
          ok: false,
          message: `Unknown niche '${data.nicheSlug}'. Register it first in src/niches/registry.ts.`,
        });
      }

      const payloadProfile = data.payloadProfile ?? nicheDef.defaultPayloadProfile;
      if (!getPayloadProfile(payloadProfile)) {
        return reply.code(400).send({
          ok: false,
          message: `Unknown payloadProfile '${payloadProfile}'.`,
        });
      }

      try {
        const result = await deps.db.transaction(async (tx) => {
          const [created] = await tx
            .insert(tenants)
            .values({
              slug: data.slug,
              nicheSlug: nicheDef.slug,
              displayName: data.displayName,
              lifecycleStage: data.lifecycleStage,
              routingMode: 'sandbox',
              payloadProfile,
              referencePrefix: data.referencePrefix,
              timezone: data.timezone,
              enabledModules: data.enabledModules,
              businessProfile: data.businessProfile,
              metadata: data.metadata,
            })
            .returning();

          const createdDomains: TenantDomainRow[] = [];
          const now = new Date();
          for (let i = 0; i < data.hostnames.length; i += 1) {
            const hostname = data.hostnames[i]!;
            const isPlatformDemo = PLATFORM_HOST_REGEX.test(hostname);
            const [domainRow] = await tx
              .insert(tenantDomains)
              .values({
                tenantId: created!.id,
                hostname,
                origin: `https://${hostname}`,
                kind: isPlatformDemo ? 'platform_demo' : 'custom',
                status: isPlatformDemo ? 'verified' : 'pending',
                isPrimary: i === 0,
                verifiedAt: isPlatformDemo ? now : null,
              })
              .returning();
            createdDomains.push(domainRow!);
          }

          await recordAuditLog(tx, {
            ...actorContext(request),
            tenantId: created!.id,
            action: 'tenant.created',
            targetType: 'tenant',
            targetId: created!.id,
            changes: {
              slug: data.slug,
              nicheSlug: nicheDef.slug,
              lifecycleStage: data.lifecycleStage,
              routingMode: 'sandbox',
            },
          });

          return { created: created!, domains: createdDomains };
        });

        deps.originCache.invalidate();
        return reply.code(201).send({
          ok: true,
          tenant: {
            ...formatTenantResponse(result.created),
            domains: result.domains.map(formatDomainResponse),
          },
        });
      } catch (err) {
        const pgErr = extractPgConstraint(err);
        if (pgErr.code === '23505') {
          return reply.code(409).send({
            ok: false,
            message:
              pgErr.constraint === 'tenant_domains_active_origin_uidx'
                ? 'One of the requested hostnames is already registered to another tenant.'
                : `Tenant '${data.slug}' already exists.`,
          });
        }
        throw err;
      }
    });

    admin.patch<{ Params: { slug: string } }>(
      '/v1/admin/tenants/:slug',
      { config: rateLimitConfig },
      async (request, reply) => {
        const slug = request.params.slug.trim().toLowerCase();
        const rawBody = request.body as Record<string, unknown> | undefined;
        if (rawBody && rawBody.routingMode === 'live') {
          return reply.code(400).send({
            ok: false,
            message:
              'Use POST /v1/admin/tenants/:slug/promote-live with a reason to promote a tenant to live mode.',
          });
        }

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

        const nextLifecycle = data.lifecycleStage ?? existing.lifecycleStage;
        let nextRouting = data.routingMode ?? existing.routingMode;

        // Enforce DB CHECK invariants explicitly with clear human errors
        if (nextLifecycle === 'archived') {
          nextRouting = 'disabled';
        } else if (nextLifecycle !== 'active' && nextRouting === 'live') {
          return reply.code(400).send({
            ok: false,
            message:
              'Cannot leave routingMode as live while moving lifecycleStage away from active. Set routingMode to sandbox or disabled.',
          });
        }

        const nextClerkOrgId =
          data.clerkOrgId !== undefined ? data.clerkOrgId : existing.clerkOrgId;
        if (
          nextClerkOrgId !== null &&
          !['onboarding', 'active', 'paused', 'archived'].includes(nextLifecycle)
        ) {
          return reply.code(400).send({
            ok: false,
            message:
              'clerkOrgId can only be linked once lifecycleStage is onboarding, active, paused, or archived.',
          });
        }

        try {
          const updated = await deps.db.transaction(async (tx) => {
            const [row] = await tx
              .update(tenants)
              .set({
                ...(data.displayName !== undefined ? { displayName: data.displayName } : {}),
                ...(data.referencePrefix !== undefined
                  ? { referencePrefix: data.referencePrefix }
                  : {}),
                ...(data.payloadProfile !== undefined
                  ? { payloadProfile: data.payloadProfile }
                  : {}),
                lifecycleStage: nextLifecycle,
                routingMode: nextRouting,
                ...(data.clerkOrgId !== undefined ? { clerkOrgId: data.clerkOrgId } : {}),
                ...(data.timezone !== undefined ? { timezone: data.timezone } : {}),
                ...(data.enabledModules !== undefined
                  ? { enabledModules: data.enabledModules }
                  : {}),
                ...(data.businessProfile !== undefined
                  ? { businessProfile: data.businessProfile }
                  : {}),
                ...(data.metadata !== undefined ? { metadata: data.metadata } : {}),
                version: existing.version + 1,
                updatedAt: new Date(),
              })
              .where(eq(tenants.id, existing.id))
              .returning();

            const changes: Record<string, unknown> = {};
            if (existing.lifecycleStage !== nextLifecycle) {
              changes.lifecycleStage = { from: existing.lifecycleStage, to: nextLifecycle };
            }
            if (existing.routingMode !== nextRouting) {
              changes.routingMode = { from: existing.routingMode, to: nextRouting };
            }
            if (existing.clerkOrgId !== nextClerkOrgId) {
              changes.clerkOrgId = { from: existing.clerkOrgId, to: nextClerkOrgId };
            }

            await recordAuditLog(tx, {
              ...actorContext(request),
              tenantId: existing.id,
              action: 'tenant.updated',
              targetType: 'tenant',
              targetId: existing.id,
              changes,
              reason: data.reason ?? null,
            });

            return row!;
          });

          deps.originCache.invalidate();
          return { ok: true, tenant: formatTenantResponse(updated) };
        } catch (err) {
          const pgErr = extractPgConstraint(err);
          if (pgErr.code === '23505' && pgErr.constraint === 'tenants_clerk_org_uidx') {
            return reply.code(409).send({
              ok: false,
              message: 'That Clerk organization ID is already linked to another tenant.',
            });
          }
          if (pgErr.code === '23514') {
            return reply.code(400).send({
              ok: false,
              message: 'Tenant update violates database lifecycle/routing safety constraints.',
            });
          }
          throw err;
        }
      },
    );

    // Explicit live promotion endpoint (prevents accidental PATCH go-live)
    admin.post<{ Params: { slug: string } }>(
      '/v1/admin/tenants/:slug/promote-live',
      { config: rateLimitConfig },
      async (request, reply) => {
        const slug = request.params.slug.trim().toLowerCase();
        const parsed = promoteLiveSchema.safeParse(request.body);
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

        if (!['onboarding', 'active', 'paused'].includes(existing.lifecycleStage)) {
          return reply.code(400).send({
            ok: false,
            message: `Cannot promote a tenant in '${existing.lifecycleStage}' stage to live. Move lifecycleStage to 'onboarding' first.`,
          });
        }

        const [verifiedLiveChannel] = await deps.db
          .select({ id: tenantChannels.id, destinationHint: tenantChannels.destinationHint })
          .from(tenantChannels)
          .where(
            and(
              eq(tenantChannels.tenantId, existing.id),
              eq(tenantChannels.environment, 'live'),
              eq(tenantChannels.isEnabled, true),
              isNotNull(tenantChannels.verifiedAt),
              isNull(tenantChannels.revokedAt),
            ),
          )
          .limit(1);

        if (!verifiedLiveChannel) {
          return reply.code(400).send({
            ok: false,
            message:
              'Cannot promote tenant to live without an active, verified live notification channel.',
          });
        }

        const now = new Date();
        const actor = actorContext(request);
        const updated = await deps.db.transaction(async (tx) => {
          const [row] = await tx
            .update(tenants)
            .set({
              lifecycleStage: 'active',
              routingMode: 'live',
              liveEnabledAt: now,
              liveEnabledBy: actor.actorId,
              version: existing.version + 1,
              updatedAt: now,
            })
            .where(eq(tenants.id, existing.id))
            .returning();

          await recordAuditLog(tx, {
            ...actor,
            tenantId: existing.id,
            action: 'tenant.promoted_live',
            targetType: 'tenant',
            targetId: existing.id,
            reason: parsed.data.reason,
            changes: {
              lifecycleStage: { from: existing.lifecycleStage, to: 'active' },
              routingMode: { from: existing.routingMode, to: 'live' },
              liveChannel: verifiedLiveChannel.destinationHint,
            },
          });

          return row!;
        });

        deps.originCache.invalidate();
        return { ok: true, tenant: formatTenantResponse(updated) };
      },
    );

    // Soft-archive tenant (preserves all leads, deliveries, and audit logs)
    admin.delete<{ Params: { slug: string } }>(
      '/v1/admin/tenants/:slug',
      { config: rateLimitConfig },
      async (request, reply) => {
        const slug = request.params.slug.trim().toLowerCase();
        const [existing] = await deps.db
          .select()
          .from(tenants)
          .where(eq(tenants.slug, slug))
          .limit(1);

        if (!existing) {
          return reply.code(404).send({ ok: false, message: `Tenant '${slug}' not found.` });
        }

        const now = new Date();
        const updated = await deps.db.transaction(async (tx) => {
          const [row] = await tx
            .update(tenants)
            .set({
              lifecycleStage: 'archived',
              routingMode: 'disabled',
              version: existing.version + 1,
              updatedAt: now,
            })
            .where(eq(tenants.id, existing.id))
            .returning();

          // Revoke active live channels automatically on archive
          await tx
            .update(tenantChannels)
            .set({ revokedAt: now, isEnabled: false, updatedAt: now })
            .where(
              and(
                eq(tenantChannels.tenantId, existing.id),
                eq(tenantChannels.environment, 'live'),
                isNull(tenantChannels.revokedAt),
              ),
            );

          await recordAuditLog(tx, {
            ...actorContext(request),
            tenantId: existing.id,
            action: 'tenant.archived',
            targetType: 'tenant',
            targetId: existing.id,
            changes: {
              lifecycleStage: { from: existing.lifecycleStage, to: 'archived' },
              routingMode: { from: existing.routingMode, to: 'disabled' },
            },
          });

          return row!;
        });

        deps.originCache.invalidate();
        return { ok: true, tenant: formatTenantResponse(updated) };
      },
    );

    // -----------------------------------------------------------------------
    // 3. Tenant Domains (Verified HTTPS Origins)
    // -----------------------------------------------------------------------
    admin.post<{ Params: { slug: string } }>(
      '/v1/admin/tenants/:slug/domains',
      { config: rateLimitConfig },
      async (request, reply) => {
        const slug = request.params.slug.trim().toLowerCase();
        const parsed = createDomainSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ ok: false, message: firstZodIssue(parsed.error) });
        }

        const [tenant] = await deps.db
          .select({ id: tenants.id })
          .from(tenants)
          .where(eq(tenants.slug, slug))
          .limit(1);

        if (!tenant) {
          return reply.code(404).send({ ok: false, message: `Tenant '${slug}' not found.` });
        }

        const { hostname, isPrimary } = parsed.data;
        const isPlatformHost = PLATFORM_HOST_REGEX.test(hostname);
        const kind = parsed.data.kind ?? (isPlatformHost ? 'platform_demo' : 'custom');

        if (kind === 'platform_demo' && !isPlatformHost) {
          return reply.code(400).send({
            ok: false,
            message: 'platform_demo domains must live under hwaqar.me or hwaqar.dev.',
          });
        }

        const now = new Date();
        const verificationToken =
          kind === 'custom' ? `hwaqar-verify=${crypto.randomBytes(18).toString('hex')}` : null;
        const verificationTokenHash = verificationToken
          ? crypto.createHash('sha256').update(verificationToken).digest('hex')
          : null;

        try {
          const created = await deps.db.transaction(async (tx) => {
            if (isPrimary) {
              await tx
                .update(tenantDomains)
                .set({ isPrimary: false, updatedAt: now })
                .where(
                  and(
                    eq(tenantDomains.tenantId, tenant.id),
                    eq(tenantDomains.isPrimary, true),
                    ne(tenantDomains.status, 'revoked'),
                  ),
                );
            }

            const [row] = await tx
              .insert(tenantDomains)
              .values({
                tenantId: tenant.id,
                hostname,
                origin: `https://${hostname}`,
                kind,
                status: kind === 'platform_demo' ? 'verified' : 'pending',
                isPrimary,
                verificationTokenHash,
                verifiedAt: kind === 'platform_demo' ? now : null,
              })
              .returning();

            await recordAuditLog(tx, {
              ...actorContext(request),
              tenantId: tenant.id,
              action: 'domain.created',
              targetType: 'tenant_domain',
              targetId: row!.id,
              changes: { hostname, kind, status: row!.status, isPrimary },
            });

            return row!;
          });

          deps.originCache.invalidate();
          return reply.code(201).send({
            ok: true,
            domain: formatDomainResponse(created),
            ...(verificationToken
              ? {
                  dnsVerification: {
                    recordType: 'TXT',
                    recordName: `_hwaqar-verify.${hostname}`,
                    recordValue: verificationToken,
                  },
                }
              : {}),
          });
        } catch (err) {
          const pgErr = extractPgConstraint(err);
          if (pgErr.code === '23505' && pgErr.constraint === 'tenant_domains_active_origin_uidx') {
            return reply.code(409).send({
              ok: false,
              message: `Origin 'https://${hostname}' is already registered.`,
            });
          }
          throw err;
        }
      },
    );

    admin.patch<{ Params: { slug: string; domainId: string } }>(
      '/v1/admin/tenants/:slug/domains/:domainId',
      { config: rateLimitConfig },
      async (request, reply) => {
        const slug = request.params.slug.trim().toLowerCase();
        const domainId = request.params.domainId.trim();
        if (!UUID_REGEX.test(domainId)) {
          return reply.code(400).send({ ok: false, message: 'Invalid domainId UUID.' });
        }

        const parsed = patchDomainSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ ok: false, message: firstZodIssue(parsed.error) });
        }

        const [tenant] = await deps.db
          .select({ id: tenants.id })
          .from(tenants)
          .where(eq(tenants.slug, slug))
          .limit(1);
        if (!tenant) {
          return reply.code(404).send({ ok: false, message: `Tenant '${slug}' not found.` });
        }

        const [existing] = await deps.db
          .select()
          .from(tenantDomains)
          .where(and(eq(tenantDomains.id, domainId), eq(tenantDomains.tenantId, tenant.id)))
          .limit(1);
        if (!existing) {
          return reply.code(404).send({ ok: false, message: 'Domain not found for this tenant.' });
        }

        const now = new Date();
        const nextStatus = parsed.data.status ?? existing.status;
        const nextIsPrimary =
          nextStatus === 'revoked' ? false : (parsed.data.isPrimary ?? existing.isPrimary);

        const updated = await deps.db.transaction(async (tx) => {
          if (nextIsPrimary && !existing.isPrimary) {
            await tx
              .update(tenantDomains)
              .set({ isPrimary: false, updatedAt: now })
              .where(
                and(
                  eq(tenantDomains.tenantId, tenant.id),
                  eq(tenantDomains.isPrimary, true),
                  ne(tenantDomains.status, 'revoked'),
                ),
              );
          }

          const [row] = await tx
            .update(tenantDomains)
            .set({
              status: nextStatus,
              isPrimary: nextIsPrimary,
              verifiedAt:
                nextStatus === 'verified' ? (existing.verifiedAt ?? now) : existing.verifiedAt,
              revokedAt: nextStatus === 'revoked' ? now : existing.revokedAt,
              updatedAt: now,
            })
            .where(eq(tenantDomains.id, existing.id))
            .returning();

          await recordAuditLog(tx, {
            ...actorContext(request),
            tenantId: tenant.id,
            action:
              nextStatus === 'verified' && existing.status !== 'verified'
                ? 'domain.verified'
                : nextStatus === 'revoked' && existing.status !== 'revoked'
                  ? 'domain.revoked'
                  : 'domain.updated',
            targetType: 'tenant_domain',
            targetId: existing.id,
            reason: parsed.data.reason ?? null,
            changes: {
              hostname: existing.hostname,
              status: { from: existing.status, to: nextStatus },
              isPrimary: { from: existing.isPrimary, to: nextIsPrimary },
            },
          });

          return row!;
        });

        deps.originCache.invalidate();
        return { ok: true, domain: formatDomainResponse(updated) };
      },
    );

    // -----------------------------------------------------------------------
    // 4. Tenant Channels (AES-256-GCM Encrypted, Write-Only Secrets)
    // -----------------------------------------------------------------------
    admin.post<{ Params: { slug: string } }>(
      '/v1/admin/tenants/:slug/channels',
      { config: rateLimitConfig },
      async (request, reply) => {
        const slug = request.params.slug.trim().toLowerCase();
        const parsed = createChannelSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ ok: false, message: firstZodIssue(parsed.error) });
        }

        const [tenant] = await deps.db
          .select({ id: tenants.id, lifecycleStage: tenants.lifecycleStage })
          .from(tenants)
          .where(eq(tenants.slug, slug))
          .limit(1);

        if (!tenant) {
          return reply.code(404).send({ ok: false, message: `Tenant '${slug}' not found.` });
        }

        if (
          parsed.data.environment === 'live' &&
          !['onboarding', 'active', 'paused'].includes(tenant.lifecycleStage)
        ) {
          return reply.code(400).send({
            ok: false,
            message:
              'Live channels can only be registered once tenant lifecycleStage is onboarding, active, or paused.',
          });
        }

        const webhook = parseDiscordWebhookUrl(parsed.data.webhookUrl);
        if (!webhook) {
          return reply.code(400).send({
            ok: false,
            message:
              'webhookUrl must be a valid https://discord.com/api/webhooks/<id>/<token> URL.',
          });
        }

        const channelId = crypto.randomUUID();
        const encrypted = encryptChannelSecret(
          webhook.url,
          {
            tenantId: tenant.id,
            channelId,
            environment: parsed.data.environment,
            provider: parsed.data.provider,
          },
          deps.env.secretsKeyring,
        );

        const now = new Date();
        try {
          const created = await deps.db.transaction(async (tx) => {
            const [row] = await tx
              .insert(tenantChannels)
              .values({
                id: channelId,
                tenantId: tenant.id,
                environment: parsed.data.environment,
                provider: parsed.data.provider,
                label: parsed.data.label,
                destinationHint: webhook.maskedLabel,
                providerResourceId: webhook.webhookId,
                secretCiphertext: encrypted.ciphertext,
                secretNonce: encrypted.nonce,
                secretAuthTag: encrypted.authTag,
                secretKeyVersion: encrypted.keyVersion,
                settings: parsed.data.settings,
                isEnabled: true,
                verifiedAt: parsed.data.autoVerify ? now : null,
              })
              .returning();

            await recordAuditLog(tx, {
              ...actorContext(request),
              tenantId: tenant.id,
              action: 'channel.created',
              targetType: 'tenant_channel',
              targetId: channelId,
              changes: {
                environment: parsed.data.environment,
                provider: parsed.data.provider,
                destinationHint: webhook.maskedLabel,
                autoVerify: parsed.data.autoVerify,
              },
            });

            return row!;
          });

          return reply.code(201).send({ ok: true, channel: formatChannelResponse(created) });
        } catch (err) {
          const pgErr = extractPgConstraint(err);
          if (pgErr.code === '23505') {
            return reply.code(409).send({
              ok: false,
              message:
                pgErr.constraint === 'tenant_channels_active_resource_uidx'
                  ? 'This Discord webhook is already registered to an active channel.'
                  : 'An active channel already exists for this tenant, environment, and provider. Revoke it first.',
            });
          }
          throw err;
        }
      },
    );

    admin.patch<{ Params: { slug: string; channelId: string } }>(
      '/v1/admin/tenants/:slug/channels/:channelId',
      { config: rateLimitConfig },
      async (request, reply) => {
        const slug = request.params.slug.trim().toLowerCase();
        const channelId = request.params.channelId.trim();
        if (!UUID_REGEX.test(channelId)) {
          return reply.code(400).send({ ok: false, message: 'Invalid channelId UUID.' });
        }

        const parsed = patchChannelSchema.safeParse(request.body);
        if (!parsed.success) {
          return reply.code(400).send({ ok: false, message: firstZodIssue(parsed.error) });
        }

        const [tenant] = await deps.db
          .select({ id: tenants.id })
          .from(tenants)
          .where(eq(tenants.slug, slug))
          .limit(1);
        if (!tenant) {
          return reply.code(404).send({ ok: false, message: `Tenant '${slug}' not found.` });
        }

        const [existing] = await deps.db
          .select()
          .from(tenantChannels)
          .where(and(eq(tenantChannels.id, channelId), eq(tenantChannels.tenantId, tenant.id)))
          .limit(1);
        if (!existing) {
          return reply.code(404).send({ ok: false, message: 'Channel not found for this tenant.' });
        }

        const now = new Date();
        const isRevoking = parsed.data.revoked === true;
        const isVerifying = parsed.data.verified === true;

        const updated = await deps.db.transaction(async (tx) => {
          const [row] = await tx
            .update(tenantChannels)
            .set({
              ...(parsed.data.label !== undefined ? { label: parsed.data.label } : {}),
              isEnabled: isRevoking ? false : (parsed.data.isEnabled ?? existing.isEnabled),
              verifiedAt: isVerifying ? (existing.verifiedAt ?? now) : existing.verifiedAt,
              revokedAt: isRevoking ? (existing.revokedAt ?? now) : existing.revokedAt,
              updatedAt: now,
            })
            .where(eq(tenantChannels.id, existing.id))
            .returning();

          await recordAuditLog(tx, {
            ...actorContext(request),
            tenantId: tenant.id,
            action: isRevoking
              ? 'channel.revoked'
              : isVerifying
                ? 'channel.verified'
                : 'channel.updated',
            targetType: 'tenant_channel',
            targetId: existing.id,
            reason: parsed.data.reason ?? null,
            changes: {
              destinationHint: existing.destinationHint,
              isEnabled: row!.isEnabled,
              verified: Boolean(row!.verifiedAt),
              revoked: Boolean(row!.revokedAt),
            },
          });

          return row!;
        });

        return { ok: true, channel: formatChannelResponse(updated) };
      },
    );

    // -----------------------------------------------------------------------
    // 5. Audit Logs
    // -----------------------------------------------------------------------
    admin.get('/v1/admin/audit-logs', { config: rateLimitConfig }, async (request, reply) => {
      const query = listAuditLogsQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply.code(400).send({ ok: false, message: firstZodIssue(query.error) });
      }

      const conditions: SQL[] = [];
      if (query.data.siteSlug) {
        const [tenant] = await deps.db
          .select({ id: tenants.id })
          .from(tenants)
          .where(eq(tenants.slug, query.data.siteSlug))
          .limit(1);
        if (!tenant) {
          return { ok: true, auditLogs: [] };
        }
        conditions.push(eq(auditLogs.tenantId, tenant.id));
      }
      if (query.data.action) {
        conditions.push(eq(auditLogs.action, query.data.action));
      }

      const rows = await deps.db
        .select()
        .from(auditLogs)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(auditLogs.occurredAt), desc(auditLogs.id))
        .limit(query.data.limit);

      return {
        ok: true,
        auditLogs: rows.map((row) => ({
          id: row.id.toString(),
          occurredAt: row.occurredAt.toISOString(),
          actorType: row.actorType,
          actorId: row.actorId,
          tenantId: row.tenantId,
          action: row.action,
          targetType: row.targetType,
          targetId: row.targetId,
          changes: row.changes,
          reason: row.reason,
          requestId: row.requestId,
        })),
      };
    });

    // -----------------------------------------------------------------------
    // 6. Leads Inspection & Replay
    // -----------------------------------------------------------------------
    admin.get('/v1/admin/leads', { config: rateLimitConfig }, async (request, reply) => {
      const query = listLeadsQuerySchema.safeParse(request.query);
      if (!query.success) {
        return reply.code(400).send({ ok: false, message: firstZodIssue(query.error) });
      }

      const { nicheSlug, niche, siteSlug, status, q, from, to, limit, cursor } = query.data;
      const conditions: SQL[] = [];

      const nicheFilter = nicheSlug ?? niche;
      if (nicheFilter) conditions.push(eq(leads.nicheSlug, nicheFilter));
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
          nicheSlug: leads.nicheSlug,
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
          .select({
            id: tenants.id,
            routingMode: tenants.routingMode,
            lifecycleStage: tenants.lifecycleStage,
          })
          .from(tenants)
          .where(eq(tenants.id, lead.tenantId))
          .limit(1);

        if (!tenant) {
          return reply.code(404).send({ ok: false, message: 'Associated tenant not found.' });
        }

        if (tenant.routingMode === 'disabled' || tenant.lifecycleStage === 'archived') {
          return reply.code(400).send({
            ok: false,
            message: 'Cannot replay notifications for a disabled or archived tenant.',
          });
        }

        const deliveries = await deps.dispatcher.replay(lead, {
          forceSandbox: parsed.data?.forceSandbox ?? false,
        });

        await recordAuditLog(deps.db, {
          ...actorContext(request),
          tenantId: tenant.id,
          action: 'lead.notifications.replayed',
          targetType: 'lead',
          targetId: lead.id,
          changes: {
            referenceId: lead.referenceId,
            forceSandbox: parsed.data?.forceSandbox ?? false,
            deliveryCount: deliveries.length,
          },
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
