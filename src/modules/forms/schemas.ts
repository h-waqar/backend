import { z } from 'zod';
import { normalizeSingleEmail } from '../../lib/env.js';

export const SITE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$/;
export const FORM_TYPE_PATTERN = /^[a-z][a-z0-9_-]{1,49}$/;
export const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7E]{8,128}$/;
export const MAX_PAYLOAD_DEPTH = 8;

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_EXCEPT_TAB_PATTERN = /[\x00-\x08\x0a-\x1f\x7f]/;

export const siteSlugParamSchema = z.string().regex(SITE_SLUG_PATTERN, 'Invalid site slug format.');

export const idempotencyKeyHeaderSchema = z
  .string()
  .trim()
  .regex(
    IDEMPOTENCY_KEY_PATTERN,
    'Idempotency-Key header must be 8-128 printable non-whitespace ASCII characters.',
  );

/**
 * Sanitizes a candidate Reply-To email address using strict single-address validation.
 * Returns `null` when blank, invalid, or containing control/CRLF characters.
 */
export function sanitizeReplyToEmail(email: string | null | undefined): string | null {
  if (typeof email !== 'string') return null;
  return normalizeSingleEmail(email);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validatePayloadValue(value: unknown, depth: number, maxDepth: number): string | null {
  if (typeof value === 'string') {
    if (value.includes('\0')) {
      return 'payload must not contain null bytes.';
    }
    return null;
  }

  if (value === null || typeof value === 'boolean') {
    return null;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return 'payload numbers must be finite.';
    }
    return null;
  }

  if (Array.isArray(value)) {
    if (depth >= maxDepth) {
      return `payload exceeds maximum nesting depth of ${maxDepth}.`;
    }
    for (const item of value) {
      const err = validatePayloadValue(item, depth + 1, maxDepth);
      if (err) return err;
    }
    return null;
  }

  if (typeof value === 'object') {
    if (depth >= maxDepth) {
      return `payload exceeds maximum nesting depth of ${maxDepth}.`;
    }
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      if (key.includes('\0')) {
        return 'payload keys must not contain null bytes.';
      }
      if (nested !== undefined) {
        const err = validatePayloadValue(nested, depth + 1, maxDepth);
        if (err) return err;
      }
    }
    return null;
  }

  return 'payload contains an unsupported value type.';
}

const customerEmailSchema = z
  .string()
  .nullable()
  .optional()
  .transform((value, ctx): string | null => {
    if (value === undefined || value === null) {
      return null;
    }
    if (CONTROL_CHAR_EXCEPT_TAB_PATTERN.test(value)) {
      ctx.addIssue({
        code: 'custom',
        message: 'customerEmail must be a valid single email address.',
      });
      return z.NEVER;
    }
    if (value.trim().length === 0) {
      return null;
    }
    const normalized = normalizeSingleEmail(value);
    if (!normalized) {
      ctx.addIssue({
        code: 'custom',
        message: 'customerEmail must be a valid single email address.',
      });
      return z.NEVER;
    }
    return normalized;
  });

const notesSchema = z
  .string()
  .nullable()
  .optional()
  .transform((value, ctx): string | null => {
    if (value === undefined || value === null) {
      return null;
    }
    if (value.includes('\0')) {
      ctx.addIssue({
        code: 'custom',
        message: 'notes must not contain null bytes.',
      });
      return z.NEVER;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return null;
    }
    if (trimmed.length > 4000) {
      ctx.addIssue({
        code: 'custom',
        message: 'notes must be at most 4000 characters.',
      });
      return z.NEVER;
    }
    return trimmed;
  });

const sourceUrlSchema = z
  .string()
  .nullable()
  .optional()
  .transform((value, ctx): string | null => {
    if (value === undefined || value === null) {
      return null;
    }
    if (CONTROL_CHAR_PATTERN.test(value)) {
      ctx.addIssue({
        code: 'custom',
        message: 'sourceUrl must be a valid http(s) URL.',
      });
      return z.NEVER;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return null;
    }
    if (trimmed.length > 1000) {
      ctx.addIssue({
        code: 'custom',
        message: 'sourceUrl must be at most 1000 characters.',
      });
      return z.NEVER;
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      ctx.addIssue({
        code: 'custom',
        message: 'sourceUrl must be a valid http(s) URL.',
      });
      return z.NEVER;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      ctx.addIssue({
        code: 'custom',
        message: 'sourceUrl must use http:// or https://.',
      });
      return z.NEVER;
    }
    return trimmed;
  });

const turnstileTokenSchema = z
  .string()
  .nullable()
  .optional()
  .transform((value, ctx): string | null => {
    if (value === undefined || value === null) {
      return null;
    }
    if (CONTROL_CHAR_PATTERN.test(value)) {
      ctx.addIssue({
        code: 'custom',
        message: 'turnstileToken contains invalid characters.',
      });
      return z.NEVER;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return null;
    }
    if (trimmed.length > 4096) {
      ctx.addIssue({
        code: 'custom',
        message: 'turnstileToken must be at most 4096 characters.',
      });
      return z.NEVER;
    }
    return trimmed;
  });

const payloadSchema = z
  .record(z.string(), z.unknown())
  .default({})
  .superRefine((value, ctx) => {
    if (!isPlainRecord(value)) {
      ctx.addIssue({
        code: 'custom',
        message: 'payload must be a plain JSON object.',
      });
      return;
    }
    const err = validatePayloadValue(value, 0, MAX_PAYLOAD_DEPTH);
    if (err) {
      ctx.addIssue({
        code: 'custom',
        message: err,
      });
    }
  });

export const formSubmissionBodySchema = z.object({
  formType: z
    .string()
    .trim()
    .regex(
      FORM_TYPE_PATTERN,
      'formType must be 2-50 lowercase characters starting with a letter (a-z, 0-9, _, -).',
    )
    .default('contact'),
  customerName: z
    .string()
    .refine((v) => !v.includes('\0'), 'customerName must not contain null bytes.')
    .trim()
    .min(1, 'customerName is required.')
    .max(160, 'customerName must be at most 160 characters.'),
  customerContact: z
    .string()
    .refine((v) => !v.includes('\0'), 'customerContact must not contain null bytes.')
    .trim()
    .min(1, 'customerContact is required.')
    .max(160, 'customerContact must be at most 160 characters.'),
  customerEmail: customerEmailSchema,
  notes: notesSchema,
  payload: payloadSchema,
  sourceUrl: sourceUrlSchema,
  turnstileToken: turnstileTokenSchema,
  honeypot: z.string().max(500, 'honeypot must be at most 500 characters.').optional().nullable(),
});

export type FormSubmissionBody = z.output<typeof formSubmissionBodySchema>;

export function formatZodError(err: z.ZodError): string {
  const parts: string[] = [];
  for (const issue of err.issues) {
    const path = issue.path.map(String).join('.');
    const message = issue.message.trim();
    const formatted =
      path.length > 0 && !message.toLowerCase().startsWith(path.toLowerCase())
        ? `${path}: ${message}`
        : message;
    if (formatted.length > 0 && !parts.includes(formatted)) {
      parts.push(formatted);
    }
    if (parts.length >= 3) break;
  }
  return parts.length > 0 ? parts.join('; ') : 'Invalid request payload.';
}
