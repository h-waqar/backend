import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import {
  createDatabase,
  isLocalConnectionString,
  parseDatabaseSslMode,
  resolvePgSsl,
  type DatabaseSslMode,
} from './client.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_MIGRATIONS_FOLDER = path.resolve(__dirname, '../../drizzle');

export interface MigrationTarget {
  connectionString: string;
  sslMode: DatabaseSslMode;
}

export function resolveMigrationTarget(source: NodeJS.ProcessEnv): MigrationTarget {
  // Prefer direct/unpooled connection for DDL migrations on Neon Postgres
  const connectionString =
    source.DATABASE_URL_UNPOOLED?.trim() || source.DATABASE_URL?.trim() || '';
  if (!connectionString) {
    throw new Error('DATABASE_URL_UNPOOLED or DATABASE_URL must be set to run migrations');
  }

  const sslMode = parseDatabaseSslMode(source.DATABASE_SSL);
  // Fail fast on malformed URLs, host overrides, or insecure remote TLS modes
  resolvePgSsl(connectionString, sslMode);

  if (!isLocalConnectionString(connectionString)) {
    const isManagedRelease =
      Boolean(source.DYNO?.trim()) ||
      source.CI?.trim().toLowerCase() === 'true' ||
      source.ALLOW_REMOTE_MIGRATIONS?.trim().toLowerCase() === 'true';

    if (!isManagedRelease) {
      throw new Error(
        'Refusing to run migrations against a non-local database outside Heroku release/CI. Use local Docker Postgres 18 or set ALLOW_REMOTE_MIGRATIONS=true explicitly.',
      );
    }

    const hostname = new URL(connectionString).hostname.toLowerCase();
    if (hostname.includes('-pooler.')) {
      throw new Error(
        'Refusing to run DDL migrations over a pooled Neon hostname (-pooler). Set DATABASE_URL_UNPOOLED to the direct Neon connection string.',
      );
    }
  }

  return { connectionString, sslMode };
}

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

  const { connectionString, sslMode } = resolveMigrationTarget(process.env);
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
