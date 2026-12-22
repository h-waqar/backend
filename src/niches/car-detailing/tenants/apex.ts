import { z } from 'zod';
import type { PayloadParseResult, TenantSeedDefinition } from '../../types.js';
import {
  baseDetailingEnvelopeShape,
  formatZodError,
  trimmedOptional,
  trimmedRequired,
} from '../schema.js';

const apexPayloadSchema = z.object({
  ...baseDetailingEnvelopeShape,
  customer: z.object({
    name: trimmedRequired('Your name', 120),
    contact: trimmedRequired('Contact information', 160),
    preferredChannel: trimmedOptional(64),
  }),
  vehicle: z.object({
    model: trimmedRequired('Vehicle model', 160),
    ownership: trimmedOptional(120),
  }),
  scope: z.object({
    services: z
      .array(trimmedRequired('Service', 120))
      .min(1, 'Please select at least one service.')
      .max(25),
  }),
});

export const apexTenant: TenantSeedDefinition = {
  slug: 'apex',
  niche: 'car-detailing',
  displayName: 'Apex Ceramic Studio',
  payloadProfile: 'car-detailing.apex',
  referencePrefix: 'APX',
  defaultLifecycleStage: 'demo',
  defaultRoutingMode: 'sandbox',
  bootstrapHostnames: ['demo.v3.cardetailing.hwaqar.me'],
  profile: {
    profileKey: 'car-detailing.apex',
    description: 'Apex Ceramic Studio flagship demo lead payload.',
    parse(raw: unknown): PayloadParseResult {
      const parsed = apexPayloadSchema.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, message: formatZodError(parsed.error) };
      }
      const d = parsed.data;
      const customerExtra = d.customer.preferredChannel
        ? { preferredChannel: d.customer.preferredChannel }
        : undefined;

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
            email: null,
            extra: customerExtra,
          },
          details: {
            ...(customerExtra ? { customerExtra } : {}),
            vehicle: {
              model: d.vehicle.model,
              ...(d.vehicle.ownership ? { ownership: d.vehicle.ownership } : {}),
            },
            scope: {
              services: d.scope.services,
            },
          },
        },
      };
    },
  },
};
