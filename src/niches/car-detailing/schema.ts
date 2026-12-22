import { z } from 'zod';
import type { PayloadParseResult, PayloadProfileDefinition } from '../types.js';

export function trimmedRequired(label: string, max = 200) {
  return z
    .string({ error: `${label} is required.` })
    .trim()
    .min(1, `${label} is required.`)
    .max(max, `${label} must be ${max} characters or fewer.`);
}

export function trimmedOptional(max = 2000) {
  return z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((value) => (value && value.length > 0 ? value : null));
}

/**
 * Accepts undefined, null, or "" (normalizing blank strings to null) — required
 * for sites like `dgn` that serialize an empty email input as `""`.
 */
export const optionalEmailSchema = z
  .string()
  .nullish()
  .transform((value) => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim().toLowerCase();
    return trimmed.length > 0 ? trimmed : null;
  })
  .refine(
    (value) => value === null || z.email().safeParse(value).success,
    'Please enter a valid email address.',
  );

export const optionalSourceUrlSchema = z
  .string()
  .nullish()
  .transform((value) => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  })
  .refine((value) => {
    if (value === null) return true;
    if (value.length > 1000) return false;
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'Source URL must be a valid http or https URL.');

export const submittedAtSchema = z
  .string()
  .nullish()
  .transform((value, ctx) => {
    if (!value || value.trim().length === 0) {
      return new Date();
    }
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      ctx.addIssue({
        code: 'custom',
        message: 'submittedAt must be a valid ISO-8601 timestamp.',
      });
      return z.NEVER;
    }
    return parsed;
  });

export const baseDetailingEnvelopeShape = {
  siteSlug: trimmedRequired('Site identifier', 64),
  businessName: trimmedOptional(160),
  submittedAt: submittedAtSchema,
  sourceUrl: optionalSourceUrlSchema,
  notes: trimmedOptional(3000),
  honeypot: z.string().max(500).optional(),
};

export function formatZodError(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) {
    return 'Invalid request payload. Please check your entries and try again.';
  }
  if (first.message && first.message !== 'Invalid input') {
    return first.message;
  }
  const path = first.path.join('.');
  return path ? `Invalid value for ${path}.` : 'Invalid request payload.';
}

const genericDetailingSchema = z.object({
  ...baseDetailingEnvelopeShape,
  customer: z
    .object({
      name: trimmedRequired('Customer name', 120),
      contact: trimmedRequired('Contact information', 160),
      email: optionalEmailSchema,
      preferredChannel: trimmedOptional(64),
    })
    .passthrough(),
  vehicle: z
    .object({
      model: trimmedRequired('Vehicle model', 160),
      sizeClass: trimmedOptional(80),
      ownership: trimmedOptional(120),
    })
    .passthrough()
    .optional(),
  scope: z.record(z.string(), z.unknown()).optional(),
  dropoffWindow: trimmedOptional(160),
});

export const genericDetailingProfile: PayloadProfileDefinition = {
  profileKey: 'car-detailing.generic',
  description: 'Generic car-detailing lead payload for newly onboarded shops.',
  parse(raw: unknown): PayloadParseResult {
    const parsed = genericDetailingSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, message: formatZodError(parsed.error) };
    }
    const data = parsed.data;
    const { name, contact, email, ...customerExtra } = data.customer;
    const details: Record<string, unknown> = {};
    if (data.vehicle) details.vehicle = data.vehicle;
    if (data.scope) details.scope = data.scope;
    if (data.dropoffWindow) details.dropoffWindow = data.dropoffWindow;
    if (Object.keys(customerExtra).length > 0) details.customerExtra = customerExtra;

    return {
      ok: true,
      data: {
        siteSlug: data.siteSlug,
        businessName: data.businessName,
        submittedAt: data.submittedAt,
        sourceUrl: data.sourceUrl,
        notes: data.notes,
        customer: {
          name,
          contact,
          email,
          extra: Object.keys(customerExtra).length > 0 ? customerExtra : undefined,
        },
        details,
      },
    };
  },
};
