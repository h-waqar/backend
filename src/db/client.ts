import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool, type PoolConfig } from 'pg';
import * as schema from './schema.js';

export const DATABASE_SSL_MODES = ['auto', 'require', 'no-verify', 'disable'] as const;
export type DatabaseSslMode = (typeof DATABASE_SSL_MODES)[number];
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

const LOCAL_DB_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const INSECURE_URL_SSL_MODES = new Set(['disable', 'allow', 'no-verify']);
const UPGRADEABLE_REMOTE_URL_SSL_MODES = new Set(['require', 'prefer', 'verify-ca']);

export function parseDatabaseSslMode(raw: string | undefined): DatabaseSslMode {
  if (raw === undefined || raw.trim().length === 0) {
    return 'auto';
  }
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === 'auto' ||
    normalized === 'require' ||
    normalized === 'no-verify' ||
    normalized === 'disable'
  ) {
    return normalized;
  }
  throw new Error(
    `Invalid DATABASE_SSL value "${raw}". Expected one of: ${DATABASE_SSL_MODES.join(', ')}.`,
  );
}

export function isLocalDbHost(hostname: string): boolean {
  return LOCAL_DB_HOSTS.has(hostname.trim().toLowerCase());
}

export function isLocalConnectionString(connectionString: string): boolean {
  try {
    const parsed = new URL(connectionString);
    return isLocalDbHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function resolvePgSsl(
  connectionString: string,
  sslMode: DatabaseSslMode = 'auto',
): PoolConfig['ssl'] {
  let parsed: URL | null = null;
  try {
    parsed = new URL(connectionString);
  } catch {
    parsed = null;
  }

  const isLocal = parsed !== null && isLocalDbHost(parsed.hostname);
  const urlSslMode = parsed?.searchParams.get('sslmode')?.trim().toLowerCase() ?? null;

  if (!isLocal) {
    if (sslMode === 'disable' || sslMode === 'no-verify') {
      throw new Error(
        `Insecure DATABASE_SSL="${sslMode}" is forbidden for non-local PostgreSQL hosts.`,
      );
    }
    if (urlSslMode !== null && INSECURE_URL_SSL_MODES.has(urlSslMode)) {
      throw new Error(
        `Insecure PostgreSQL URL sslmode="${urlSslMode}" is forbidden for non-local hosts.`,
      );
    }
    return { rejectUnauthorized: true };
  }

  // Local Postgres host: allow explicit opt-in/out; default auto disables TLS
  if (sslMode === 'disable') return false;
  if (sslMode === 'no-verify') return { rejectUnauthorized: false };
  if (sslMode === 'require') return { rejectUnauthorized: true };

  if (urlSslMode === 'require' || urlSslMode === 'verify-ca' || urlSslMode === 'verify-full') {
    return { rejectUnauthorized: true };
  }

  return false;
}

export function normalizeConnectionString(
  connectionString: string,
  sslMode: DatabaseSslMode = 'auto',
): string {
  if (sslMode === 'disable' || sslMode === 'no-verify') return connectionString;
  try {
    const parsed = new URL(connectionString);
    if (!isLocalDbHost(parsed.hostname)) {
      const urlSslMode = parsed.searchParams.get('sslmode')?.trim().toLowerCase() ?? null;
      if (
        urlSslMode === null ||
        urlSslMode.length === 0 ||
        UPGRADEABLE_REMOTE_URL_SSL_MODES.has(urlSslMode)
      ) {
        // Explicit verify-full matches pg v9 semantics and enforces full TLS cert verification on Neon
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
  const ssl = resolvePgSsl(options.connectionString, sslMode);
  const connectionString = normalizeConnectionString(options.connectionString, sslMode);

  const pool = new Pool({
    connectionString,
    ssl,
    max: options.max ?? 10,
    // Drop idle sockets cleanly before Neon's 5-minute scale-to-zero suspend
    idleTimeoutMillis: 20_000,
    // Generous enough for Neon's ~300-600ms auto-wake without breaching frontend timeout budgets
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
