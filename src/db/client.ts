import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, type PoolConfig } from 'pg';
import * as schema from './schema.js';

export type DatabaseSslMode = 'auto' | 'require' | 'no-verify' | 'disable';
export type AppDatabase = NodePgDatabase<typeof schema>;

export interface DatabaseHandle {
  pool: Pool;
  db: AppDatabase;
  close: () => Promise<void>;
}

export interface CreateDatabaseOptions {
  connectionString: string;
  sslMode?: DatabaseSslMode;
  max?: number;
  onPoolError?: (err: Error) => void;
}

export function resolvePgSsl(
  connectionString: string,
  sslMode: DatabaseSslMode = 'auto',
): PoolConfig['ssl'] {
  if (sslMode === 'disable') return false;
  if (sslMode === 'no-verify') return { rejectUnauthorized: false };
  if (sslMode === 'require') return { rejectUnauthorized: true };

  // auto: disable TLS for local Postgres, enforce verified TLS for Neon & remote hosts
  try {
    const parsed = new URL(connectionString);
    const urlSslMode = parsed.searchParams.get('sslmode');
    if (urlSslMode === 'disable') return false;
    if (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1'
    ) {
      return false;
    }
  } catch {
    // Fallback to verified TLS if URL cannot be parsed
  }

  return { rejectUnauthorized: true };
}

function normalizeConnectionString(connectionString: string, sslMode: DatabaseSslMode): string {
  if (sslMode === 'disable' || sslMode === 'no-verify') return connectionString;
  try {
    const parsed = new URL(connectionString);
    if (
      parsed.hostname !== 'localhost' &&
      parsed.hostname !== '127.0.0.1' &&
      parsed.hostname !== '::1'
    ) {
      const urlSslMode = parsed.searchParams.get('sslmode');
      if (urlSslMode === 'require' || urlSslMode === 'prefer' || urlSslMode === 'verify-ca') {
        // Explicit verify-full matches pg v9 semantics and silences pg-connection-string warning on Neon
        parsed.searchParams.set('sslmode', 'verify-full');
        return parsed.toString();
      }
    }
  } catch {
    // Leave untouched if non-URL format
  }
  return connectionString;
}

export function createDatabase(options: CreateDatabaseOptions): DatabaseHandle {
  const sslMode = options.sslMode ?? 'auto';
  const pool = new Pool({
    connectionString: normalizeConnectionString(options.connectionString, sslMode),
    ssl: resolvePgSsl(options.connectionString, sslMode),
    max: options.max ?? 10,
    // Drop idle sockets cleanly before Neon's 5-minute scale-to-zero suspend
    idleTimeoutMillis: 20_000,
    // Generous enough for Neon's ~300-600ms auto-wake without breaching 12s frontend budget
    connectionTimeoutMillis: 8_000,
    keepAlive: true,
    allowExitOnIdle: true,
  });

  // Critical for Neon scale-to-zero: prevent unhandled EventEmitter crash when idle sockets close
  pool.on('error', (err) => {
    if (options.onPoolError) {
      options.onPoolError(err);
    } else {
      console.warn('[db] idle pool client error:', err.message);
    }
  });

  const db = drizzle(pool, { schema });

  return {
    pool,
    db,
    close: async () => {
      await pool.end();
    },
  };
}
