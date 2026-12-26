import crypto from 'node:crypto';
import { and, asc, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { FastifyInstance, RouteShorthandOptions } from 'fastify';
import type { AppDatabase } from '../../db/client.js';
import {
  notificationOutbox,
  siteOrigins,
  sites,
  submissions,
  testRecipients,
  type NotificationOutboxRow,
  type SiteOriginRow,
  type SiteRow,
} from '../../db/schema.js';
import { createAdminAuthPreHandler } from '../../lib/admin-auth.js';
import type { OriginRegistry } from '../../lib/cors.js';
import type { AppEnv } from '../../lib/env.js';
import {
  createOriginBodySchema,
  createSiteBodySchema,
  deadLetterQuerySchema,
  formatAdminValidationError,
  originIdParamsSchema,
  outboxIdParamsSchema,
  patchSiteBodySchema,
  siteSlugParamsSchema,
  type AdminOutboxItemDto,
  type AdminSiteDto,
  type AdminSiteOriginDto,
  type AdminSiteOriginSummary,
} from './schemas.js';

export interface AdminRoutesDeps {
  db: AppDatabase;
  env: Pick<
    AppEnv,
    'adminApiKey' | 'allowLiveDelivery' | 'rateLimitAdminMax' | 'rateLimitWindowMs'
  >;
  originRegistry: OriginRegistry;
  now?: () => Date;
  onOutboxRetry?: () => void;
}

export interface PgErrorInfo {
  code: string;
  constraint?: string;
}

export interface MappedHttpError {
  statusCode: number;
  message: string;
}

const PG_SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;

export function extractPgError(err: unknown): PgErrorInfo | null {
  let current: unknown = err;
  for (let depth = 0; depth < 6 && current !== null && typeof current === 'object'; depth += 1) {
    const record = current as Record<string, unknown>;
    if (typeof record.code === 'string' && PG_SQLSTATE_PATTERN.test(record.code)) {
      return {
        code: record.code,
        constraint: typeof record.constraint === 'string' ? record.constraint : undefined,
      };
    }
    current = record.cause;
  }
  return null;
}

export function mapPostgresError(err: unknown): MappedHttpError | null {
  const pgError = extractPgError(err);
  if (!pgError) return null;

  switch (pgError.code) {
    case '23505': {
      switch (pgError.constraint) {
        case 'sites_slug_uidx':
          return { statusCode: 409, message: 'A site with this slug already exists.' };
        case 'sites_reference_prefix_uidx':
          return { statusCode: 409, message: 'A site with this reference prefix already exists.' };
        case 'site_origins_origin_uidx':
          return { statusCode: 409, message: 'Origin is already registered.' };
        case 'notification_outbox_submission_recipient_uidx':
          return {
            statusCode: 409,
            message: 'A notification for this submission and recipient already exists.',
          };
        default:
          return { statusCode: 409, message: 'Resource already exists.' };
      }
    }
    case '23514':
      return { statusCode: 400, message: 'Request violates data validation constraints.' };
    case '22P02':
      return { statusCode: 400, message: 'Invalid identifier or field format.' };
    case '23503':
      return { statusCode: 409, message: 'Operation conflicts with referenced records.' };
    default:
      return null;
  }
}

function serializeOriginSummary(row: SiteOriginRow): AdminSiteOriginSummary {
  return {
    id: row.id,
    origin: row.origin,
    createdAt: row.createdAt.toISOString(),
  };
}

function serializeOrigin(row: SiteOriginRow): AdminSiteOriginDto {
  return {
    id: row.id,
    siteId: row.siteId,
    origin: row.origin,
    createdAt: row.createdAt.toISOString(),
  };
}

function serializeSite(
  row: SiteRow,
  origins: AdminSiteOriginSummary[],
  activeTestRecipientCount: number,
): AdminSiteDto {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    mode: row.mode,
    timezone: row.timezone,
    referencePrefix: row.referencePrefix,
    notificationEmail: row.notificationEmail,
    enabledModules: [...row.enabledModules],
    demoEmailDailyLimit: row.demoEmailDailyLimit,
    liveEnabledAt: row.liveEnabledAt ? row.liveEnabledAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    origins,
    activeTestRecipientCount,
  };
}

function extractReferenceIdFromPayload(
  payload: Record<string, unknown> | null | undefined,
): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const candidate = payload.referenceId;
  return typeof candidate === 'string' ? candidate : null;
}

function serializeOutboxItem(
  row: Pick<
    NotificationOutboxRow,
    | 'id'
    | 'siteId'
    | 'submissionId'
    | 'deliveryMode'
    | 'recipientEmail'
    | 'provider'
    | 'status'
    | 'attempts'
    | 'maxAttempts'
    | 'lastError'
    | 'createdAt'
    | 'updatedAt'
  >,
  siteSlug: string,
  referenceId: string | null,
): AdminOutboxItemDto {
  return {
    id: row.id,
    siteId: row.siteId,
    siteSlug,
    submissionId: row.submissionId,
    referenceId,
    deliveryMode: row.deliveryMode,
    recipientEmail: row.recipientEmail,
    provider: row.provider,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    lastError: row.lastError,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

type DbExecutor = Pick<AppDatabase, 'select'>;

function extractRows(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) {
    return result as Record<string, unknown>[];
  }
  if (result !== null && typeof result === 'object' && 'rows' in result) {
    const rows = (result as { rows?: unknown }).rows;
    if (Array.isArray(rows)) {
      return rows as Record<string, unknown>[];
    }
  }
  return [];
}

async function countActiveTestRecipientsForSite(db: DbExecutor, siteId: string): Promise<number> {
  const [row] = await db
    .select({
      activeCount: sql<number>`count(*)::int`,
    })
    .from(testRecipients)
    .where(
      and(
        eq(testRecipients.siteId, siteId),
        isNull(testRecipients.revokedAt),
        or(isNull(testRecipients.expiresAt), gt(testRecipients.expiresAt, sql`now()`)),
      ),
    );
  return row?.activeCount ?? 0;
}

async function listOriginsForSite(db: DbExecutor, siteId: string): Promise<SiteOriginRow[]> {
  return db
    .select()
    .from(siteOrigins)
    .where(eq(siteOrigins.siteId, siteId))
    .orderBy(asc(siteOrigins.createdAt), asc(siteOrigins.origin));
}

export function registerAdminRoutes(app: FastifyInstance, deps: AdminRoutesDeps): void {
  const { db, env, originRegistry, onOutboxRetry } = deps;
  const requireAdminAuth = createAdminAuthPreHandler(env.adminApiKey);

  const adminRouteOptions = (): RouteShorthandOptions => ({
    config: {
      rateLimit: {
        max: env.rateLimitAdminMax,
        timeWindow: env.rateLimitWindowMs,
      },
    },
    preHandler: requireAdminAuth,
  });

  // GET /v1/admin/sites
  app.get('/sites', adminRouteOptions(), async () => {
    const [siteRows, originRows, recipientCountRows] = await Promise.all([
      db.select().from(sites).orderBy(desc(sites.createdAt), asc(sites.slug)),
      db.select().from(siteOrigins).orderBy(asc(siteOrigins.createdAt), asc(siteOrigins.origin)),
      db
        .select({
          siteId: testRecipients.siteId,
          activeCount: sql<number>`count(*)::int`,
        })
        .from(testRecipients)
        .where(
          and(
            isNull(testRecipients.revokedAt),
            or(isNull(testRecipients.expiresAt), gt(testRecipients.expiresAt, sql`now()`)),
          ),
        )
        .groupBy(testRecipients.siteId),
    ]);

    const originsBySiteId = new Map<string, AdminSiteOriginSummary[]>();
    for (const originRow of originRows) {
      const list = originsBySiteId.get(originRow.siteId);
      const summary = serializeOriginSummary(originRow);
      if (list) {
        list.push(summary);
      } else {
        originsBySiteId.set(originRow.siteId, [summary]);
      }
    }

    const activeCountBySiteId = new Map<string, number>();
    for (const countRow of recipientCountRows) {
      activeCountBySiteId.set(countRow.siteId, countRow.activeCount);
    }

    return {
      ok: true,
      sites: siteRows.map((siteRow) =>
        serializeSite(
          siteRow,
          originsBySiteId.get(siteRow.id) ?? [],
          activeCountBySiteId.get(siteRow.id) ?? 0,
        ),
      ),
    };
  });

  // GET /v1/admin/sites/:slug
  app.get('/sites/:slug', adminRouteOptions(), async (request, reply) => {
    const params = siteSlugParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({
        ok: false,
        message: formatAdminValidationError(params.error),
      });
    }

    const [siteRow] = await db.select().from(sites).where(eq(sites.slug, params.data.slug));
    if (!siteRow) {
      return reply.code(404).send({
        ok: false,
        message: 'Site not found.',
      });
    }

    const [originRows, activeTestRecipientCount] = await Promise.all([
      listOriginsForSite(db, siteRow.id),
      countActiveTestRecipientsForSite(db, siteRow.id),
    ]);

    return {
      ok: true,
      site: serializeSite(
        siteRow,
        originRows.map(serializeOriginSummary),
        activeTestRecipientCount,
      ),
    };
  });

  // POST /v1/admin/sites
  app.post('/sites', adminRouteOptions(), async (request, reply) => {
    const parsed = createSiteBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        ok: false,
        message: formatAdminValidationError(parsed.error),
      });
    }

    const data = parsed.data;
    const [inserted] = await db
      .insert(sites)
      .values({
        slug: data.slug,
        name: data.name,
        mode: 'demo',
        timezone: data.timezone,
        referencePrefix: data.referencePrefix,
        notificationEmail: data.notificationEmail,
        demoEmailDailyLimit: data.demoEmailDailyLimit,
        enabledModules: data.enabledModules,
        liveEnabledAt: null,
      })
      .returning();

    if (!inserted) {
      throw new Error('Site insert returned no row.');
    }

    return reply.code(201).send({
      ok: true,
      site: serializeSite(inserted, [], 0),
    });
  });

  // PATCH /v1/admin/sites/:slug
  app.patch('/sites/:slug', adminRouteOptions(), async (request, reply) => {
    const params = siteSlugParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({
        ok: false,
        message: formatAdminValidationError(params.error),
      });
    }

    const parsed = patchSiteBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        ok: false,
        message: formatAdminValidationError(parsed.error),
      });
    }

    const patch = parsed.data;

    const txResult = await db.transaction(async (tx) => {
      const nowDate = deps.now ? deps.now() : new Date();
      const nowExpr = deps.now ? sql`CAST(${nowDate.toISOString()} AS timestamptz)` : sql`now()`;

      const [existing] = await tx
        .select()
        .from(sites)
        .where(eq(sites.slug, params.data.slug))
        .for('update');

      if (!existing) {
        return { kind: 'not_found' as const };
      }

      if (existing.mode === 'live' && patch.notificationEmail === null) {
        return {
          kind: 'bad_request' as const,
          message: 'Cannot clear notificationEmail while site is in live mode.',
        };
      }

      const updateValues: {
        name?: string;
        timezone?: string;
        notificationEmail?: string | null;
        demoEmailDailyLimit?: number;
        enabledModules?: string[];
        mode?: 'demo' | 'disabled';
        updatedAt: Date;
      } = {
        updatedAt: nowDate,
      };

      if (patch.name !== undefined) updateValues.name = patch.name;
      if (patch.timezone !== undefined) updateValues.timezone = patch.timezone;
      if (patch.notificationEmail !== undefined) {
        updateValues.notificationEmail = patch.notificationEmail;
      }
      if (patch.demoEmailDailyLimit !== undefined) {
        updateValues.demoEmailDailyLimit = patch.demoEmailDailyLimit;
      }
      if (patch.enabledModules !== undefined) updateValues.enabledModules = patch.enabledModules;
      if (patch.mode !== undefined) updateValues.mode = patch.mode;

      const [updated] = await tx
        .update(sites)
        .set(updateValues)
        .where(eq(sites.id, existing.id))
        .returning();

      if (!updated) {
        throw new Error('Site update returned no row.');
      }

      let retargetedPendingCount = 0;
      if (
        env.allowLiveDelivery &&
        updated.mode === 'live' &&
        updated.notificationEmail !== null &&
        updated.notificationEmail !== existing.notificationEmail
      ) {
        const newEmail = updated.notificationEmail;
        const retargetResult = await tx.execute(sql`
          WITH candidates AS (
            SELECT
              o.id,
              ROW_NUMBER() OVER (PARTITION BY o.submission_id ORDER BY o.created_at ASC, o.id ASC) AS rn
            FROM notification_outbox AS o
            WHERE o.site_id = CAST(${updated.id} AS uuid)
              AND o.delivery_mode = 'live'
              AND o.status = 'pending'
              AND o.recipient_email <> ${newEmail}
              AND NOT EXISTS (
                SELECT 1
                FROM notification_outbox AS conflict_row
                WHERE conflict_row.submission_id = o.submission_id
                  AND conflict_row.recipient_email = ${newEmail}
              )
          ),
          locked AS (
            SELECT o.id
            FROM notification_outbox AS o
            INNER JOIN candidates AS c ON c.id = o.id
            WHERE c.rn = 1
              AND o.status = 'pending'
            ORDER BY o.id ASC
            FOR UPDATE OF o SKIP LOCKED
          )
          UPDATE notification_outbox AS target
          SET
            recipient_email = ${newEmail},
            payload = jsonb_set(
              target.payload,
              '{resendIdempotencyKey}',
              to_jsonb(gen_random_uuid()::text),
              true
            ),
            attempts = 0,
            next_attempt_at = ${nowExpr},
            last_error = NULL,
            updated_at = ${nowExpr}
          FROM locked
          WHERE target.id = locked.id
            AND target.status = 'pending'
          RETURNING target.id
        `);
        retargetedPendingCount = extractRows(retargetResult).length;

        // If a pending live row could not be updated in place because a cancelled tombstone
        // already exists for (submission_id, newEmail), wake it immediately so the worker can
        // atomically reactivate the cancelled target row without waiting on old backoff.
        const wokenBlockedResult = await tx.execute(sql`
          WITH blocked_by_cancelled AS (
            SELECT o.id
            FROM notification_outbox AS o
            WHERE o.site_id = CAST(${updated.id} AS uuid)
              AND o.delivery_mode = 'live'
              AND o.status = 'pending'
              AND o.recipient_email <> ${newEmail}
              AND EXISTS (
                SELECT 1
                FROM notification_outbox AS existing_target
                WHERE existing_target.submission_id = o.submission_id
                  AND existing_target.recipient_email = ${newEmail}
                  AND existing_target.status = 'cancelled'
              )
            ORDER BY o.id ASC
            FOR UPDATE OF o SKIP LOCKED
          )
          UPDATE notification_outbox AS target
          SET
            next_attempt_at = LEAST(target.next_attempt_at, ${nowExpr}),
            updated_at = ${nowExpr}
          FROM blocked_by_cancelled
          WHERE target.id = blocked_by_cancelled.id
            AND target.status = 'pending'
          RETURNING target.id
        `);
        retargetedPendingCount += extractRows(wokenBlockedResult).length;
      }

      const [originRows, activeTestRecipientCount] = await Promise.all([
        listOriginsForSite(tx, updated.id),
        countActiveTestRecipientsForSite(tx, updated.id),
      ]);

      return {
        kind: 'ok' as const,
        retargetedPendingCount,
        site: serializeSite(
          updated,
          originRows.map(serializeOriginSummary),
          activeTestRecipientCount,
        ),
      };
    });

    if (txResult.kind === 'not_found') {
      return reply.code(404).send({ ok: false, message: 'Site not found.' });
    }
    if (txResult.kind === 'bad_request') {
      return reply.code(400).send({ ok: false, message: txResult.message });
    }

    if (txResult.retargetedPendingCount > 0) {
      request.log.info(
        {
          siteId: txResult.site.id,
          siteSlug: txResult.site.slug,
          retargetedPendingCount: txResult.retargetedPendingCount,
        },
        'Retargeted pending live outbox notifications after site notification email update',
      );
      try {
        onOutboxRetry?.();
      } catch (err) {
        request.log.warn({ err }, 'onOutboxRetry callback failed');
      }
    }

    return {
      ok: true,
      site: txResult.site,
    };
  });

  // POST /v1/admin/sites/:slug/promote-live
  app.post('/sites/:slug/promote-live', adminRouteOptions(), async (request, reply) => {
    const params = siteSlugParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({
        ok: false,
        message: formatAdminValidationError(params.error),
      });
    }

    const txResult = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select()
        .from(sites)
        .where(eq(sites.slug, params.data.slug))
        .for('update');

      if (!existing) {
        return { kind: 'not_found' as const };
      }

      if (existing.notificationEmail === null) {
        return {
          kind: 'bad_request' as const,
          message: 'Cannot promote site to live mode without a notificationEmail.',
        };
      }

      const originRows = await listOriginsForSite(tx, existing.id);
      if (originRows.length === 0) {
        return {
          kind: 'bad_request' as const,
          message: 'Cannot promote site to live mode without at least one registered origin.',
        };
      }

      const now = new Date();
      const [updated] = await tx
        .update(sites)
        .set({
          mode: 'live',
          liveEnabledAt: existing.liveEnabledAt ?? now,
          updatedAt: now,
        })
        .where(eq(sites.id, existing.id))
        .returning();

      if (!updated) {
        throw new Error('Site promote-live update returned no row.');
      }

      const activeTestRecipientCount = await countActiveTestRecipientsForSite(tx, updated.id);

      return {
        kind: 'ok' as const,
        site: serializeSite(
          updated,
          originRows.map(serializeOriginSummary),
          activeTestRecipientCount,
        ),
      };
    });

    if (txResult.kind === 'not_found') {
      return reply.code(404).send({ ok: false, message: 'Site not found.' });
    }
    if (txResult.kind === 'bad_request') {
      return reply.code(400).send({ ok: false, message: txResult.message });
    }

    return {
      ok: true,
      site: txResult.site,
    };
  });

  // GET /v1/admin/sites/:slug/origins
  app.get('/sites/:slug/origins', adminRouteOptions(), async (request, reply) => {
    const params = siteSlugParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({
        ok: false,
        message: formatAdminValidationError(params.error),
      });
    }

    const [siteRow] = await db
      .select({ id: sites.id })
      .from(sites)
      .where(eq(sites.slug, params.data.slug));

    if (!siteRow) {
      return reply.code(404).send({
        ok: false,
        message: 'Site not found.',
      });
    }

    const originRows = await listOriginsForSite(db, siteRow.id);

    return {
      ok: true,
      origins: originRows.map(serializeOrigin),
    };
  });

  // POST /v1/admin/sites/:slug/origins
  app.post('/sites/:slug/origins', adminRouteOptions(), async (request, reply) => {
    const params = siteSlugParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({
        ok: false,
        message: formatAdminValidationError(params.error),
      });
    }

    const parsed = createOriginBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        ok: false,
        message: formatAdminValidationError(parsed.error),
      });
    }

    const [siteRow] = await db
      .select({ id: sites.id })
      .from(sites)
      .where(eq(sites.slug, params.data.slug));

    if (!siteRow) {
      return reply.code(404).send({
        ok: false,
        message: 'Site not found.',
      });
    }

    const [inserted] = await db
      .insert(siteOrigins)
      .values({
        siteId: siteRow.id,
        origin: parsed.data.origin,
      })
      .returning();

    if (!inserted) {
      throw new Error('Site origin insert returned no row.');
    }

    originRegistry.invalidate();

    return reply.code(201).send({
      ok: true,
      origin: serializeOrigin(inserted),
    });
  });

  // DELETE /v1/admin/sites/:slug/origins/:originId
  app.delete('/sites/:slug/origins/:originId', adminRouteOptions(), async (request, reply) => {
    const params = originIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({
        ok: false,
        message: formatAdminValidationError(params.error),
      });
    }

    const [siteRow] = await db
      .select({ id: sites.id })
      .from(sites)
      .where(eq(sites.slug, params.data.slug));

    if (!siteRow) {
      return reply.code(404).send({
        ok: false,
        message: 'Site not found.',
      });
    }

    const [deleted] = await db
      .delete(siteOrigins)
      .where(and(eq(siteOrigins.id, params.data.originId), eq(siteOrigins.siteId, siteRow.id)))
      .returning({ id: siteOrigins.id });

    if (!deleted) {
      return reply.code(404).send({
        ok: false,
        message: 'Origin not found.',
      });
    }

    originRegistry.invalidate();

    return {
      ok: true,
      deletedId: deleted.id,
    };
  });

  // GET /v1/admin/outbox/dead-letter
  app.get('/outbox/dead-letter', adminRouteOptions(), async (request, reply) => {
    const query = deadLetterQuerySchema.safeParse(request.query);
    if (!query.success) {
      return reply.code(400).send({
        ok: false,
        message: formatAdminValidationError(query.error),
      });
    }

    const conditions = [eq(notificationOutbox.status, 'dead_letter')];
    if (query.data.siteSlug !== undefined) {
      conditions.push(eq(sites.slug, query.data.siteSlug));
    }

    const rows = await db
      .select({
        id: notificationOutbox.id,
        siteId: notificationOutbox.siteId,
        siteSlug: sites.slug,
        submissionId: notificationOutbox.submissionId,
        referenceId: sql<
          string | null
        >`CASE WHEN jsonb_typeof(${notificationOutbox.payload}->'referenceId') = 'string' THEN ${notificationOutbox.payload}->>'referenceId' ELSE NULL END`,
        deliveryMode: notificationOutbox.deliveryMode,
        recipientEmail: notificationOutbox.recipientEmail,
        provider: notificationOutbox.provider,
        status: notificationOutbox.status,
        attempts: notificationOutbox.attempts,
        maxAttempts: notificationOutbox.maxAttempts,
        lastError: notificationOutbox.lastError,
        createdAt: notificationOutbox.createdAt,
        updatedAt: notificationOutbox.updatedAt,
      })
      .from(notificationOutbox)
      .innerJoin(sites, eq(notificationOutbox.siteId, sites.id))
      .where(and(...conditions))
      .orderBy(desc(notificationOutbox.updatedAt), desc(notificationOutbox.createdAt))
      .limit(query.data.limit);

    return {
      ok: true,
      items: rows.map((row) =>
        serializeOutboxItem(
          row,
          row.siteSlug,
          typeof row.referenceId === 'string' ? row.referenceId : null,
        ),
      ),
    };
  });

  // POST /v1/admin/outbox/:id/retry
  app.post('/outbox/:id/retry', adminRouteOptions(), async (request, reply) => {
    const params = outboxIdParamsSchema.safeParse(request.params);
    if (!params.success) {
      return reply.code(400).send({
        ok: false,
        message: formatAdminValidationError(params.error),
      });
    }

    const txResult = await db.transaction(async (tx) => {
      const nowExpr = deps.now ? sql`CAST(${deps.now().toISOString()} AS timestamptz)` : sql`now()`;

      const [outboxMeta] = await tx
        .select({
          siteId: notificationOutbox.siteId,
          submissionId: notificationOutbox.submissionId,
        })
        .from(notificationOutbox)
        .where(eq(notificationOutbox.id, params.data.id))
        .limit(1);

      if (!outboxMeta) {
        return { kind: 'not_found' as const };
      }

      // Strict global lock order: sites (FOR SHARE) -> notification_outbox (id ASC FOR UPDATE).
      const [siteRow] = await tx
        .select({
          id: sites.id,
          slug: sites.slug,
          mode: sites.mode,
          notificationEmail: sites.notificationEmail,
        })
        .from(sites)
        .where(eq(sites.id, outboxMeta.siteId))
        .limit(1)
        .for('share');

      if (!siteRow) {
        return { kind: 'not_found' as const };
      }

      const lockedSubmissionOutboxRows = await tx
        .select()
        .from(notificationOutbox)
        .where(eq(notificationOutbox.submissionId, outboxMeta.submissionId))
        .orderBy(asc(notificationOutbox.id))
        .for('update');

      const existing = lockedSubmissionOutboxRows.find((row) => row.id === params.data.id);

      if (!existing) {
        return { kind: 'not_found' as const };
      }

      if (existing.status !== 'dead_letter') {
        return {
          kind: 'conflict' as const,
          message: `Only dead_letter outbox items can be retried (current status: ${existing.status}).`,
        };
      }

      if (siteRow.mode === 'disabled') {
        return {
          kind: 'conflict' as const,
          message: 'Cannot retry outbox item while site is disabled.',
        };
      }

      let retargetEmail: string | null = null;
      let cancelledTargetRow: NotificationOutboxRow | null = null;

      if (existing.deliveryMode === 'live') {
        if (!env.allowLiveDelivery) {
          return {
            kind: 'conflict' as const,
            message: 'Cannot retry live outbox item while ALLOW_LIVE_DELIVERY is false.',
          };
        }
        if (siteRow.mode !== 'live') {
          return {
            kind: 'conflict' as const,
            message: 'Cannot retry live outbox item while site is not in live mode.',
          };
        }
        if (!siteRow.notificationEmail) {
          return {
            kind: 'conflict' as const,
            message: 'Cannot retry live outbox item without a configured site notificationEmail.',
          };
        }
        if (siteRow.notificationEmail !== existing.recipientEmail) {
          const conflicting = lockedSubmissionOutboxRows.find(
            (row) => row.id !== existing.id && row.recipientEmail === siteRow.notificationEmail,
          );

          if (conflicting) {
            if (conflicting.status === 'cancelled') {
              cancelledTargetRow = conflicting;
            } else {
              return {
                kind: 'conflict' as const,
                message:
                  'Cannot retry live outbox item because a notification for the current site notificationEmail already exists for this submission.',
              };
            }
          }

          retargetEmail = siteRow.notificationEmail;
        }
      } else {
        if (!existing.testRecipientId) {
          return {
            kind: 'conflict' as const,
            message: 'Cannot retry demo outbox item without a linked test recipient.',
          };
        }

        const [recipient] = await tx
          .select({
            id: testRecipients.id,
            siteId: testRecipients.siteId,
            email: testRecipients.email,
            revokedAt: testRecipients.revokedAt,
            isExpired: sql<boolean>`${testRecipients.expiresAt} IS NOT NULL AND ${testRecipients.expiresAt} <= ${nowExpr}`,
          })
          .from(testRecipients)
          .where(eq(testRecipients.id, existing.testRecipientId))
          .limit(1);

        if (
          !recipient ||
          recipient.siteId !== existing.siteId ||
          recipient.email !== existing.recipientEmail
        ) {
          return {
            kind: 'conflict' as const,
            message:
              'Cannot retry demo outbox item because the linked test recipient no longer matches.',
          };
        }

        if (recipient.revokedAt !== null) {
          return {
            kind: 'conflict' as const,
            message: 'Cannot retry demo outbox item because the test recipient has been revoked.',
          };
        }

        if (recipient.isExpired) {
          return {
            kind: 'conflict' as const,
            message: 'Cannot retry demo outbox item because the test recipient has expired.',
          };
        }
      }

      const [submissionRow] = await tx
        .select({ id: submissions.id })
        .from(submissions)
        .where(eq(submissions.id, existing.submissionId))
        .limit(1);

      if (!submissionRow) {
        return {
          kind: 'conflict' as const,
          message: 'Cannot retry outbox item because the referenced submission no longer exists.',
        };
      }

      const retargetedIdempotencyKey = retargetEmail !== null ? crypto.randomUUID() : null;

      if (cancelledTargetRow !== null && retargetedIdempotencyKey !== null) {
        await tx
          .update(notificationOutbox)
          .set({
            status: 'cancelled',
            leasedUntil: null,
            lastError:
              'Superseded by reactivated outbox notification for current site notification email.',
            updatedAt: nowExpr,
          })
          .where(eq(notificationOutbox.id, existing.id));

        const [reactivated] = await tx
          .update(notificationOutbox)
          .set({
            status: 'pending',
            payload: sql`jsonb_set(${notificationOutbox.payload}, '{resendIdempotencyKey}', to_jsonb(CAST(${retargetedIdempotencyKey} AS text)), true)`,
            attempts: 0,
            nextAttemptAt: nowExpr,
            leasedUntil: null,
            lastError: null,
            updatedAt: nowExpr,
          })
          .where(eq(notificationOutbox.id, cancelledTargetRow.id))
          .returning();

        if (!reactivated) {
          throw new Error('Outbox reactivation update returned no row.');
        }

        return {
          kind: 'ok' as const,
          item: serializeOutboxItem(
            reactivated,
            siteRow.slug,
            extractReferenceIdFromPayload(reactivated.payload),
          ),
        };
      }

      const [updated] = await tx
        .update(notificationOutbox)
        .set({
          ...(retargetEmail !== null && retargetedIdempotencyKey !== null
            ? {
                recipientEmail: retargetEmail,
                payload: sql`jsonb_set(${notificationOutbox.payload}, '{resendIdempotencyKey}', to_jsonb(CAST(${retargetedIdempotencyKey} AS text)), true)`,
              }
            : {}),
          status: 'pending',
          attempts: 0,
          nextAttemptAt: nowExpr,
          leasedUntil: null,
          lastError: null,
          updatedAt: nowExpr,
        })
        .where(eq(notificationOutbox.id, existing.id))
        .returning();

      if (!updated) {
        throw new Error('Outbox retry update returned no row.');
      }

      return {
        kind: 'ok' as const,
        item: serializeOutboxItem(
          updated,
          siteRow.slug,
          extractReferenceIdFromPayload(updated.payload),
        ),
      };
    });

    if (txResult.kind === 'not_found') {
      return reply.code(404).send({
        ok: false,
        message: 'Outbox item not found.',
      });
    }
    if (txResult.kind === 'conflict') {
      return reply.code(409).send({
        ok: false,
        message: txResult.message,
      });
    }

    try {
      onOutboxRetry?.();
    } catch (err) {
      request.log.warn({ err }, 'onOutboxRetry callback failed');
    }

    return {
      ok: true,
      item: txResult.item,
    };
  });
}
