import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { listSeedTenants } from '../niches/registry.js';
import { createDatabase, type AppDatabase, type DatabaseSslMode } from './client.js';
import { tenants } from './schema.js';

export interface SeedResult {
  insertedSlugs: string[];
  skippedSlugs: string[];
}

/**
 * Idempotently seeds all code-defined tenants from `src/niches/registry.ts`.
 *
 * Pre-sale safety invariant:
 * - Every seeded tenant defaults to `routingMode = 'sandbox'`.
 * - Existing tenant rows are NEVER overwritten (`onConflictDoNothing`), so
 *   re-running seed during Heroku `release:` never reverts a promoted `live`
 *   tenant or clobbers webhook/origin updates made through the Admin API.
 */
export async function seedTenants(db: AppDatabase): Promise<SeedResult> {
  const definitions = listSeedTenants();
  const insertedSlugs: string[] = [];
  const skippedSlugs: string[] = [];

  for (const def of definitions) {
    const inserted = await db
      .insert(tenants)
      .values({
        slug: def.slug,
        niche: def.niche,
        displayName: def.displayName,
        payloadProfile: def.payloadProfile,
        referencePrefix: def.referencePrefix,
        routingMode: def.defaultRoutingMode,
        allowedOrigins: def.allowedOrigins,
        notificationConfig: {},
      })
      .onConflictDoNothing({ target: tenants.slug })
      .returning({ slug: tenants.slug });

    if (inserted.length > 0) {
      insertedSlugs.push(def.slug);
    } else {
      skippedSlugs.push(def.slug);
    }
  }

  return { insertedSlugs, skippedSlugs };
}

async function main(): Promise<void> {
  loadDotenv({ path: '.env.local' });
  loadDotenv({ path: '.env' });

  const connectionString = process.env.DATABASE_URL_UNPOOLED ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL_UNPOOLED or DATABASE_URL must be set to seed tenants');
  }

  const sslMode = (process.env.DATABASE_SSL as DatabaseSslMode | undefined) ?? 'auto';
  const handle = createDatabase({ connectionString, sslMode, max: 2 });

  try {
    const result = await seedTenants(handle.db);
    console.log(
      `[db:seed] Complete (inserted: ${result.insertedSlugs.length}, existing: ${result.skippedSlugs.length})`,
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
