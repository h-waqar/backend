import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { sql } from 'drizzle-orm';
import { recordAuditLog } from '../lib/audit.js';
import { normalizeHostname } from '../lib/env.js';
import { listNiches, listSeedTenants } from '../niches/registry.js';
import { createDatabase, type AppDatabase, type DatabaseSslMode } from './client.js';
import { niches, tenantDomains, tenants } from './schema.js';

export interface SeedResult {
  upsertedNiches: string[];
  insertedTenants: string[];
  skippedTenants: string[];
  insertedDomains: number;
}

/**
 * 3-stage idempotent catalog seed safe to run on every Heroku `release:` phase:
 *
 * 1. `niches` (Selective Upsert): syncs code-owned `display_name` and
 *    `default_payload_profile` while NEVER clobbering ops-owned `is_active` or `config`.
 * 2. `tenants` (Insert-Only): `ON CONFLICT (slug) DO NOTHING`, always booting in
 *    `lifecycle_stage = 'demo'` and `routing_mode = 'sandbox'`. Never overwrites
 *    promoted/live tenants or Clerk org links.
 * 3. `tenant_domains` (Insert-Only for Newly Inserted Tenants): only populates
 *    platform demo hostnames when the tenant itself was freshly inserted, so a
 *    retired demo domain is never resurrected after a client moves to a custom domain.
 */
export async function seedCatalog(db: AppDatabase): Promise<SeedResult> {
  const nicheDefs = listNiches();
  const tenantDefs = listSeedTenants();

  return db.transaction(async (tx) => {
    const upsertedNiches: string[] = [];
    for (const niche of nicheDefs) {
      await tx
        .insert(niches)
        .values({
          slug: niche.slug,
          displayName: niche.displayName,
          defaultPayloadProfile: niche.defaultPayloadProfile,
          isActive: true,
          config: {},
        })
        .onConflictDoUpdate({
          target: niches.slug,
          set: {
            displayName: sql`excluded.display_name`,
            defaultPayloadProfile: sql`excluded.default_payload_profile`,
            updatedAt: sql`now()`,
          },
        });
      upsertedNiches.push(niche.slug);
    }

    const insertedTenants: string[] = [];
    const skippedTenants: string[] = [];
    let insertedDomains = 0;

    for (const def of tenantDefs) {
      const inserted = await tx
        .insert(tenants)
        .values({
          slug: def.slug,
          nicheSlug: def.niche,
          displayName: def.displayName,
          lifecycleStage: def.defaultLifecycleStage,
          routingMode: def.defaultRoutingMode,
          payloadProfile: def.payloadProfile,
          referencePrefix: def.referencePrefix,
          enabledModules: ['leads'],
          businessProfile: {},
          metadata: {},
        })
        .onConflictDoNothing({ target: tenants.slug })
        .returning({ id: tenants.id, slug: tenants.slug });

      if (inserted.length === 0) {
        skippedTenants.push(def.slug);
        continue;
      }

      const tenantId = inserted[0]!.id;
      insertedTenants.push(def.slug);

      const now = new Date();
      for (let i = 0; i < def.bootstrapHostnames.length; i += 1) {
        const hostname = normalizeHostname(def.bootstrapHostnames[i]!);
        if (!hostname) continue;

        const domainInserted = await tx
          .insert(tenantDomains)
          .values({
            tenantId,
            hostname,
            origin: `https://${hostname}`,
            kind: 'platform_demo',
            status: 'verified',
            isPrimary: i === 0,
            verifiedAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: tenantDomains.id });

        insertedDomains += domainInserted.length;
      }

      await recordAuditLog(tx, {
        actorType: 'system',
        actorId: 'release:seed',
        tenantId,
        action: 'tenant.created',
        targetType: 'tenant',
        targetId: tenantId,
        changes: {
          slug: def.slug,
          nicheSlug: def.niche,
          lifecycleStage: def.defaultLifecycleStage,
          routingMode: def.defaultRoutingMode,
        },
      });
    }

    return {
      upsertedNiches,
      insertedTenants,
      skippedTenants,
      insertedDomains,
    };
  });
}

// Keep alias export for backwards compatibility
export const seedTenants = seedCatalog;

async function main(): Promise<void> {
  loadDotenv({ path: '.env.local' });
  loadDotenv({ path: '.env' });

  const connectionString = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL_UNPOOLED or DATABASE_URL must be set to seed catalog');
  }

  const sslMode = (process.env.DATABASE_SSL as DatabaseSslMode | undefined) ?? 'auto';
  const handle = createDatabase({ connectionString, sslMode, max: 2 });

  try {
    const result = await seedCatalog(handle.db);
    console.log(
      `[db:seed] Complete (niches: ${result.upsertedNiches.length}, tenants inserted: ${result.insertedTenants.length}, existing: ${result.skippedTenants.length}, domains: ${result.insertedDomains})`,
    );
  } finally {
    await handle.close();
  }
}

const __filename = fileURLToPath(import.meta.url);
const isDirectEntry = process.argv[1] !== undefined && path.resolve(process.argv[1]) === __filename;

if (isDirectEntry) {
  main().catch((err) => {
    console.error('[db:seed] Failed:', err);
    process.exit(1);
  });
}
