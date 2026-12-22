import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { AppDatabase } from '../db/client.js';
import {
  notificationDeliveries,
  tenantChannels,
  tenants,
  type ChannelEnvironment,
  type DeliveryStatus,
  type LeadRow,
  type NotificationDeliveryRow,
  type TenantRow,
} from '../db/schema.js';
import { decryptChannelSecret, SecretDecryptionError, type SecretKeyring } from '../lib/crypto.js';
import { parseDiscordWebhookUrl } from '../lib/webhook-url.js';
import { getNiche } from '../niches/registry.js';
import type { DiscordWebhookPayload } from '../niches/types.js';

export type FetchLike = typeof fetch;

export interface NotificationDispatcherOptions {
  db: AppDatabase;
  logger: FastifyBaseLogger;
  secretsKeyring: SecretKeyring;
  allowLiveDelivery: boolean;
  defaultSandboxWebhookUrl: string | null;
  internalAuditWebhookUrl: string | null;
  fetchImpl?: FetchLike;
  requestTimeoutMs?: number;
  retryDelayMs?: number;
}

interface DiscordSendResult {
  ok: boolean;
  httpStatus: number | null;
  providerMessageId: string | null;
  errorMessage: string | null;
  attemptCount: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class NotificationDispatcher {
  private readonly inFlight = new Set<Promise<void>>();
  private readonly fetchImpl: FetchLike;
  private readonly requestTimeoutMs: number;
  private readonly retryDelayMs: number;

  constructor(private readonly options: NotificationDispatcherOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 4_000;
    this.retryDelayMs = options.retryDelayMs ?? 500;
  }

  /**
   * Fires asynchronous notification delivery without blocking the HTTP lead
   * response (preserving the <12s frontend timeout budget). Tracked for
   * graceful Heroku SIGTERM drain.
   */
  enqueue(lead: LeadRow): void {
    const task = this.dispatch(lead, { isReplay: false, forceSandbox: false })
      .then(() => undefined)
      .catch((err) => {
        this.options.logger.error(
          { err, leadId: lead.id, siteSlug: lead.siteSlug },
          'Unhandled error during async notification dispatch',
        );
      });

    this.inFlight.add(task);
    void task.finally(() => {
      this.inFlight.delete(task);
    });
  }

  /**
   * Synchronously executes replay for the Admin API and returns the newly
   * recorded audit rows. Strictly enforces both tenant state AND
   * `lead.routingModeAtCapture === 'live'`.
   */
  async replay(
    lead: LeadRow,
    opts: { forceSandbox?: boolean } = {},
  ): Promise<NotificationDeliveryRow[]> {
    return this.dispatch(lead, {
      isReplay: true,
      forceSandbox: opts.forceSandbox ?? false,
    });
  }

  /**
   * Waits for all tracked in-flight deliveries up to `timeoutMs` (called on
   * Heroku SIGTERM graceful shutdown and in integration tests).
   */
  async drain(timeoutMs = 5_000): Promise<void> {
    if (this.inFlight.size === 0) return;
    const pending = Promise.allSettled([...this.inFlight]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    try {
      await Promise.race([pending, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async dispatch(
    lead: LeadRow,
    opts: { isReplay: boolean; forceSandbox: boolean },
  ): Promise<NotificationDeliveryRow[]> {
    // Re-read fresh tenant state from DB (never trust a cached/ingested snapshot)
    const [tenant] = await this.options.db
      .select()
      .from(tenants)
      .where(eq(tenants.id, lead.tenantId))
      .limit(1);

    if (!tenant || tenant.routingMode === 'disabled' || tenant.lifecycleStage === 'archived') {
      return [];
    }

    // MULTI-LAYER PRE-SALE SAFETY INVARIANT:
    // Live delivery requires ALL of:
    //   1. Not explicitly forced to sandbox
    //   2. Lead itself was captured in 'live' mode (prevents replaying old sandbox leads to real clients!)
    //   3. Tenant is currently 'live' AND lifecycle_stage === 'active'
    const wantsLive =
      !opts.forceSandbox &&
      lead.routingModeAtCapture === 'live' &&
      tenant.routingMode === 'live' &&
      tenant.lifecycleStage === 'active';

    const effectiveEnv: ChannelEnvironment = wantsLive ? 'live' : 'sandbox';
    const niche = getNiche(tenant.nicheSlug);
    const payload = this.buildDiscordPayload(lead, tenant, effectiveEnv, opts.isReplay, niche);
    const recorded: NotificationDeliveryRow[] = [];

    if (effectiveEnv === 'sandbox') {
      const [sandboxChannel] = await this.options.db
        .select()
        .from(tenantChannels)
        .where(
          and(
            eq(tenantChannels.tenantId, tenant.id),
            eq(tenantChannels.environment, 'sandbox'),
            eq(tenantChannels.provider, 'discord'),
            eq(tenantChannels.isEnabled, true),
            isNull(tenantChannels.revokedAt),
          ),
        )
        .limit(1);

      if (sandboxChannel) {
        const row = await this.deliverEncryptedChannel(lead, tenant, sandboxChannel, payload);
        recorded.push(row);
        return recorded;
      }

      const fallbackUrl = this.options.defaultSandboxWebhookUrl;
      if (!fallbackUrl) {
        const row = await this.recordDelivery({
          leadId: lead.id,
          tenantId: tenant.id,
          channelId: null,
          channel: 'sink',
          targetEnv: 'sandbox',
          destinationLabel: 'sink:sandbox-no-webhook',
          status: 'suppressed_sandbox',
          httpStatus: null,
          providerMessageId: null,
          errorMessage: null,
          attemptCount: 1,
        });
        recorded.push(row);
        return recorded;
      }

      const parsed = parseDiscordWebhookUrl(fallbackUrl);
      if (!parsed) {
        const row = await this.recordDelivery({
          leadId: lead.id,
          tenantId: tenant.id,
          channelId: null,
          channel: 'discord',
          targetEnv: 'sandbox',
          destinationLabel: 'discord:webhook/invalid',
          status: 'failed',
          httpStatus: null,
          providerMessageId: null,
          errorMessage: 'Configured default sandbox Discord webhook URL is invalid.',
          attemptCount: 1,
        });
        recorded.push(row);
        return recorded;
      }

      const sendResult = await this.sendDiscordWebhook(parsed.url, payload);
      const row = await this.recordDelivery({
        leadId: lead.id,
        tenantId: tenant.id,
        channelId: null,
        channel: 'discord',
        targetEnv: 'sandbox',
        destinationLabel: parsed.maskedLabel,
        status: sendResult.ok ? 'sent' : 'failed',
        httpStatus: sendResult.httpStatus,
        providerMessageId: sendResult.providerMessageId,
        errorMessage: sendResult.errorMessage,
        attemptCount: sendResult.attemptCount,
      });
      recorded.push(row);
      return recorded;
    }

    // LIVE MODE: First enforce the environment-level kill switch
    // (Staging / dev / Neon preview branches leave ALLOW_LIVE_DELIVERY=false)
    if (!this.options.allowLiveDelivery) {
      const row = await this.recordDelivery({
        leadId: lead.id,
        tenantId: tenant.id,
        channelId: null,
        channel: 'sink',
        targetEnv: 'live',
        destinationLabel: 'env:live-delivery-disabled',
        status: 'suppressed_env_killswitch',
        httpStatus: null,
        providerMessageId: null,
        errorMessage: 'Live delivery suppressed because ALLOW_LIVE_DELIVERY is not enabled.',
        attemptCount: 1,
      });
      recorded.push(row);
      return recorded;
    }

    const [liveChannel] = await this.options.db
      .select()
      .from(tenantChannels)
      .where(
        and(
          eq(tenantChannels.tenantId, tenant.id),
          eq(tenantChannels.environment, 'live'),
          eq(tenantChannels.provider, 'discord'),
          eq(tenantChannels.isEnabled, true),
          isNotNull(tenantChannels.verifiedAt),
          isNull(tenantChannels.revokedAt),
        ),
      )
      .limit(1);

    if (!liveChannel) {
      const row = await this.recordDelivery({
        leadId: lead.id,
        tenantId: tenant.id,
        channelId: null,
        channel: 'discord',
        targetEnv: 'live',
        destinationLabel: 'discord:webhook/unconfigured',
        status: 'failed',
        httpStatus: null,
        providerMessageId: null,
        errorMessage: 'Tenant is in live mode but has no active, verified live Discord channel.',
        attemptCount: 1,
      });
      recorded.push(row);
    } else {
      const row = await this.deliverEncryptedChannel(lead, tenant, liveChannel, payload);
      recorded.push(row);
    }

    // Optional internal audit mirror for live leads
    if (this.options.internalAuditWebhookUrl) {
      const parsedAudit = parseDiscordWebhookUrl(this.options.internalAuditWebhookUrl);
      if (parsedAudit) {
        const auditResult = await this.sendDiscordWebhook(parsedAudit.url, payload);
        const auditRow = await this.recordDelivery({
          leadId: lead.id,
          tenantId: tenant.id,
          channelId: null,
          channel: 'discord',
          targetEnv: 'live',
          destinationLabel: `audit:${parsedAudit.maskedLabel}`,
          status: auditResult.ok ? 'sent' : 'failed',
          httpStatus: auditResult.httpStatus,
          providerMessageId: auditResult.providerMessageId,
          errorMessage: auditResult.errorMessage,
          attemptCount: auditResult.attemptCount,
        });
        recorded.push(auditRow);
      }
    }

    return recorded;
  }

  private async deliverEncryptedChannel(
    lead: LeadRow,
    tenant: TenantRow,
    channelRow: typeof tenantChannels.$inferSelect,
    payload: DiscordWebhookPayload,
  ): Promise<NotificationDeliveryRow> {
    let decryptedUrl: string;
    try {
      decryptedUrl = decryptChannelSecret(
        {
          ciphertext: channelRow.secretCiphertext,
          nonce: channelRow.secretNonce,
          authTag: channelRow.secretAuthTag,
          keyVersion: channelRow.secretKeyVersion,
        },
        {
          tenantId: tenant.id,
          channelId: channelRow.id,
          environment: channelRow.environment,
          provider: channelRow.provider,
        },
        this.options.secretsKeyring,
      );
    } catch (err) {
      const message =
        err instanceof SecretDecryptionError ? err.message : 'Failed to decrypt channel secret.';
      return this.recordDelivery({
        leadId: lead.id,
        tenantId: tenant.id,
        channelId: channelRow.id,
        channel: channelRow.provider,
        targetEnv: channelRow.environment,
        destinationLabel: channelRow.destinationHint,
        status: 'failed',
        httpStatus: null,
        providerMessageId: null,
        errorMessage: message,
        attemptCount: 1,
      });
    }

    const parsed = parseDiscordWebhookUrl(decryptedUrl);
    if (!parsed) {
      return this.recordDelivery({
        leadId: lead.id,
        tenantId: tenant.id,
        channelId: channelRow.id,
        channel: channelRow.provider,
        targetEnv: channelRow.environment,
        destinationLabel: channelRow.destinationHint,
        status: 'failed',
        httpStatus: null,
        providerMessageId: null,
        errorMessage: 'Decrypted channel URL failed Discord webhook validation.',
        attemptCount: 1,
      });
    }

    const sendResult = await this.sendDiscordWebhook(parsed.url, payload);
    return this.recordDelivery({
      leadId: lead.id,
      tenantId: tenant.id,
      channelId: channelRow.id,
      channel: channelRow.provider,
      targetEnv: channelRow.environment,
      destinationLabel: channelRow.destinationHint,
      status: sendResult.ok ? 'sent' : 'failed',
      httpStatus: sendResult.httpStatus,
      providerMessageId: sendResult.providerMessageId,
      errorMessage: sendResult.errorMessage,
      attemptCount: sendResult.attemptCount,
    });
  }

  private buildDiscordPayload(
    lead: LeadRow,
    tenant: TenantRow,
    targetEnv: 'sandbox' | 'live',
    isReplay: boolean,
    niche: ReturnType<typeof getNiche>,
  ): DiscordWebhookPayload {
    const ctx = {
      targetEnv,
      isReplay,
      tenant: {
        slug: tenant.slug,
        niche: tenant.nicheSlug,
        displayName: tenant.displayName,
      },
      lead: {
        id: lead.id,
        referenceId: lead.referenceId,
        customerName: lead.customerName,
        customerContact: lead.customerContact,
        customerEmail: lead.customerEmail,
        sourceUrl: lead.sourceUrl,
        notes: lead.notes,
        submittedAt: lead.submittedAt,
        details: lead.details,
      },
    };

    if (niche) {
      return niche.formatDiscordEmbed(ctx);
    }

    const badge = targetEnv === 'sandbox' ? '[SANDBOX]' : '[LIVE]';
    const replayTag = isReplay ? ' [REPLAY]' : '';
    return {
      username: targetEnv === 'sandbox' ? 'Lead Capture (Sandbox)' : `${tenant.displayName} Leads`,
      embeds: [
        {
          title: `${badge}${replayTag} New Lead — ${tenant.displayName} (#${lead.referenceId})`,
          color: targetEnv === 'sandbox' ? 0xf59e0b : 0x10b981,
          fields: [
            {
              name: 'Customer',
              value: `**Name:** ${lead.customerName}\n**Contact:** ${lead.customerContact}`,
              inline: true,
            },
          ],
          footer: {
            text:
              targetEnv === 'sandbox'
                ? `SANDBOX MODE — prospect was NOT notified • ${tenant.nicheSlug}/${tenant.slug}`
                : `LIVE MODE • ${tenant.nicheSlug}/${tenant.slug}`,
          },
          timestamp: lead.submittedAt.toISOString(),
        },
      ],
    };
  }

  private async sendDiscordWebhook(
    webhookUrl: string,
    payload: DiscordWebhookPayload,
  ): Promise<DiscordSendResult> {
    const targetUrl = `${webhookUrl}?wait=true`;
    const maxAttempts = 2;

    let lastStatus: number | null = null;
    let lastError: string | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.requestTimeoutMs);

      try {
        const response = await this.fetchImpl(targetUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify(payload),
          redirect: 'error',
          signal: controller.signal,
        });

        lastStatus = response.status;

        if (response.ok) {
          let providerMessageId: string | null = null;
          try {
            const body = (await response.json()) as { id?: unknown };
            if (typeof body.id === 'string' && body.id.length > 0) {
              providerMessageId = body.id;
            }
          } catch {
            // 204 No Content or empty body is valid
          }
          return {
            ok: true,
            httpStatus: response.status,
            providerMessageId,
            errorMessage: null,
            attemptCount: attempt,
          };
        }

        const responseText = (await response.text().catch(() => '')).slice(0, 300);
        lastError = `Discord responded with HTTP ${response.status}${responseText ? `: ${responseText}` : ''}`;

        const retryable = response.status === 429 || response.status >= 500;
        if (retryable && attempt < maxAttempts) {
          await sleep(this.retryDelayMs);
          continue;
        }

        return {
          ok: false,
          httpStatus: lastStatus,
          providerMessageId: null,
          errorMessage: lastError,
          attemptCount: attempt,
        };
      } catch (err) {
        lastError =
          err instanceof Error
            ? err.name === 'AbortError'
              ? `Discord webhook timed out after ${this.requestTimeoutMs}ms`
              : err.message
            : 'Unknown Discord webhook error';

        if (attempt < maxAttempts) {
          await sleep(this.retryDelayMs);
          continue;
        }

        return {
          ok: false,
          httpStatus: lastStatus,
          providerMessageId: null,
          errorMessage: lastError,
          attemptCount: attempt,
        };
      } finally {
        clearTimeout(timeout);
      }
    }

    return {
      ok: false,
      httpStatus: lastStatus,
      providerMessageId: null,
      errorMessage: lastError ?? 'Discord delivery failed',
      attemptCount: maxAttempts,
    };
  }

  private async recordDelivery(input: {
    leadId: string;
    tenantId: string;
    channelId: string | null;
    channel: string;
    targetEnv: 'sandbox' | 'live';
    destinationLabel: string;
    status: DeliveryStatus;
    httpStatus: number | null;
    providerMessageId: string | null;
    errorMessage: string | null;
    attemptCount: number;
  }): Promise<NotificationDeliveryRow> {
    const [row] = await this.options.db
      .insert(notificationDeliveries)
      .values({
        leadId: input.leadId,
        tenantId: input.tenantId,
        channelId: input.channelId,
        channel: input.channel,
        targetEnv: input.targetEnv,
        destinationLabel: input.destinationLabel,
        status: input.status,
        httpStatus: input.httpStatus,
        providerMessageId: input.providerMessageId,
        errorMessage: input.errorMessage,
        attemptCount: input.attemptCount,
        completedAt: new Date(),
      })
      .returning();

    return row!;
  }
}
