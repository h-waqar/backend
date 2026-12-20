import type { FastifyBaseLogger } from 'fastify';
import type { AppDatabase } from '../db/client.js';
import {
  notificationDeliveries,
  type DeliveryStatus,
  type LeadRow,
  type NotificationDeliveryRow,
  type TenantRow,
} from '../db/schema.js';
import { parseDiscordWebhookUrl } from '../lib/webhook-url.js';
import { getNiche } from '../niches/registry.js';
import type { DiscordWebhookPayload } from '../niches/types.js';

export type FetchLike = typeof fetch;

export interface NotificationDispatcherOptions {
  db: AppDatabase;
  logger: FastifyBaseLogger;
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
  enqueue(lead: LeadRow, tenant: TenantRow): void {
    const task = this.dispatch(lead, tenant, { isReplay: false, forceSandbox: false })
      .then(() => undefined)
      .catch((err) => {
        this.options.logger.error(
          { err, leadId: lead.id, siteSlug: tenant.slug },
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
   * recorded audit rows. Still enforces the hard sandbox invariant.
   */
  async replay(
    lead: LeadRow,
    tenant: TenantRow,
    opts: { forceSandbox?: boolean } = {},
  ): Promise<NotificationDeliveryRow[]> {
    return this.dispatch(lead, tenant, {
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
    tenant: TenantRow,
    opts: { isReplay: boolean; forceSandbox: boolean },
  ): Promise<NotificationDeliveryRow[]> {
    if (tenant.routingMode === 'disabled') {
      return [];
    }

    // HARD PRE-SALE SAFETY INVARIANT:
    // Unless routingMode is explicitly 'live' AND forceSandbox is false,
    // NEVER read or invoke tenant.notificationConfig.discord.liveWebhookUrl.
    const effectiveEnv: 'sandbox' | 'live' =
      tenant.routingMode === 'live' && !opts.forceSandbox ? 'live' : 'sandbox';

    const niche = getNiche(tenant.niche);
    const payload = this.buildDiscordPayload(lead, tenant, effectiveEnv, opts.isReplay, niche);
    const recorded: NotificationDeliveryRow[] = [];

    if (effectiveEnv === 'sandbox') {
      const rawSandboxUrl =
        tenant.notificationConfig.discord?.sandboxWebhookUrl ??
        this.options.defaultSandboxWebhookUrl;

      if (!rawSandboxUrl) {
        const row = await this.recordDelivery({
          leadId: lead.id,
          tenantId: tenant.id,
          channel: 'sink',
          targetEnv: 'sandbox',
          destinationLabel: 'sink:sandbox-no-webhook',
          status: 'suppressed_sandbox',
          httpStatus: null,
          providerMessageId: null,
          errorMessage: null,
          attemptCount: 1,
        });
        this.options.logger.info(
          { leadId: lead.id, referenceId: lead.referenceId, siteSlug: tenant.slug },
          'Sandbox lead recorded to sink (no sandbox Discord webhook configured)',
        );
        recorded.push(row);
        return recorded;
      }

      const parsed = parseDiscordWebhookUrl(rawSandboxUrl);
      if (!parsed) {
        const row = await this.recordDelivery({
          leadId: lead.id,
          tenantId: tenant.id,
          channel: 'discord',
          targetEnv: 'sandbox',
          destinationLabel: 'discord:webhook/invalid',
          status: 'failed',
          httpStatus: null,
          providerMessageId: null,
          errorMessage: 'Configured sandbox Discord webhook URL is invalid.',
          attemptCount: 1,
        });
        recorded.push(row);
        return recorded;
      }

      const sendResult = await this.sendDiscordWebhook(parsed.url, payload);
      const row = await this.recordDelivery({
        leadId: lead.id,
        tenantId: tenant.id,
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

    // LIVE MODE
    const rawLiveUrl = tenant.notificationConfig.discord?.liveWebhookUrl ?? null;
    const parsedLive = rawLiveUrl ? parseDiscordWebhookUrl(rawLiveUrl) : null;

    if (!parsedLive) {
      const row = await this.recordDelivery({
        leadId: lead.id,
        tenantId: tenant.id,
        channel: 'discord',
        targetEnv: 'live',
        destinationLabel: rawLiveUrl ? 'discord:webhook/invalid' : 'discord:webhook/unconfigured',
        status: 'failed',
        httpStatus: null,
        providerMessageId: null,
        errorMessage: 'Tenant is in live mode but has no valid live Discord webhook URL.',
        attemptCount: 1,
      });
      recorded.push(row);
    } else {
      const sendResult = await this.sendDiscordWebhook(parsedLive.url, payload);
      const row = await this.recordDelivery({
        leadId: lead.id,
        tenantId: tenant.id,
        channel: 'discord',
        targetEnv: 'live',
        destinationLabel: parsedLive.maskedLabel,
        status: sendResult.ok ? 'sent' : 'failed',
        httpStatus: sendResult.httpStatus,
        providerMessageId: sendResult.providerMessageId,
        errorMessage: sendResult.errorMessage,
        attemptCount: sendResult.attemptCount,
      });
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
        niche: tenant.niche,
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
                ? `SANDBOX MODE — prospect was NOT notified • ${tenant.niche}/${tenant.slug}`
                : `LIVE MODE • ${tenant.niche}/${tenant.slug}`,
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
