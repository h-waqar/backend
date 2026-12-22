import { z } from 'zod';
import type { PayloadParseResult, TenantSeedDefinition } from '../../types.js';
import {
  baseDetailingEnvelopeShape,
  formatZodError,
  trimmedOptional,
  trimmedRequired,
} from '../schema.js';

const detailDoctorPayloadSchema = z.object({
  ...baseDetailingEnvelopeShape,
  customer: z.object({
    name: trimmedRequired('Your name', 120),
    contact: trimmedRequired('Contact information', 160),
  }),
  vehicle: z.object({
    model: trimmedRequired('Vehicle model', 160),
    sizeClass: trimmedRequired('Vehicle size class', 80),
  }),
  scope: z.object({
    tier: trimmedRequired('Service tier', 120),
    // Explicitly allows empty array [] (verified live frontend behavior)
    modifiers: z.array(trimmedRequired('Modifier', 120)).max(25).default([]),
    estimatedRange: trimmedOptional(120),
  }),
  dropoffWindow: trimmedOptional(160),
});

export const detailDoctorTenant: TenantSeedDefinition = {
  slug: 'detail-doctor',
  niche: 'car-detailing',
  displayName: 'Detail Doctor',
  payloadProfile: 'car-detailing.detail-doctor',
  referencePrefix: 'DD',
  defaultLifecycleStage: 'demo',
  defaultRoutingMode: 'sandbox',
  bootstrapHostnames: ['detail-doctor.v3.cardetailing.hwaqar.me'],
  profile: {
    profileKey: 'car-detailing.detail-doctor',
    description: 'Detail Doctor (Downtown Plano, TX) lead payload with dropoffWindow & modifiers.',
    parse(raw: unknown): PayloadParseResult {
      const parsed = detailDoctorPayloadSchema.safeParse(raw);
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
              sizeClass: d.vehicle.sizeClass,
            },
            scope: {
              tier: d.scope.tier,
              modifiers: d.scope.modifiers,
              ...(d.scope.estimatedRange ? { estimatedRange: d.scope.estimatedRange } : {}),
            },
            ...(d.dropoffWindow ? { dropoffWindow: d.dropoffWindow } : {}),
          },
        },
      };
    },
  },
};
