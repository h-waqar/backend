import { and, eq, inArray, sql } from 'drizzle-orm';
import type { AppDatabase } from '../../db/client.js';
import {
  notificationOutbox,
  sites,
  submissions,
  testRecipients,
  type DeliveryMode,
  type OutboxStatus,
} from '../../db/schema.js';
import type { AppEnv } from '../../lib/env.js';
import { renderSubmissionEmail, type ResendClient, type ResendSendResult } from './resend.js';

export const DEFAULT_OUTBOX_BATCH_SIZE = 4;
export const DEFAULT_OUTBOX_LEASE_MS = 120_000;
export const DEFAULT_OUTBOX_MAX_ATTEMPTS = 10;
export const DEFAULT_OUTBOX_BASE_BACKOFF_MS = 30_000;
export const DEFAULT_OUTBOX_BACKOFF_MULTIPLIER = 3;
export const DEFAULT_OUTBOX_MAX_BACKOFF_MS = 3_600_000;
export const DEFAULT_OUTBOX_JITTER_RATIO = 0.15;

const MAX_WAKE_DELAY_MS = 3_600_000;
const MIN_WAKE_DELAY_MS = 50;
const MAX_ERROR_LENGTH = 500;

export interface ComputeOutboxRetryBackoffParams {
  attempts: number;
  baseBackoffMs?: number;
  backoffMultiplier?: number;
  maxBackoffMs?: number;
  jitterRatio?: number;
  retryAfterMs?: number;
  random?: () => number;
}

/**
 * Pure exponential-backoff + symmetric-jitter calculator for outbox retries.
 * Honors explicit provider `Retry-After` values without jittering or undercutting them.
 */
export function computeOutboxRetryBackoffMs(params: ComputeOutboxRetryBackoffParams): number {
  const baseBackoffMs = Math.max(
    0,
    Math.trunc(params.baseBackoffMs ?? DEFAULT_OUTBOX_BASE_BACKOFF_MS),
  );
  const backoffMultiplier = Math.max(
    1,
    params.backoffMultiplier !== undefined && Number.isFinite(params.backoffMultiplier)
      ? params.backoffMultiplier
      : DEFAULT_OUTBOX_BACKOFF_MULTIPLIER,
  );
  const maxBackoffMs =
    params.maxBackoffMs !== undefined
      ? Math.max(0, Math.trunc(params.maxBackoffMs))
      : Math.max(baseBackoffMs, DEFAULT_OUTBOX_MAX_BACKOFF_MS);
  const rawJitter =
    params.jitterRatio !== undefined && Number.isFinite(params.jitterRatio)
      ? params.jitterRatio
      : DEFAULT_OUTBOX_JITTER_RATIO;
  const jitterRatio = Math.min(0.5, Math.max(0, rawJitter));
  const random = params.random ?? Math.random;

  if (params.retryAfterMs !== undefined && !Number.isNaN(params.retryAfterMs)) {
    return Math.max(0, Math.min(maxBackoffMs, Math.round(params.retryAfterMs)));
  }

  if (baseBackoffMs <= 0) {
    return 0;
  }

  const attempts = Number.isFinite(params.attempts) ? Math.max(0, params.attempts) : 0;
  const exponentialMs = Math.min(
    maxBackoffMs,
    baseBackoffMs * Math.pow(backoffMultiplier, attempts),
  );

  if (jitterRatio > 0) {
    const rawRand = random();
    const unit = Number.isFinite(rawRand) ? Math.min(1, Math.max(0, rawRand)) : 0.5;
    const jitterFactor = 1 + (unit * 2 - 1) * jitterRatio;
    return Math.max(0, Math.min(maxBackoffMs, Math.round(exponentialMs * jitterFactor)));
  }

  return Math.max(0, Math.min(maxBackoffMs, Math.round(exponentialMs)));
}

export interface OutboxLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
  debug?(obj: Record<string, unknown>, msg?: string): void;
}

export interface OutboxDrainSummary {
  reclaimed: number;
  claimed: number;
  sent: number;
  retried: number;
  deadLettered: number;
  cancelled: number;
}

export interface OutboxWorker {
  start(): Promise<void>;
  nudge(): void;
  drainOnce(): Promise<OutboxDrainSummary>;
  stop(timeoutMs?: number): Promise<void>;
  hasPendingTimer(): boolean;
}

export interface CreateOutboxWorkerOptions {
  db: AppDatabase;
  env: Pick<AppEnv, 'allowLiveDelivery' | 'resendFromEmail' | 'resendFromName'>;
  resend: ResendClient;
  logger: OutboxLogger;
  batchSize?: number;
  leaseMs?: number;
  baseBackoffMs?: number;
  backoffMultiplier?: number;
  maxBackoffMs?: number;
  jitterRatio?: number;
  random?: () => number;
  shutdownDrainTimeoutMs?: number;
  now?: () => Date;
}

interface ClaimedOutboxRow {
  id: string;
  siteId: string;
  submissionId: string;
  deliveryMode: DeliveryMode;
  testRecipientId: string | null;
  recipientEmail: string;
  attempts: number;
  maxAttempts: number;
  leasedUntilText: string;
  leasedUntilMs: number;
  claimedAtMonotonicMs: number;
}

type OutboxRowOutcome = 'sent' | 'retried' | 'dead_letter' | 'cancelled' | 'lease_lost';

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

function truncateError(message: string): string {
  const clean = message.trim();
  if (clean.length <= MAX_ERROR_LENGTH) return clean;
  return `${clean.slice(0, MAX_ERROR_LENGTH - 3)}...`;
}

function mapClaimedRow(
  raw: Record<string, unknown>,
  claimedAtMonotonicMs: number,
): ClaimedOutboxRow {
  const deliveryMode = raw.delivery_mode === 'live' ? 'live' : 'demo';
  const leasedUntilText =
    typeof raw.leased_until_text === 'string' && raw.leased_until_text.length > 0
      ? raw.leased_until_text
      : String(raw.leased_until);
  const parsedLeasedUntilMs = Number(raw.leased_until_ms);
  const leasedUntilMs = Number.isFinite(parsedLeasedUntilMs)
    ? parsedLeasedUntilMs
    : raw.leased_until instanceof Date
      ? raw.leased_until.getTime()
      : Date.parse(leasedUntilText);

  return {
    id: String(raw.id),
    siteId: String(raw.site_id),
    submissionId: String(raw.submission_id),
    deliveryMode,
    testRecipientId:
      typeof raw.test_recipient_id === 'string' && raw.test_recipient_id.length > 0
        ? raw.test_recipient_id
        : null,
    recipientEmail: String(raw.recipient_email),
    attempts: Number(raw.attempts ?? 0),
    maxAttempts: Number(raw.max_attempts ?? DEFAULT_OUTBOX_MAX_ATTEMPTS),
    leasedUntilText,
    leasedUntilMs,
    claimedAtMonotonicMs,
  };
}

/**
 * Demand-driven, zero-idle transactional outbox worker for Resend delivery.
 * Schedules NO timers when the outbox has zero `pending` or `processing` rows
 * so Neon Postgres can scale to zero during idle periods.
 */
export function createOutboxWorker(options: CreateOutboxWorkerOptions): OutboxWorker {
  const { db, env, resend, logger } = options;
  const batchSize = Math.max(1, Math.trunc(options.batchSize ?? DEFAULT_OUTBOX_BATCH_SIZE));
  const leaseMs = Math.max(1_000, Math.trunc(options.leaseMs ?? DEFAULT_OUTBOX_LEASE_MS));
  const baseBackoffMs = Math.max(
    0,
    Math.trunc(options.baseBackoffMs ?? DEFAULT_OUTBOX_BASE_BACKOFF_MS),
  );
  const backoffMultiplier = Math.max(
    1,
    options.backoffMultiplier !== undefined && Number.isFinite(options.backoffMultiplier)
      ? options.backoffMultiplier
      : DEFAULT_OUTBOX_BACKOFF_MULTIPLIER,
  );
  const maxBackoffMs =
    options.maxBackoffMs !== undefined
      ? Math.max(0, Math.trunc(options.maxBackoffMs))
      : Math.max(baseBackoffMs, DEFAULT_OUTBOX_MAX_BACKOFF_MS);
  const rawJitterRatio =
    options.jitterRatio !== undefined && Number.isFinite(options.jitterRatio)
      ? options.jitterRatio
      : DEFAULT_OUTBOX_JITTER_RATIO;
  const jitterRatio = Math.min(0.5, Math.max(0, rawJitterRatio));
  const random = options.random ?? Math.random;
  const shutdownDrainTimeoutMs = Math.max(0, Math.trunc(options.shutdownDrainTimeoutMs ?? 15_000));
  const hasCustomClock = options.now !== undefined;
  const now = options.now ?? (() => new Date());

  let stopped = false;
  let isDraining = false;
  let pendingNudge = false;
  let activeDrainPromise: Promise<OutboxDrainSummary> | null = null;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;

  function sqlNow() {
    return hasCustomClock ? sql`CAST(${now().toISOString()} AS timestamptz)` : sql`now()`;
  }

  function clearWakeTimer(): void {
    if (wakeTimer !== null) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
  }

  function scheduleTimerWithDelay(rawDelayMs: number): void {
    if (stopped) {
      clearWakeTimer();
      return;
    }
    const clampedDelay = Math.min(
      MAX_WAKE_DELAY_MS,
      Math.max(MIN_WAKE_DELAY_MS, Math.ceil(rawDelayMs)),
    );
    clearWakeTimer();
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      nudge();
    }, clampedDelay);
    wakeTimer.unref();
  }

  async function reclaimExpiredLeases(): Promise<number> {
    const nowExpr = sqlNow();
    const result = await db.execute(sql`
      UPDATE notification_outbox
      SET
        status = CASE
          WHEN attempts + 1 >= max_attempts THEN 'dead_letter'
          ELSE 'pending'
        END,
        attempts = CASE
          WHEN attempts + 1 >= max_attempts THEN max_attempts
          ELSE attempts + 1
        END,
        leased_until = NULL,
        next_attempt_at = CASE
          WHEN attempts + 1 >= max_attempts THEN next_attempt_at
          ELSE ${nowExpr}
        END,
        last_error = CASE
          WHEN attempts + 1 >= max_attempts THEN 'Worker lease expired after max attempts'
          ELSE COALESCE(last_error, 'Worker lease expired; requeued')
        END,
        updated_at = ${nowExpr}
      WHERE status = 'processing'
        AND leased_until <= ${nowExpr}
      RETURNING id, status
    `);

    const rows = extractRows(result);
    if (rows.length > 0) {
      const deadLetterCount = rows.filter((r) => r.status === 'dead_letter').length;
      logger.warn(
        {
          reclaimedCount: rows.length,
          requeuedCount: rows.length - deadLetterCount,
          deadLetterCount,
        },
        'Reclaimed expired outbox worker leases',
      );
    }
    return rows.length;
  }

  function isLeaseExpired(row: ClaimedOutboxRow): boolean {
    if (hasCustomClock) {
      return now().getTime() >= row.leasedUntilMs;
    }
    return performance.now() - row.claimedAtMonotonicMs >= leaseMs;
  }

  function fencedLeaseCondition(row: ClaimedOutboxRow) {
    return and(
      eq(notificationOutbox.id, row.id),
      eq(notificationOutbox.status, 'processing'),
      sql`${notificationOutbox.leasedUntil} = CAST(${row.leasedUntilText} AS timestamptz)`,
    );
  }

  function logLeaseExpired(row: ClaimedOutboxRow): void {
    logger.warn(
      {
        outboxId: row.id,
        siteId: row.siteId,
        submissionId: row.submissionId,
        deliveryMode: row.deliveryMode,
      },
      'Skipping outbox delivery because worker lease expired',
    );
  }

  function logLeaseLost(row: ClaimedOutboxRow, attemptedStatus: OutboxStatus): void {
    logger.warn(
      {
        outboxId: row.id,
        siteId: row.siteId,
        submissionId: row.submissionId,
        deliveryMode: row.deliveryMode,
        attemptedStatus,
      },
      'Lost outbox lease before recording delivery outcome',
    );
  }

  async function claimPendingBatch(): Promise<ClaimedOutboxRow[]> {
    const nowExpr = sqlNow();
    const claimedAtMonotonicMs = performance.now();
    const result = await db.execute(sql`
      WITH next_rows AS (
        SELECT id
        FROM notification_outbox
        WHERE status = 'pending'
          AND next_attempt_at <= ${nowExpr}
        ORDER BY next_attempt_at ASC, created_at ASC
        LIMIT CAST(${batchSize} AS integer)
        FOR UPDATE SKIP LOCKED
      )
      UPDATE notification_outbox AS o
      SET
        status = 'processing',
        leased_until = ${nowExpr} + (CAST(${leaseMs} AS double precision) * interval '1 millisecond'),
        updated_at = ${nowExpr}
      FROM next_rows
      WHERE o.id = next_rows.id
      RETURNING
        o.*,
        o.leased_until::text AS leased_until_text,
        (EXTRACT(EPOCH FROM o.leased_until) * 1000) AS leased_until_ms
    `);

    return extractRows(result).map((raw) => mapClaimedRow(raw, claimedAtMonotonicMs));
  }

  async function releaseUnstartedRows(rows: ClaimedOutboxRow[]): Promise<void> {
    if (rows.length === 0) return;
    const nowExpr = sqlNow();
    const idsByLease = new Map<string, string[]>();
    for (const row of rows) {
      const bucket = idsByLease.get(row.leasedUntilText);
      if (bucket) {
        bucket.push(row.id);
      } else {
        idsByLease.set(row.leasedUntilText, [row.id]);
      }
    }

    for (const [leasedUntilText, ids] of idsByLease) {
      await db
        .update(notificationOutbox)
        .set({
          status: 'pending',
          leasedUntil: null,
          updatedAt: nowExpr,
        })
        .where(
          and(
            inArray(notificationOutbox.id, ids),
            eq(notificationOutbox.status, 'processing'),
            sql`${notificationOutbox.leasedUntil} = CAST(${leasedUntilText} AS timestamptz)`,
          ),
        );
    }
  }

  async function cancelClaimedRow(
    row: ClaimedOutboxRow,
    reason: string,
  ): Promise<'cancelled' | 'lease_lost'> {
    const nowExpr = sqlNow();
    const updated = await db
      .update(notificationOutbox)
      .set({
        status: 'cancelled',
        leasedUntil: null,
        lastError: truncateError(reason),
        updatedAt: nowExpr,
      })
      .where(fencedLeaseCondition(row))
      .returning({ id: notificationOutbox.id });

    if (updated.length === 0) {
      logLeaseLost(row, 'cancelled');
      return 'lease_lost';
    }

    logger.info(
      {
        outboxId: row.id,
        siteId: row.siteId,
        submissionId: row.submissionId,
        deliveryMode: row.deliveryMode,
        reason,
      },
      'Cancelled outbox notification on pre-send re-check',
    );
    return 'cancelled';
  }

  async function processClaimedRow(row: ClaimedOutboxRow): Promise<OutboxRowOutcome> {
    if (isLeaseExpired(row)) {
      logLeaseExpired(row);
      return 'lease_lost';
    }

    const [site] = await db.select().from(sites).where(eq(sites.id, row.siteId)).limit(1);

    if (!site) {
      return await cancelClaimedRow(row, 'Site no longer exists.');
    }

    if (site.mode === 'disabled') {
      return await cancelClaimedRow(row, 'Site is disabled.');
    }

    if (row.deliveryMode === 'live') {
      if (!env.allowLiveDelivery) {
        return await cancelClaimedRow(row, 'Live email delivery is disabled in this environment.');
      }
      if (site.mode !== 'live') {
        return await cancelClaimedRow(row, 'Site is no longer in live mode.');
      }
      if (!site.notificationEmail || site.notificationEmail !== row.recipientEmail) {
        return await cancelClaimedRow(
          row,
          'Site notification email no longer matches outbox recipient.',
        );
      }
    } else {
      if (!row.testRecipientId) {
        return await cancelClaimedRow(row, 'Demo outbox row is missing test recipient.');
      }

      const [recipient] = await db
        .select()
        .from(testRecipients)
        .where(eq(testRecipients.id, row.testRecipientId))
        .limit(1);

      if (!recipient) {
        return await cancelClaimedRow(row, 'Demo test recipient no longer exists.');
      }

      if (recipient.siteId !== row.siteId || recipient.email !== row.recipientEmail) {
        return await cancelClaimedRow(row, 'Demo test recipient does not match outbox target.');
      }

      if (recipient.revokedAt !== null) {
        return await cancelClaimedRow(row, 'Demo test recipient was revoked.');
      }

      if (recipient.expiresAt !== null && recipient.expiresAt.getTime() <= now().getTime()) {
        return await cancelClaimedRow(row, 'Demo test recipient has expired.');
      }
    }

    const [submission] = await db
      .select()
      .from(submissions)
      .where(eq(submissions.id, row.submissionId))
      .limit(1);

    if (!submission) {
      return await cancelClaimedRow(row, 'Submission record no longer exists.');
    }

    const rendered = renderSubmissionEmail({
      fromName: env.resendFromName,
      fromEmail: env.resendFromEmail,
      deliveryMode: row.deliveryMode,
      siteName: site.name,
      siteSlug: site.slug,
      timezone: site.timezone,
      referenceId: submission.referenceId,
      formType: submission.formType,
      customerName: submission.customerName,
      customerContact: submission.customerContact,
      customerEmail: submission.customerEmail,
      notes: submission.notes,
      sourceUrl: submission.sourceUrl,
      payload: submission.payload,
      submittedAt: submission.createdAt,
    });

    if (isLeaseExpired(row)) {
      logLeaseExpired(row);
      return 'lease_lost';
    }

    let sendResult: ResendSendResult;
    try {
      sendResult = await resend.sendEmail({
        idempotencyKey: row.id,
        from: rendered.from,
        to: row.recipientEmail,
        replyTo: rendered.replyTo,
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
      });
    } catch {
      sendResult = {
        ok: false,
        retryable: true,
        error: 'Unexpected error while invoking Resend client.',
      };
    }

    const nowExpr = sqlNow();
    const nextAttempts = Math.min(row.attempts + 1, row.maxAttempts);

    if (sendResult.ok) {
      const updated = await db
        .update(notificationOutbox)
        .set({
          status: 'sent',
          attempts: nextAttempts,
          sentAt: nowExpr,
          providerMessageId: sendResult.messageId,
          leasedUntil: null,
          lastError: null,
          updatedAt: nowExpr,
        })
        .where(fencedLeaseCondition(row))
        .returning({ id: notificationOutbox.id });

      if (updated.length === 0) {
        logLeaseLost(row, 'sent');
        return 'lease_lost';
      }

      logger.info(
        {
          outboxId: row.id,
          siteId: row.siteId,
          submissionId: row.submissionId,
          deliveryMode: row.deliveryMode,
          attempts: nextAttempts,
          providerMessageId: sendResult.messageId,
        },
        'Delivered outbox email notification',
      );
      return 'sent';
    }

    if (sendResult.retryable && row.attempts + 1 < row.maxAttempts) {
      const backoffMs = computeOutboxRetryBackoffMs({
        attempts: row.attempts,
        baseBackoffMs,
        backoffMultiplier,
        maxBackoffMs,
        jitterRatio,
        retryAfterMs: sendResult.retryAfterMs,
        random,
      });

      const updated = await db
        .update(notificationOutbox)
        .set({
          status: 'pending',
          attempts: row.attempts + 1,
          nextAttemptAt: sql`${nowExpr} + (CAST(${backoffMs} AS double precision) * interval '1 millisecond')`,
          leasedUntil: null,
          lastError: truncateError(sendResult.error),
          updatedAt: nowExpr,
        })
        .where(fencedLeaseCondition(row))
        .returning({ id: notificationOutbox.id });

      if (updated.length === 0) {
        logLeaseLost(row, 'pending');
        return 'lease_lost';
      }

      logger.warn(
        {
          outboxId: row.id,
          siteId: row.siteId,
          submissionId: row.submissionId,
          deliveryMode: row.deliveryMode,
          attempts: row.attempts + 1,
          maxAttempts: row.maxAttempts,
          statusCode: sendResult.statusCode,
          backoffMs,
        },
        'Outbox delivery failed with retryable error; scheduled retry',
      );
      return 'retried';
    }

    const finalAttempts = sendResult.retryable ? row.maxAttempts : nextAttempts;
    const updated = await db
      .update(notificationOutbox)
      .set({
        status: 'dead_letter',
        attempts: finalAttempts,
        leasedUntil: null,
        lastError: truncateError(sendResult.error),
        updatedAt: nowExpr,
      })
      .where(fencedLeaseCondition(row))
      .returning({ id: notificationOutbox.id });

    if (updated.length === 0) {
      logLeaseLost(row, 'dead_letter');
      return 'lease_lost';
    }

    logger.error(
      {
        outboxId: row.id,
        siteId: row.siteId,
        submissionId: row.submissionId,
        deliveryMode: row.deliveryMode,
        attempts: finalAttempts,
        maxAttempts: row.maxAttempts,
        statusCode: sendResult.statusCode,
        retryable: sendResult.retryable,
      },
      'Outbox delivery permanently failed; moved to dead_letter',
    );
    return 'dead_letter';
  }

  async function scheduleNextWake(): Promise<void> {
    if (stopped) {
      clearWakeTimer();
      return;
    }

    const nowExpr = sqlNow();
    const result = await db.execute(sql`
      SELECT
        next_wake_at,
        EXTRACT(EPOCH FROM (next_wake_at - ${nowExpr})) * 1000 AS delay_ms
      FROM (
        SELECT LEAST(
          (SELECT MIN(next_attempt_at) FROM notification_outbox WHERE status = 'pending'),
          (SELECT MIN(leased_until) FROM notification_outbox WHERE status = 'processing')
        ) AS next_wake_at
      ) AS wake
    `);

    const firstRow = extractRows(result)[0];
    if (!firstRow || firstRow.next_wake_at === null || firstRow.next_wake_at === undefined) {
      clearWakeTimer();
      return;
    }

    const rawDelayMs = Number(firstRow.delay_ms ?? MIN_WAKE_DELAY_MS);
    const delayMs = Number.isFinite(rawDelayMs) ? rawDelayMs : MIN_WAKE_DELAY_MS;
    scheduleTimerWithDelay(delayMs);
  }

  async function executeDrainLoop(): Promise<OutboxDrainSummary> {
    const summary: OutboxDrainSummary = {
      reclaimed: 0,
      claimed: 0,
      sent: 0,
      retried: 0,
      deadLettered: 0,
      cancelled: 0,
    };

    try {
      while (!stopped) {
        pendingNudge = false;

        const reclaimed = await reclaimExpiredLeases();
        summary.reclaimed += reclaimed;

        if (stopped) break;

        const batch = await claimPendingBatch();
        summary.claimed += batch.length;

        for (let i = 0; i < batch.length; i += 1) {
          if (stopped) {
            await releaseUnstartedRows(batch.slice(i));
            break;
          }

          const row = batch[i]!;
          const outcome = await processClaimedRow(row);
          if (outcome === 'sent') summary.sent += 1;
          else if (outcome === 'retried') summary.retried += 1;
          else if (outcome === 'dead_letter') summary.deadLettered += 1;
          else if (outcome === 'cancelled') summary.cancelled += 1;
        }

        if (stopped) break;

        if (batch.length < batchSize && !pendingNudge) {
          break;
        }
      }

      if (!stopped) {
        await scheduleNextWake();
      } else {
        clearWakeTimer();
      }
    } finally {
      isDraining = false;
      activeDrainPromise = null;
    }

    if (!stopped && pendingNudge) {
      pendingNudge = false;
      nudge();
    }

    return summary;
  }

  async function drainOnce(): Promise<OutboxDrainSummary> {
    if (stopped) {
      return {
        reclaimed: 0,
        claimed: 0,
        sent: 0,
        retried: 0,
        deadLettered: 0,
        cancelled: 0,
      };
    }

    clearWakeTimer();

    if (isDraining && activeDrainPromise) {
      pendingNudge = true;
      await activeDrainPromise;
      if (stopped) {
        return {
          reclaimed: 0,
          claimed: 0,
          sent: 0,
          retried: 0,
          deadLettered: 0,
          cancelled: 0,
        };
      }
      if (isDraining && activeDrainPromise) {
        return activeDrainPromise;
      }
    }

    isDraining = true;
    const promise = executeDrainLoop();
    activeDrainPromise = promise;
    return promise;
  }

  function nudge(): void {
    if (stopped) return;
    if (isDraining) {
      pendingNudge = true;
      return;
    }
    void drainOnce().catch((err: unknown) => {
      logger.error({ err }, 'Outbox worker drain failed');
      if (!stopped) {
        scheduleTimerWithDelay(Math.max(1_000, Math.min(maxBackoffMs, baseBackoffMs)));
      }
    });
  }

  async function start(): Promise<void> {
    stopped = false;
    try {
      await drainOnce();
    } catch (err) {
      logger.error({ err }, 'Outbox worker boot sweep failed');
      if (!stopped) {
        scheduleTimerWithDelay(Math.max(1_000, Math.min(maxBackoffMs, baseBackoffMs)));
      }
    }
  }

  async function stop(timeoutMs = shutdownDrainTimeoutMs): Promise<void> {
    stopped = true;
    pendingNudge = false;
    clearWakeTimer();

    const inFlight = activeDrainPromise;
    if (!inFlight || timeoutMs <= 0) {
      return;
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        inFlight.catch(() => undefined),
        new Promise<void>((resolve) => {
          timeoutHandle = setTimeout(resolve, timeoutMs);
          timeoutHandle.unref();
        }),
      ]);
    } finally {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  return {
    start,
    nudge,
    drainOnce,
    stop,
    hasPendingTimer: () => wakeTimer !== null,
  };
}
