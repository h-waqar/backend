import type { TenantSeedDefinition } from '../../types.js';
import { templateGenericProfile } from '../schema.js';

export const exampleTenant: TenantSeedDefinition = {
  slug: 'example-client',
  niche: 'example-niche',
  displayName: 'Example Client',
  payloadProfile: templateGenericProfile.profileKey,
  referencePrefix: 'EX',
  defaultRoutingMode: 'sandbox',
  allowedOrigins: ['https://example.hwaqar.me'],
  profile: templateGenericProfile,
};
