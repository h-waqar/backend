import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDatabase, parseDatabaseSslMode, type DatabaseSslMode } from './client.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_MIGRATIONS_FOLDER = path.resolve(__dirname, '../../drizzle');

export async function runMigrations(options: {
  connectionString: string;
  sslMode?: DatabaseSslMode;
  migrationsFolder?: string;
}): Promise<void> {
  const handle = createDatabase({
    connectionString: options.connectionString,
    sslMode: options.sslMode ?? 'auto',
    max: 1,
  });

  try {
    await migrate(handle.db, {
      migrationsFolder: options.migrationsFolder ?? DEFAULT_MIGRATIONS_FOLDER,
    });
  } finally {
    await handle.close();
  }
}

async function main(): Promise<void> {
  loadDotenv({ path: '.env.local' });
  loadDotenv({ path: '.env' });

  // Prefer direct/unpooled connection for DDL migrations on Neon Postgres
  const connectionString =
    process.env.DATABASE_URL_UNPOOLED?.trim() || process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    throw new Error('DATABASE_URL_UNPOOLED or DATABASE_URL must be set to run migrations');
  }

  const sslMode = parseDatabaseSslMode(process.env.DATABASE_SSL);
  await runMigrations({ connectionString, sslMode });
  console.log('[db:migrate] Migrations applied successfully');
}

const isDirectEntry = process.argv[1] !== undefined && path.resolve(process.argv[1]) === __filename;

if (isDirectEntry) {
  main().catch((err) => {
    console.error('[db:migrate] Failed:', err);
    process.exit(1);
  });
}
