import { z } from 'zod';
import type { PayloadParseResult, PayloadProfileDefinition } from '../types.js';
import {
  formatZodError,
  optionalEmailSchema,
  optionalSourceUrlSchema,
  submittedAtSchema,
  trimmedOptional,
  trimmedRequired,
} from '../car-detailing/schema.js';

/**
 * Template niche schema blueprint.
 * Copy `src/niches/_template/` to `src/niches/<your-niche>/`, customize the
 * domain fields below, and register the niche in `src/niches/registry.ts`.
 */
const templateLeadSchema = z.object({
  siteSlug: trimmedRequired('Site identifier', 64),
  businessName: trimmedOptional(160),
  submittedAt: submittedAtSchema,
  sourceUrl: optionalSourceUrlSchema,
  notes: trimmedOptional(3000),
  honeypot: z.string().max(500).optional(),
  customer: z.object({
    name: trimmedRequired('Your name', 120),
    contact: trimmedRequired('Contact information', 160),
    email: optionalEmailSchema,
  }),
  scope: z.record(z.string(), z.unknown()).optional(),
});

export const templateGenericProfile: PayloadProfileDefinition = {
  profileKey: 'template.generic',
  description: 'Generic lead payload blueprint for onboarding a new niche.',
  parse(raw: unknown): PayloadParseResult {
    const parsed = templateLeadSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, message: formatZodError(parsed.error) };
    }
    const d = parsed.data;
    return {
      ok: true,
      data: {
        siteSlug: d.siteSlug,
        businessName: d.businessName,
        submittedAt: d.submittedAt,
        sourceUrl: d.sourceUrl,
        notes: d.notes,
        customer: {
          name: d.customer.name,
          contact: d.customer.contact,
          email: d.customer.email,
        },
        details: {
          ...(d.scope ? { scope: d.scope } : {}),
        },
      },
    };
  },
};
