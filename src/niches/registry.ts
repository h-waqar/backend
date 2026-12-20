import type { NicheDefinition, PayloadProfileDefinition, TenantSeedDefinition } from './types.js';
import { carDetailingNiche } from './car-detailing/index.js';

const REGISTERED_NICHES: readonly NicheDefinition[] = [carDetailingNiche];

const nicheBySlug = new Map<string, NicheDefinition>();
const nicheByHost = new Map<string, NicheDefinition>();
const profileByKey = new Map<string, PayloadProfileDefinition>();

for (const niche of REGISTERED_NICHES) {
  nicheBySlug.set(niche.slug, niche);
  for (const host of niche.hosts) {
    nicheByHost.set(host.toLowerCase(), niche);
  }
  for (const profile of niche.profiles) {
    profileByKey.set(profile.profileKey, profile);
  }
}

export function listNiches(): readonly NicheDefinition[] {
  return REGISTERED_NICHES;
}

export function getNiche(slug: string): NicheDefinition | undefined {
  return nicheBySlug.get(slug.toLowerCase());
}

export function getNicheByHost(hostHeader: string | undefined): NicheDefinition | undefined {
  if (!hostHeader) return undefined;
  // Strip port if present (e.g. api.cardetailing.hwaqar.me:443)
  const hostname = hostHeader.split(':')[0]?.trim().toLowerCase();
  if (!hostname) return undefined;
  return nicheByHost.get(hostname);
}

export function getPayloadProfile(profileKey: string): PayloadProfileDefinition | undefined {
  return profileByKey.get(profileKey);
}

export function resolvePayloadProfileForTenant(
  nicheSlug: string,
  profileKey: string,
): PayloadProfileDefinition | undefined {
  const exact = profileByKey.get(profileKey);
  if (exact) return exact;
  const niche = getNiche(nicheSlug);
  if (!niche) return undefined;
  return profileByKey.get(niche.defaultPayloadProfile);
}

export function listSeedTenants(): TenantSeedDefinition[] {
  return REGISTERED_NICHES.flatMap((niche) => niche.tenants);
}
