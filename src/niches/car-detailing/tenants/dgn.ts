import { z } from 'zod';
import type { PayloadParseResult, TenantSeedDefinition } from '../../types.js';
import {
  baseDetailingEnvelopeShape,
  formatZodError,
  optionalEmailSchema,
  trimmedOptional,
  trimmedRequired,
} from '../schema.js';

const dgnPayloadSchema = z.object({
  ...baseDetailingEnvelopeShape,
  customer: z.object({
    name: trimmedRequired('Your name', 120),
    contact: trimmedRequired('Phone or contact', 160),
    // Optional; live frontend sends "" when blank — normalized to null
    email: optionalEmailSchema,
  }),
  vehicle: z.object({
    model: trimmedRequired('Vehicle model', 160),
    sizeClass: trimmedRequired('Vehicle size class', 80),
  }),
  scope: z.object({
    disciplines: z
      .array(trimmedRequired('Discipline', 120))
      .min(1, 'Please select at least one discipline.')
      .max(25),
    targetFinish: trimmedOptional(160),
  }),
});

export const dgnTenant: TenantSeedDefinition = {
  slug: 'dgn',
  niche: 'car-detailing',
  displayName: 'DGN Garage',
  payloadProfile: 'car-detailing.dgn',
  referencePrefix: 'DGN',
  defaultLifecycleStage: 'demo',
  defaultRoutingMode: 'sandbox',
  bootstrapHostnames: ['dgn-garage.v3.cardetailing.hwaqar.me'],
  profile: {
    profileKey: 'car-detailing.dgn',
    description: 'DGN Garage (Garland, TX) lead payload with optional blank email.',
    parse(raw: unknown): PayloadParseResult {
      const parsed = dgnPayloadSchema.safeParse(raw);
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
            vehicle: {
              model: d.vehicle.model,
              sizeClass: d.vehicle.sizeClass,
            },
            scope: {
              disciplines: d.scope.disciplines,
              ...(d.scope.targetFinish ? { targetFinish: d.scope.targetFinish } : {}),
            },
          },
        },
      };
    },
  },
};
