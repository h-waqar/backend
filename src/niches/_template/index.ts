import type { NicheDefinition } from '../types.js';
import { formatTemplateDiscordEmbed } from './discord.js';
import { templateGenericProfile } from './schema.js';
import { exampleTenant } from './tenants/example.js';

/**
 * Blueprint niche (intentionally NOT imported by `src/niches/registry.ts`).
 * Copy this directory when adding a new vertical (e.g., roofing, dental, hvac).
 */
export const templateNiche: NicheDefinition = {
  slug: 'example-niche',
  displayName: 'Example Niche',
  hosts: ['example-api.hwaqar.dev'],
  defaultPayloadProfile: templateGenericProfile.profileKey,
  profiles: [templateGenericProfile],
  tenants: [exampleTenant],
  formatDiscordEmbed: formatTemplateDiscordEmbed,
};
