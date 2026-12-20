import { z } from 'zod';
import type { PayloadParseResult, TenantSeedDefinition } from '../../types.js';
import { baseDetailingEnvelopeShape, formatZodError, trimmedRequired } from '../schema.js';

const gwerkzPayloadSchema = z.object({
  ...baseDetailingEnvelopeShape,
  customer: z.object({
    name: trimmedRequired('Your name', 120),
    contact: trimmedRequired('Phone or email', 160),
  }),
  vehicle: z.object({
    model: trimmedRequired('Vehicle model', 160),
  }),
  scope: z.object({
    service: trimmedRequired('Service selection', 160),
  }),
});

export const gwerkzTenant: TenantSeedDefinition = {
  slug: 'gwerkz',
  niche: 'car-detailing',
  displayName: 'G-WERKZ DETAIL',
  payloadProfile: 'car-detailing.gwerkz',
  referencePrefix: 'GW',
  defaultLifecycleStage: 'demo',
  defaultRoutingMode: 'sandbox',
  bootstrapHostnames: ['g-werkz.v3.cardetailing.hwaqar.me'],
  profile: {
    profileKey: 'car-detailing.gwerkz',
    description: 'G-WERKZ DETAIL (Carrollton, TX) lead payload.',
    parse(raw: unknown): PayloadParseResult {
      const parsed = gwerkzPayloadSchema.safeParse(raw);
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
            email: null,
          },
          details: {
            vehicle: {
              model: d.vehicle.model,
            },
            scope: {
              service: d.scope.service,
            },
          },
        },
      };
    },
  },
};
