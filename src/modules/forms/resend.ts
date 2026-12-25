import type { DeliveryMode } from '../../db/schema.js';
import { isValidIanaTimeZone } from '../../lib/env.js';
import { sanitizeReplyToEmail } from './schemas.js';

export const RESEND_API_URL = 'https://api.resend.com/emails';

const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 3_600_000;
const SAFE_ERROR_CODE_PATTERN = /^[a-z0-9_.-]{1,64}$/i;
const PHONE_CANDIDATE_PATTERN = /^\+?[\d\s().-]{7,25}$/;
const PHONE_HREF_PATTERN = /^\+?\d{7,15}$/;
// eslint-disable-next-line no-control-regex
const HEADER_UNSAFE_PATTERN = /[\r\n\x00-\x1f\x7f]+/g;

export interface ResendEmailPayload {
  idempotencyKey: string;
  from: string;
  to: string;
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
}

export type ResendSendResult =
  | {
      ok: true;
      messageId: string | null;
    }
  | {
      ok: false;
      retryable: boolean;
      statusCode?: number;
      retryAfterMs?: number;
      error: string;
    };

export interface ResendClient {
  sendEmail(email: ResendEmailPayload): Promise<ResendSendResult>;
}

export interface CreateResendClientOptions {
  apiKey: string | null | undefined;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
}

export interface RenderSubmissionEmailParams {
  fromName: string;
  fromEmail: string;
  deliveryMode: DeliveryMode;
  siteName: string;
  siteSlug: string;
  timezone: string;
  referenceId: string;
  formType: string;
  customerName: string;
  customerContact: string;
  customerEmail: string | null;
  notes: string | null;
  sourceUrl: string | null;
  payload: Record<string, unknown>;
  submittedAt: Date | string;
}

export interface RenderedSubmissionEmail {
  from: string;
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function stripHeaderUnsafe(value: string): string {
  return value.replace(HEADER_UNSAFE_PATTERN, ' ').replace(/\s+/g, ' ').trim();
}

function clampRetryAfterMs(ms: number): number {
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(ms)));
}

function parseRetryAfterMs(headerValue: string | null, now: () => Date): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return undefined;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return clampRetryAfterMs(seconds * 1000);
    }
    return undefined;
  }

  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    return clampRetryAfterMs(targetMs - now().getTime());
  }

  return undefined;
}

function extractSafeResendErrorCode(rawJson: unknown): string | null {
  if (rawJson === null || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
    return null;
  }
  const name = (rawJson as Record<string, unknown>).name;
  if (typeof name === 'string' && SAFE_ERROR_CODE_PATTERN.test(name.trim())) {
    return name.trim();
  }
  return null;
}

function isTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.name === 'TimeoutError' || err.name === 'AbortError';
}

export function createResendClient(options: CreateResendClientOptions): ResendClient {
  const apiKey = options.apiKey?.trim() ?? '';
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const now = options.now ?? (() => new Date());

  return {
    async sendEmail(email: ResendEmailPayload): Promise<ResendSendResult> {
      if (apiKey.length === 0) {
        return {
          ok: false,
          retryable: false,
          error: 'RESEND_API_KEY is not configured.',
        };
      }

      const safeReplyTo = sanitizeReplyToEmail(email.replyTo);
      const body: Record<string, unknown> = {
        from: stripHeaderUnsafe(email.from),
        to: [email.to],
        ...(safeReplyTo ? { reply_to: safeReplyTo } : {}),
        subject: stripHeaderUnsafe(email.subject),
        text: email.text,
        html: email.html,
      };

      let response: Response;
      try {
        response = await fetchImpl(RESEND_API_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': email.idempotencyKey,
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        return {
          ok: false,
          retryable: true,
          error: isTimeoutError(err)
            ? 'Resend API request timed out.'
            : 'Resend API network error.',
        };
      }

      if (response.ok) {
        let messageId: string | null = null;
        try {
          const parsed = (await response.json()) as unknown;
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const id = (parsed as Record<string, unknown>).id;
            if (typeof id === 'string' && id.trim().length > 0) {
              messageId = id.trim();
            }
          }
        } catch {
          // 2xx without JSON body still indicates accepted delivery
        }
        return {
          ok: true,
          messageId,
        };
      }

      const statusCode = response.status;
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), now);

      if (statusCode === 429) {
        return {
          ok: false,
          retryable: true,
          statusCode,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          error: 'Resend API rate limited (HTTP 429).',
        };
      }

      if (statusCode >= 500) {
        return {
          ok: false,
          retryable: true,
          statusCode,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          error: `Resend API temporary failure (HTTP ${statusCode}).`,
        };
      }

      let safeCode: string | null = null;
      try {
        const parsed = (await response.json()) as unknown;
        safeCode = extractSafeResendErrorCode(parsed);
      } catch {
        // Ignore unparseable error bodies to avoid leaking unexpected data
      }

      if (statusCode === 409 && safeCode === 'concurrent_idempotent_requests') {
        return {
          ok: false,
          retryable: true,
          statusCode,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          error: 'Resend API concurrent idempotent request in flight (HTTP 409).',
        };
      }

      return {
        ok: false,
        retryable: false,
        statusCode,
        error: `Resend API rejected request (HTTP ${statusCode}${safeCode ? `: ${safeCode}` : ''}).`,
      };
    },
  };
}

function formatSubmittedTimestamp(submittedAt: Date | string, timezone: string): string {
  const date = submittedAt instanceof Date ? submittedAt : new Date(submittedAt);
  if (Number.isNaN(date.getTime())) {
    return 'Unknown timestamp';
  }

  const targetTz = isValidIanaTimeZone(timezone) ? timezone : 'UTC';
  try {
    const formatted = new Intl.DateTimeFormat('en-US', {
      timeZone: targetTz,
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZoneName: 'short',
    }).format(date);
    return `${formatted} (${targetTz})`;
  } catch {
    const fallback = new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZoneName: 'short',
    }).format(date);
    return `${fallback} (UTC)`;
  }
}

function formatPayloadFieldValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '[unserializable]';
  }
}

function buildSafeTelHref(contact: string): string | null {
  const trimmed = contact.trim();
  if (!PHONE_CANDIDATE_PATTERN.test(trimmed)) return null;
  const normalized = trimmed.replace(/[\s().-]+/g, '');
  if (!PHONE_HREF_PATTERN.test(normalized)) return null;
  return `tel:${normalized}`;
}

function buildSafeHttpUrl(rawUrl: string | null): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}

function renderContactHtml(contact: string): string {
  const safeEmail = sanitizeReplyToEmail(contact);
  if (safeEmail) {
    return `<a href="mailto:${escapeHtml(safeEmail)}">${escapeHtml(contact)}</a>`;
  }
  const telHref = buildSafeTelHref(contact);
  if (telHref) {
    return `<a href="${escapeHtml(telHref)}">${escapeHtml(contact)}</a>`;
  }
  return escapeHtml(contact);
}

export function renderSubmissionEmail(
  params: RenderSubmissionEmailParams,
): RenderedSubmissionEmail {
  const cleanFromName =
    stripHeaderUnsafe(params.fromName).replace(/[<>"]/g, '').trim() || 'Site Notifications';
  const cleanFromEmail = stripHeaderUnsafe(params.fromEmail);
  const from = `${cleanFromName} <${cleanFromEmail}>`;

  const bareReferenceId = stripHeaderUnsafe(params.referenceId).replace(/^#+/, '');
  const cleanFormType = stripHeaderUnsafe(params.formType);
  const cleanSiteName = stripHeaderUnsafe(params.siteName);
  const subjectPrefix = params.deliveryMode === 'demo' ? '[DEMO] ' : '';
  const subject = `${subjectPrefix}New ${cleanFormType} submission (${bareReferenceId}) — ${cleanSiteName}`;

  const replyTo = sanitizeReplyToEmail(params.customerEmail) ?? undefined;
  const formattedTime = formatSubmittedTimestamp(params.submittedAt, params.timezone);
  const safeSourceUrl = buildSafeHttpUrl(params.sourceUrl);

  const payloadEntries = Object.entries(params.payload)
    .filter(([, value]) => value !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const textLines: string[] = [];
  if (params.deliveryMode === 'demo') {
    textLines.push('[DEMO MODE] This notification was sent to an allowlisted test recipient.');
    textLines.push('');
  }
  textLines.push(`New ${cleanFormType} submission for ${cleanSiteName}`);
  textLines.push(`Reference ID: ${bareReferenceId}`);
  textLines.push(`Site: ${cleanSiteName} (${params.siteSlug})`);
  textLines.push(`Submitted: ${formattedTime}`);
  textLines.push('');
  textLines.push(`Name: ${params.customerName}`);
  textLines.push(`Contact: ${params.customerContact}`);
  if (replyTo) {
    textLines.push(`Email: ${replyTo}`);
  }
  if (safeSourceUrl) {
    textLines.push(`Source URL: ${safeSourceUrl}`);
  }
  if (params.notes) {
    textLines.push('');
    textLines.push('Notes:');
    textLines.push(params.notes);
  }
  if (payloadEntries.length > 0) {
    textLines.push('');
    textLines.push('Additional Details:');
    for (const [key, value] of payloadEntries) {
      textLines.push(`- ${key}: ${formatPayloadFieldValue(value)}`);
    }
  }

  const demoBannerHtml =
    params.deliveryMode === 'demo'
      ? `<div style="background:#fef3c7;border:1px solid #f59e0b;color:#92400e;padding:10px 14px;border-radius:6px;margin-bottom:16px;font-size:13px;"><strong>DEMO MODE:</strong> Sent to an allowlisted test recipient only.</div>`
      : '';

  const emailRowHtml = replyTo
    ? `<tr><td style="padding:6px 12px 6px 0;color:#52525b;font-weight:600;vertical-align:top;">Email</td><td style="padding:6px 0;"><a href="mailto:${escapeHtml(replyTo)}">${escapeHtml(replyTo)}</a></td></tr>`
    : '';

  const sourceUrlRowHtml = safeSourceUrl
    ? `<tr><td style="padding:6px 12px 6px 0;color:#52525b;font-weight:600;vertical-align:top;">Source URL</td><td style="padding:6px 0;"><a href="${escapeHtml(safeSourceUrl)}" rel="noopener noreferrer">${escapeHtml(safeSourceUrl)}</a></td></tr>`
    : '';

  const notesHtml = params.notes
    ? `<div style="margin-top:16px;"><div style="font-size:13px;font-weight:600;color:#52525b;margin-bottom:6px;">Notes</div><div style="background:#f4f4f5;padding:12px;border-radius:6px;white-space:pre-wrap;font-size:14px;color:#18181b;">${escapeHtml(params.notes)}</div></div>`
    : '';

  const payloadHtml =
    payloadEntries.length > 0
      ? `<div style="margin-top:16px;"><div style="font-size:13px;font-weight:600;color:#52525b;margin-bottom:6px;">Additional Details</div><table style="border-collapse:collapse;width:100%;font-size:14px;">${payloadEntries
          .map(
            ([key, value]) =>
              `<tr><td style="padding:5px 12px 5px 0;color:#52525b;border-bottom:1px solid #e4e4e7;vertical-align:top;">${escapeHtml(key)}</td><td style="padding:5px 0;color:#18181b;border-bottom:1px solid #e4e4e7;word-break:break-word;">${escapeHtml(formatPayloadFieldValue(value))}</td></tr>`,
          )
          .join('')}</table></div>`
      : '';

  const html = [
    '<!doctype html>',
    '<html lang="en">',
    '<body style="margin:0;padding:24px;background:#fafafa;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#18181b;">',
    '<div style="max-width:600px;margin:0 auto;background:#ffffff;border:1px solid #e4e4e7;border-radius:8px;padding:24px;">',
    demoBannerHtml,
    `<h2 style="margin:0 0 4px 0;font-size:18px;color:#18181b;">New ${escapeHtml(cleanFormType)} submission</h2>`,
    `<p style="margin:0 0 16px 0;font-size:13px;color:#52525b;">${escapeHtml(cleanSiteName)} &middot; Reference <strong>${escapeHtml(bareReferenceId)}</strong></p>`,
    '<table style="border-collapse:collapse;width:100%;font-size:14px;">',
    `<tr><td style="padding:6px 12px 6px 0;color:#52525b;font-weight:600;vertical-align:top;width:120px;">Name</td><td style="padding:6px 0;">${escapeHtml(params.customerName)}</td></tr>`,
    `<tr><td style="padding:6px 12px 6px 0;color:#52525b;font-weight:600;vertical-align:top;">Contact</td><td style="padding:6px 0;">${renderContactHtml(params.customerContact)}</td></tr>`,
    emailRowHtml,
    `<tr><td style="padding:6px 12px 6px 0;color:#52525b;font-weight:600;vertical-align:top;">Submitted</td><td style="padding:6px 0;">${escapeHtml(formattedTime)}</td></tr>`,
    sourceUrlRowHtml,
    '</table>',
    notesHtml,
    payloadHtml,
    '</div>',
    '</body>',
    '</html>',
  ].join('');

  return {
    from,
    ...(replyTo ? { replyTo } : {}),
    subject,
    text: textLines.join('\n'),
    html,
  };
}
