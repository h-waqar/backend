import type { NicheDefinition } from '../types.js';
import { formatCarDetailingDiscordEmbed } from './discord.js';
import { genericDetailingProfile } from './schema.js';
import { apexTenant } from './tenants/apex.js';
import { detailDoctorTenant } from './tenants/detail-doctor.js';
import { dgnTenant } from './tenants/dgn.js';
import { gwerkzTenant } from './tenants/gwerkz.js';

const carDetailingTenants = [apexTenant, gwerkzTenant, detailDoctorTenant, dgnTenant];

export const carDetailingNiche: NicheDefinition = {
  slug: 'car-detailing',
  displayName: 'Car Detailing',
  hosts: ['cardetailing-api.hwaqar.dev', 'api.cardetailing.hwaqar.me'],
  defaultPayloadProfile: genericDetailingProfile.profileKey,
  profiles: [genericDetailingProfile, ...carDetailingTenants.map((t) => t.profile)],
  tenants: carDetailingTenants,
  formatDiscordEmbed: formatCarDetailingDiscordEmbed,
};
