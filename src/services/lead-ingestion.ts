import { and, eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { AppDatabase } from '../db/client.js';
import { leads, tenants } from '../db/schema.js';
import { computeIdempotencyKey, generateReferenceId, hashClientIp } from '../lib/reference-id.js';
import { getNiche, getNicheByHost, resolvePayloadProfileForTenant } from '../niches/registry.js';
import type { NotificationDispatcher } from './notification-dispatcher.js';

export interface IngestLeadInput {
  rawBody: unknown;
  explicitNiche?: string;
  hostHeader?: string;
  clientIp?: string;
  userAgent?: string;
  now?: Date;
}

export type IngestLeadResult =
  | {
      ok: true;
      statusCode: 200 | 201;
      referenceId: string;
      deduplicated: boolean;
      honeypotDropped: boolean;
    }
  | {
      ok: false;
      statusCode: 400 | 403 | 404 | 500;
      message: string;
    };

interface PgConstraintError {
  code?: string;
  constraint?: string;
}

function extractPgError(err: unknown): PgConstraintError {
  if (!err || typeof err !== 'object') return {};
  const direct = err as PgConstraintError & { cause?: unknown };
  if (typeof direct.code === 'string') {
    return { code: direct.code, constraint: direct.constraint };
  }
  if (direct.cause && typeof direct.cause === 'object') {
    const cause = direct.cause as PgConstraintError;
    if (typeof cause.code === 'string') {
      return { code: cause.code, constraint: cause.constraint };
    }
  }
  return {};
}

export class LeadIngestionService {
  constructor(
    private readonly db: AppDatabase,
    private readonly dispatcher: NotificationDispatcher,
    private readonly logger: FastifyBaseLogger,
    private readonly ipHashSalt: string,
  ) {}

  async ingest(input: IngestLeadInput): Promise<IngestLeadResult> {
    const now = input.now ?? new Date();

    if (!input.rawBody || typeof input.rawBody !== 'object' || Array.isArray(input.rawBody)) {
      return {
        ok: false,
        statusCode: 400,
        message: 'Request body must be a valid JSON object.',
      };
    }

    const bodyRecord = input.rawBody as Record<string, unknown>;
    const rawSlug =
      typeof bodyRecord.siteSlug === 'string' ? bodyRecord.siteSlug.trim().toLowerCase() : '';
    if (rawSlug.length === 0) {
      return {
        ok: false,
        statusCode: 400,
        message: 'Site identifier (siteSlug) is required.',
      };
    }

    // Validate explicit niche route param & host-bound niche domain (if any)
    const explicitNicheSlug = input.explicitNiche?.trim().toLowerCase();
    if (explicitNicheSlug && !getNiche(explicitNicheSlug)) {
      return {
        ok: false,
        statusCode: 404,
        message: 'Unknown niche endpoint.',
      };
    }

    const hostNiche = getNicheByHost(input.hostHeader);
    if (explicitNicheSlug && hostNiche && hostNiche.slug !== explicitNicheSlug) {
      return {
        ok: false,
        statusCode: 400,
        message: 'Requested niche does not match this API domain.',
      };
    }

    const [tenant] = await this.db
      .select({
        id: tenants.id,
        slug: tenants.slug,
        niche: tenants.niche,
        displayName: tenants.displayName,
        payloadProfile: tenants.payloadProfile,
        referencePrefix: tenants.referencePrefix,
        routingMode: tenants.routingMode,
        allowedOrigins: tenants.allowedOrigins,
        notificationConfig: tenants.notificationConfig,
        createdAt: tenants.createdAt,
        updatedAt: tenants.updatedAt,
      })
      .from(tenants)
      .where(eq(tenants.slug, rawSlug))
      .limit(1);

    if (!tenant) {
      return {
        ok: false,
        statusCode: 404,
        message: 'Unknown site configuration.',
      };
    }

    const requiredNiche = explicitNicheSlug ?? hostNiche?.slug;
    if (requiredNiche && tenant.niche !== requiredNiche) {
      return {
        ok: false,
        statusCode: 400,
        message: 'Site does not belong to this niche.',
      };
    }

    if (tenant.routingMode === 'disabled') {
      return {
        ok: false,
        statusCode: 403,
        message:
          'This quote request form is temporarily unavailable. Please contact the shop directly.',
      };
    }

    const clientIpHash = hashClientIp(input.clientIp, this.ipHashSalt);

    // Silent honeypot drop: return plausible 200 OK with synthetic bare ref ID,
    // skip DB insert, and never fire Discord notifications.
    const rawHoneypot = bodyRecord.honeypot;
    if (typeof rawHoneypot === 'string' && rawHoneypot.trim().length > 0) {
      this.logger.info(
        { siteSlug: tenant.slug, niche: tenant.niche, clientIpHash },
        'lead.honeypot_dropped',
      );
      return {
        ok: true,
        statusCode: 200,
        referenceId: generateReferenceId(tenant.referencePrefix, now),
        deduplicated: false,
        honeypotDropped: true,
      };
    }

    const profile = resolvePayloadProfileForTenant(tenant.niche, tenant.payloadProfile);
    if (!profile) {
      this.logger.error(
        { siteSlug: tenant.slug, payloadProfile: tenant.payloadProfile },
        'No payload validation profile registered for tenant',
      );
      return {
        ok: false,
        statusCode: 500,
        message: 'Lead form configuration error. Please try again later.',
      };
    }

    const parsed = profile.parse(input.rawBody);
    if (!parsed.ok) {
      return {
        ok: false,
        statusCode: 400,
        message: parsed.message,
      };
    }

    const leadData = parsed.data;
    const idempotencyKey = computeIdempotencyKey({
      siteSlug: tenant.slug,
      customerName: leadData.customer.name,
      customerContact: leadData.customer.contact,
      details: leadData.details,
      now,
    });

    const sanitizedRawPayload: Record<string, unknown> = { ...bodyRecord };
    delete sanitizedRawPayload.honeypot;

    const maxRefAttempts = 3;
    for (let attempt = 1; attempt <= maxRefAttempts; attempt += 1) {
      const referenceId = generateReferenceId(tenant.referencePrefix, now);
      try {
        const [inserted] = await this.db
          .insert(leads)
          .values({
            tenantId: tenant.id,
            niche: tenant.niche,
            siteSlug: tenant.slug,
            referenceId,
            status: 'new',
            routingModeAtCapture: tenant.routingMode,
            customerName: leadData.customer.name,
            customerContact: leadData.customer.contact,
            customerEmail: leadData.customer.email,
            sourceUrl: leadData.sourceUrl,
            notes: leadData.notes,
            submittedAt: leadData.submittedAt,
            idempotencyKey,
            details: leadData.details,
            rawPayload: sanitizedRawPayload,
            clientIpHash,
            userAgent: input.userAgent?.slice(0, 500) ?? null,
          })
          .returning();

        // Dispatch asynchronously after Postgres commit so user never waits on Discord
        this.dispatcher.enqueue(inserted!, tenant);

        this.logger.info(
          {
            leadId: inserted!.id,
            referenceId: inserted!.referenceId,
            siteSlug: tenant.slug,
            niche: tenant.niche,
            routingMode: tenant.routingMode,
          },
          'lead.captured',
        );

        return {
          ok: true,
          statusCode: 201,
          referenceId: inserted!.referenceId,
          deduplicated: false,
          honeypotDropped: false,
        };
      } catch (err) {
        const pgErr = extractPgError(err);

        if (pgErr.code === '23505' && pgErr.constraint === 'leads_tenant_idempotency_uidx') {
          const [existing] = await this.db
            .select({ referenceId: leads.referenceId })
            .from(leads)
            .where(and(eq(leads.tenantId, tenant.id), eq(leads.idempotencyKey, idempotencyKey)))
            .limit(1);

          if (existing) {
            this.logger.info(
              {
                referenceId: existing.referenceId,
                siteSlug: tenant.slug,
                niche: tenant.niche,
              },
              'lead.deduplicated',
            );
            return {
              ok: true,
              statusCode: 200,
              referenceId: existing.referenceId,
              deduplicated: true,
              honeypotDropped: false,
            };
          }
        }

        if (
          pgErr.code === '23505' &&
          pgErr.constraint === 'leads_reference_id_uidx' &&
          attempt < maxRefAttempts
        ) {
          continue;
        }

        throw err;
      }
    }

    return {
      ok: false,
      statusCode: 500,
      message: 'Could not generate a unique reference ID. Please try again.',
    };
  }
}
