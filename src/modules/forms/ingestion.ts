import crypto from 'node:crypto';
import { and, asc, desc, eq, gt, gte, isNull, or, sql } from 'drizzle-orm';
import type { AppDatabase } from '../../db/client.js';
import {
  notificationOutbox,
  siteOrigins,
  sites,
  submissions,
  testRecipients,
  type DeliveryMode,
  type SiteRow,
} from '../../db/schema.js';
import { normalizeOrigin, type AppEnv } from '../../lib/env.js';
import { generateReferenceId, hashClientIp, hashRequestPayload } from '../../lib/reference-id.js';
import {
  DEFAULT_OUTBOX_MAX_ATTEMPTS,
  type OutboxLogger,
  type OutboxWorker,
} from './outbox-worker.js';
import {
  formatZodError,
  formSubmissionBodySchema,
  idempotencyKeyHeaderSchema,
  siteSlugParamSchema,
  type FormSubmissionBody,
} from './schemas.js';
import type { TurnstileVerifier } from './turnstile.js';

const FORBIDDEN_MESSAGE = 'Submission forbidden.';
const IDEMPOTENCY_CONFLICT_MESSAGE =
  'Idempotency-Key was already used with a different submission payload.';
const DEMO_QUOTA_LOCK_CLASS_ID = 724001;
const DEMO_QUOTA_LOCK_OBJ_ID = 1;
const SUBMISSION_DEDUP_LOCK_CLASS_ID = 724002;
const MAX_REF_ID_ATTEMPTS = 5;

export interface FormSubmissionSuccessBody {
  ok: true;
  referenceId: string;
}

export interface FormSubmissionErrorBody {
  ok: false;
  message: string;
}

export type FormSubmissionResult =
  | {
      statusCode: 200;
      body: FormSubmissionSuccessBody;
    }
  | {
      statusCode: 400 | 403 | 409 | 503;
      body: FormSubmissionErrorBody;
    };

export interface FormSubmissionRequestInput {
  siteSlug: string;
  originHeader: string | string[] | undefined;
  idempotencyKeyHeader: string | string[] | undefined;
  rawBody: unknown;
  clientIp: string | undefined;
  userAgentHeader: string | string[] | undefined;
  logger: OutboxLogger;
}

export interface CreateFormSubmissionHandlerOptions {
  db: AppDatabase;
  env: Pick<
    AppEnv,
    | 'isLocalDevOrTest'
    | 'extraAllowedOrigins'
    | 'turnstileExpectedAction'
    | 'submissionDedupWindowMs'
    | 'demoEmailGlobalDailyLimit'
    | 'allowLiveDelivery'
    | 'ipHashSalt'
  >;
  turnstile: TurnstileVerifier;
  outboxWorker: Pick<OutboxWorker, 'nudge'>;
  now?: () => Date;
  generateReferenceIdFn?: (prefix: string, now?: Date) => string;
}

export type FormSubmissionHandler = (
  input: FormSubmissionRequestInput,
) => Promise<FormSubmissionResult>;

function forbidden(): FormSubmissionResult {
  return {
    statusCode: 403,
    body: {
      ok: false,
      message: FORBIDDEN_MESSAGE,
    },
  };
}

function badRequest(message: string): FormSubmissionResult {
  return {
    statusCode: 400,
    body: {
      ok: false,
      message,
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function extractPgError(err: unknown): { code?: string; constraint?: string } {
  let current: unknown = err;
  for (let depth = 0; depth < 6 && current !== null && typeof current === 'object'; depth += 1) {
    const rec = current as Record<string, unknown>;
    if (typeof rec.code === 'string') {
      return {
        code: rec.code,
        constraint: typeof rec.constraint === 'string' ? rec.constraint : undefined,
      };
    }
    current = rec.cause;
  }
  return {};
}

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

function sanitizeUserAgent(raw: string | string[] | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/\0/g, '').trim();
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, 512);
}

function hashDedupLockKey(siteId: string, formType: string, payloadFingerprint: string): number {
  return crypto
    .createHash('sha256')
    .update(`${siteId}|${formType}|${payloadFingerprint}`)
    .digest()
    .readInt32BE(0);
}

/**
 * Computes the canonical SHA-256 fingerprint used by sliding-window deduplication
 * (combined with `site_id`, `form_type`, and `created_at >= now() - SUBMISSION_DEDUP_WINDOW_MS`).
 * Always includes required `customerName` and `customerContact` so two different people
 * are never merged even when optional `customerEmail`, `notes`, `sourceUrl`, and `payload` are empty.
 */
export function computeSubmissionPayloadFingerprint(
  submission: Pick<
    FormSubmissionBody,
    'customerName' | 'customerContact' | 'customerEmail' | 'notes' | 'sourceUrl' | 'payload'
  >,
): string {
  return hashRequestPayload({
    customerName: submission.customerName.toLowerCase(),
    customerContact: submission.customerContact.toLowerCase(),
    customerEmail: submission.customerEmail?.toLowerCase() ?? null,
    notes: submission.notes ?? null,
    sourceUrl: submission.sourceUrl ?? null,
    payload: submission.payload,
  });
}

/**
 * Ordered security & transactional ingestion pipeline for `POST /v1/forms/:siteSlug/submissions`.
 */
export function createFormSubmissionHandler(
  options: CreateFormSubmissionHandlerOptions,
): FormSubmissionHandler {
  const { db, env, turnstile, outboxWorker } = options;
  const hasCustomClock = options.now !== undefined;
  const now = options.now ?? (() => new Date());
  const generateRef = options.generateReferenceIdFn ?? generateReferenceId;
  const localExtraOrigins = new Set(env.isLocalDevOrTest ? env.extraAllowedOrigins : []);

  async function resolveAuthorizedSite(
    normalizedOrigin: string,
    siteSlug: string,
  ): Promise<SiteRow | null> {
    if (env.isLocalDevOrTest && localExtraOrigins.has(normalizedOrigin)) {
      const [site] = await db.select().from(sites).where(eq(sites.slug, siteSlug)).limit(1);
      return site ?? null;
    }

    // Origin-first resolution: authorize Origin via site_origins BEFORE matching :siteSlug
    const [matched] = await db
      .select({ site: sites })
      .from(siteOrigins)
      .innerJoin(sites, eq(siteOrigins.siteId, sites.id))
      .where(eq(siteOrigins.origin, normalizedOrigin))
      .limit(1);

    if (!matched || matched.site.slug !== siteSlug) {
      return null;
    }

    return matched.site;
  }

  return async function handleFormSubmission(
    input: FormSubmissionRequestInput,
  ): Promise<FormSubmissionResult> {
    // 1. Mandatory Origin header
    if (typeof input.originHeader !== 'string' || input.originHeader.trim().length === 0) {
      return forbidden();
    }
    const normalizedOrigin = normalizeOrigin(input.originHeader, {
      allowHttp: env.isLocalDevOrTest,
    });
    if (!normalizedOrigin) {
      return forbidden();
    }

    // 2. Origin-first site resolution (indistinguishable 403 for any auth/slug/mode failure)
    const parsedSlug = siteSlugParamSchema.safeParse(input.siteSlug);
    if (!parsedSlug.success) {
      return forbidden();
    }
    const siteSlug = parsedSlug.data;

    const site = await resolveAuthorizedSite(normalizedOrigin, siteSlug);
    if (!site || site.mode === 'disabled' || !site.enabledModules.includes('forms')) {
      return forbidden();
    }

    // 3. Plain JSON object check + silent honeypot drop (0 DB writes, 0 outbox rows, 0 Turnstile)
    if (!isPlainObject(input.rawBody)) {
      return badRequest('Request body must be a JSON object.');
    }

    if (typeof input.rawBody.honeypot === 'string' && input.rawBody.honeypot.trim().length > 0) {
      return {
        statusCode: 200,
        body: {
          ok: true,
          referenceId: generateRef(site.referencePrefix, now()),
        },
      };
    }

    // 4. Validate Idempotency-Key header & submission body + canonical requestHash
    if (typeof input.idempotencyKeyHeader !== 'string') {
      return badRequest('Idempotency-Key header is required.');
    }
    const parsedIdempotencyKey = idempotencyKeyHeaderSchema.safeParse(input.idempotencyKeyHeader);
    if (!parsedIdempotencyKey.success) {
      return badRequest(formatZodError(parsedIdempotencyKey.error));
    }
    const idempotencyKey = parsedIdempotencyKey.data;

    const parsedBody = formSubmissionBodySchema.safeParse(input.rawBody);
    if (!parsedBody.success) {
      return badRequest(formatZodError(parsedBody.error));
    }
    const submissionData = parsedBody.data;

    const requestHash = hashRequestPayload({
      formType: submissionData.formType,
      customerName: submissionData.customerName,
      customerContact: submissionData.customerContact,
      customerEmail: submissionData.customerEmail,
      notes: submissionData.notes,
      payload: submissionData.payload,
      sourceUrl: submissionData.sourceUrl,
    });

    // 5. Idempotency check BEFORE Turnstile (replays never re-redeem single-use tokens)
    const [existingByKey] = await db
      .select({
        referenceId: submissions.referenceId,
        requestHash: submissions.requestHash,
      })
      .from(submissions)
      .where(and(eq(submissions.siteId, site.id), eq(submissions.idempotencyKey, idempotencyKey)))
      .limit(1);

    if (existingByKey) {
      if (existingByKey.requestHash === requestHash) {
        return {
          statusCode: 200,
          body: {
            ok: true,
            referenceId: existingByKey.referenceId,
          },
        };
      }
      return {
        statusCode: 409,
        body: {
          ok: false,
          message: IDEMPOTENCY_CONFLICT_MESSAGE,
        },
      };
    }

    // 6. Fail-closed Turnstile verification
    if (!submissionData.turnstileToken) {
      return badRequest('turnstileToken is required.');
    }

    const expectedHostname = new URL(normalizedOrigin).hostname;
    const verification = await turnstile.verify({
      token: submissionData.turnstileToken,
      expectedHostname,
      expectedAction: env.turnstileExpectedAction,
      remoteIp: input.clientIp ?? null,
    });

    if (!verification.ok) {
      if (verification.reason === 'unavailable') {
        const errorCodes =
          'errorCodes' in verification && Array.isArray(verification.errorCodes)
            ? verification.errorCodes
            : [];
        input.logger.warn(
          {
            siteId: site.id,
            siteSlug: site.slug,
            reason: 'unavailable',
            ...(errorCodes.length > 0 ? { turnstileErrorCodes: errorCodes } : {}),
          },
          'Turnstile verification unavailable',
        );
        return {
          statusCode: 503,
          body: {
            ok: false,
            message: verification.message,
          },
        };
      }
      return {
        statusCode: 403,
        body: {
          ok: false,
          message: verification.message,
        },
      };
    }

    // 7. Single Postgres transaction: submissions + notification_outbox
    const payloadFingerprint = computeSubmissionPayloadFingerprint(submissionData);
    const clientIpHash = hashClientIp(input.clientIp, env.ipHashSalt);
    const userAgent = sanitizeUserAgent(input.userAgentHeader);
    const currentNow = now();
    const nowExpr = hasCustomClock
      ? sql`CAST(${currentNow.toISOString()} AS timestamptz)`
      : sql`now()`;

    type TxOutcome =
      { kind: 'forbidden' } | { kind: 'ok'; referenceId: string; enqueuedCount: number };

    let txOutcome: TxOutcome;
    try {
      txOutcome = await db.transaction(async (tx): Promise<TxOutcome> => {
        const [currentSite] = await tx
          .select()
          .from(sites)
          .where(eq(sites.id, site.id))
          .limit(1)
          .for('share');

        if (
          !currentSite ||
          currentSite.mode === 'disabled' ||
          !currentSite.enabledModules.includes('forms')
        ) {
          return { kind: 'forbidden' };
        }

        const captureMode: DeliveryMode = currentSite.mode;

        if (env.submissionDedupWindowMs > 0) {
          // Serialize sliding-window dedup checks per (site, formType, payloadFingerprint)
          // strictly before DEMO_QUOTA_LOCK_CLASS_ID (724002 -> 724001) to prevent deadlocks.
          const dedupLockObjId = hashDedupLockKey(
            currentSite.id,
            submissionData.formType,
            payloadFingerprint,
          );
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(${SUBMISSION_DEDUP_LOCK_CLASS_ID}, ${dedupLockObjId})`,
          );

          const cutoffExpr = hasCustomClock
            ? sql`CAST(${new Date(currentNow.getTime() - env.submissionDedupWindowMs).toISOString()} AS timestamptz)`
            : sql`now() - (CAST(${env.submissionDedupWindowMs} AS double precision) * interval '1 millisecond')`;

          const [recentDuplicate] = await tx
            .select({ referenceId: submissions.referenceId })
            .from(submissions)
            .where(
              and(
                eq(submissions.siteId, currentSite.id),
                eq(submissions.formType, submissionData.formType),
                eq(submissions.payloadFingerprint, payloadFingerprint),
                gte(submissions.createdAt, cutoffExpr),
              ),
            )
            .orderBy(desc(submissions.createdAt))
            .limit(1);

          if (recentDuplicate) {
            return {
              kind: 'ok',
              referenceId: recentDuplicate.referenceId,
              enqueuedCount: 0,
            };
          }
        }

        let insertedSubmission: { id: string; referenceId: string } | null = null;
        for (let attempt = 0; attempt < MAX_REF_ID_ATTEMPTS; attempt += 1) {
          const referenceId = generateRef(currentSite.referencePrefix, currentNow);
          await tx.execute(sql`SAVEPOINT sub_ref_insert`);
          try {
            const [inserted] = await tx
              .insert(submissions)
              .values({
                siteId: currentSite.id,
                formType: submissionData.formType,
                referenceId,
                modeAtCapture: captureMode,
                customerName: submissionData.customerName,
                customerContact: submissionData.customerContact,
                customerEmail: submissionData.customerEmail,
                notes: submissionData.notes,
                payload: submissionData.payload,
                sourceOrigin: normalizedOrigin,
                sourceUrl: submissionData.sourceUrl,
                idempotencyKey,
                requestHash,
                payloadFingerprint,
                clientIpHash,
                userAgent,
                ...(hasCustomClock ? { createdAt: currentNow } : {}),
              })
              .returning({
                id: submissions.id,
                referenceId: submissions.referenceId,
              });

            await tx.execute(sql`RELEASE SAVEPOINT sub_ref_insert`);
            if (inserted) {
              insertedSubmission = inserted;
              break;
            }
          } catch (err) {
            const pgErr = extractPgError(err);
            if (
              pgErr.code === '23505' &&
              pgErr.constraint === 'submissions_reference_id_uidx' &&
              attempt + 1 < MAX_REF_ID_ATTEMPTS
            ) {
              await tx.execute(sql`ROLLBACK TO SAVEPOINT sub_ref_insert`);
              await tx.execute(sql`RELEASE SAVEPOINT sub_ref_insert`);
              continue;
            }
            throw err;
          }
        }

        if (!insertedSubmission) {
          throw new Error('Failed to generate a unique submission reference ID.');
        }

        let enqueuedCount = 0;

        if (captureMode === 'demo') {
          // Serialize demo quota checks across concurrent demo submissions without blocking live mail
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(${DEMO_QUOTA_LOCK_CLASS_ID}, ${DEMO_QUOTA_LOCK_OBJ_ID})`,
          );

          const activeRecipients = await tx
            .select({
              id: testRecipients.id,
              email: testRecipients.email,
            })
            .from(testRecipients)
            .where(
              and(
                eq(testRecipients.siteId, currentSite.id),
                isNull(testRecipients.revokedAt),
                or(isNull(testRecipients.expiresAt), gt(testRecipients.expiresAt, nowExpr)),
              ),
            )
            .orderBy(asc(testRecipients.createdAt));

          if (activeRecipients.length > 0) {
            const windowStartExpr = hasCustomClock
              ? sql`CAST(${new Date(currentNow.getTime() - 86_400_000).toISOString()} AS timestamptz)`
              : sql`now() - interval '24 hours'`;

            const countResult = await tx.execute(sql`
              SELECT
                COUNT(*) FILTER (WHERE site_id = CAST(${currentSite.id} AS uuid))::int AS site_count,
                COUNT(*)::int AS global_count
              FROM notification_outbox
              WHERE delivery_mode = 'demo'
                AND status <> 'cancelled'
                AND created_at >= ${windowStartExpr}
            `);

            const countRow = extractRows(countResult)[0];
            const siteCount = Number(countRow?.site_count ?? 0);
            const globalCount = Number(countRow?.global_count ?? 0);

            const siteRemaining = Math.max(0, currentSite.demoEmailDailyLimit - siteCount);
            const globalRemaining = Math.max(0, env.demoEmailGlobalDailyLimit - globalCount);
            const allowedCount = Math.min(siteRemaining, globalRemaining, activeRecipients.length);

            if (allowedCount < activeRecipients.length) {
              input.logger.warn(
                {
                  siteId: currentSite.id,
                  siteSlug: currentSite.slug,
                  submissionId: insertedSubmission.id,
                  activeRecipientsCount: activeRecipients.length,
                  enqueuedCount: allowedCount,
                  siteCount,
                  siteDailyLimit: currentSite.demoEmailDailyLimit,
                  globalCount,
                  globalDailyLimit: env.demoEmailGlobalDailyLimit,
                },
                'Demo email outbox enqueue capped by rolling-24h daily limit',
              );
            }

            if (allowedCount > 0) {
              await tx.insert(notificationOutbox).values(
                activeRecipients.slice(0, allowedCount).map((recipient) => ({
                  siteId: currentSite.id,
                  submissionId: insertedSubmission.id,
                  deliveryMode: 'demo' as const,
                  testRecipientId: recipient.id,
                  recipientEmail: recipient.email,
                  provider: 'resend',
                  status: 'pending' as const,
                  maxAttempts: DEFAULT_OUTBOX_MAX_ATTEMPTS,
                  payload: {
                    referenceId: insertedSubmission.referenceId,
                    formType: submissionData.formType,
                    siteSlug: currentSite.slug,
                  },
                  ...(hasCustomClock
                    ? {
                        nextAttemptAt: currentNow,
                        createdAt: currentNow,
                        updatedAt: currentNow,
                      }
                    : {}),
                })),
              );
              enqueuedCount = allowedCount;
            }
          }
        } else {
          // Live mode: NEVER acquire demo lock or apply demo caps
          if (!env.allowLiveDelivery) {
            input.logger.warn(
              {
                siteId: currentSite.id,
                siteSlug: currentSite.slug,
                submissionId: insertedSubmission.id,
                deliveryMode: 'live',
              },
              'Live email notification suppressed because ALLOW_LIVE_DELIVERY is false',
            );
          } else if (currentSite.notificationEmail) {
            await tx.insert(notificationOutbox).values({
              siteId: currentSite.id,
              submissionId: insertedSubmission.id,
              deliveryMode: 'live',
              testRecipientId: null,
              recipientEmail: currentSite.notificationEmail,
              provider: 'resend',
              status: 'pending',
              maxAttempts: DEFAULT_OUTBOX_MAX_ATTEMPTS,
              payload: {
                referenceId: insertedSubmission.referenceId,
                formType: submissionData.formType,
                siteSlug: currentSite.slug,
              },
              ...(hasCustomClock
                ? {
                    nextAttemptAt: currentNow,
                    createdAt: currentNow,
                    updatedAt: currentNow,
                  }
                : {}),
            });
            enqueuedCount = 1;
          }
        }

        return {
          kind: 'ok',
          referenceId: insertedSubmission.referenceId,
          enqueuedCount,
        };
      });
    } catch (err) {
      const pgErr = extractPgError(err);
      if (pgErr.code === '23505' && pgErr.constraint === 'submissions_site_idempotency_uidx') {
        const [raced] = await db
          .select({
            referenceId: submissions.referenceId,
            requestHash: submissions.requestHash,
          })
          .from(submissions)
          .where(
            and(eq(submissions.siteId, site.id), eq(submissions.idempotencyKey, idempotencyKey)),
          )
          .limit(1);

        if (raced) {
          if (raced.requestHash === requestHash) {
            return {
              statusCode: 200,
              body: {
                ok: true,
                referenceId: raced.referenceId,
              },
            };
          }
          return {
            statusCode: 409,
            body: {
              ok: false,
              message: IDEMPOTENCY_CONFLICT_MESSAGE,
            },
          };
        }
      }
      throw err;
    }

    if (txOutcome.kind === 'forbidden') {
      return forbidden();
    }

    if (txOutcome.enqueuedCount > 0) {
      outboxWorker.nudge();
    }

    return {
      statusCode: 200,
      body: {
        ok: true,
        referenceId: txOutcome.referenceId,
      },
    };
  };
}
