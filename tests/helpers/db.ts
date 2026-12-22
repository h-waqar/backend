import { config as loadDotenv } from 'dotenv';
import { sql } from 'drizzle-orm';
import {
  createDatabase,
  type AppDatabase,
  type DatabaseHandle,
  type DatabaseSslMode,
} from '../../src/db/client.js';
import { runMigrations } from '../../src/db/migrate.js';
import { seedCatalog } from '../../src/db/seed.js';

loadDotenv({ path: '.env.local' });
loadDotenv({ path: '.env' });

let migrated = false;

export function getTestDatabaseUrl(): string {
  // Hard safety guard: never let integration tests truncate the Neon production branch
  if (process.env.NEON_BRANCH === 'production') {
    throw new Error(
      'Refusing to run destructive integration tests against NEON_BRANCH=production. Checkout a dev Neon branch (`neon checkout dev --create`) or use local Docker Postgres.',
    );
  }

  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) {
    throw new Error('DATABASE_URL or TEST_DATABASE_URL must be set to run integration tests.');
  }
  return url;
}

export async function createTestDatabase(): Promise<DatabaseHandle> {
  const connectionString = getTestDatabaseUrl();
  const migrationUrl =
    process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL_UNPOOLED ?? connectionString;
  const sslMode = (process.env.DATABASE_SSL as DatabaseSslMode | undefined) ?? 'auto';

  if (!migrated) {
    await runMigrations({ connectionString: migrationUrl, sslMode });
    migrated = true;
  }

  return createDatabase({ connectionString, sslMode, max: 5 });
}

export async function resetTestDatabase(db: AppDatabase): Promise<void> {
  await db.execute(
    sql`TRUNCATE TABLE notification_deliveries, leads, audit_logs, tenant_channels, tenant_domains, tenants, niches RESTART IDENTITY CASCADE`,
  );
  await seedCatalog(db);
}
