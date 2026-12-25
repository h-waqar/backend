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
const ALLOWED_REMOTE_URL_SSL_MODES = new Set(['require', 'prefer', 'verify-ca', 'verify-full']);
const INSECURE_SSL_FLAG_VALUES = new Set(['0', 'false', 'no', 'off', 'no-verify', 'disable']);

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

function getQueryParamValuesCaseInsensitive(params: URLSearchParams, targetKey: string): string[] {
  const lower = targetKey.toLowerCase();
  const values: string[] = [];
  for (const [key, value] of params.entries()) {
    if (key.toLowerCase() === lower) {
      values.push(value.trim().toLowerCase());
    }
  }
  return values;
}

function deleteQueryParamsCaseInsensitive(params: URLSearchParams, targetKey: string): void {
  const lower = targetKey.toLowerCase();
  for (const key of [...params.keys()]) {
    if (key.toLowerCase() === lower) {
      params.delete(key);
    }
  }
}

function parseValidatedPgUrl(connectionString: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(connectionString);
  } catch {
    throw new Error('Invalid PostgreSQL connection URL.');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`Unsupported PostgreSQL URL protocol "${parsed.protocol}".`);
  }

  // pg-connection-string allows `?host=...` to override URL.hostname and connect to a different host.
  if (getQueryParamValuesCaseInsensitive(parsed.searchParams, 'host').length > 0) {
    throw new Error('PostgreSQL connection URLs must not specify a "host" query override.');
  }

  // uselibpqcompat downgrades sslmode=require semantics inside pg-connection-string.
  if (getQueryParamValuesCaseInsensitive(parsed.searchParams, 'uselibpqcompat').length > 0) {
    throw new Error('PostgreSQL connection URLs must not specify "uselibpqcompat".');
  }

  return parsed;
}

export function isLocalConnectionString(connectionString: string): boolean {
  try {
    const parsed = parseValidatedPgUrl(connectionString);
    return isLocalDbHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function resolvePgSsl(
  connectionString: string,
  sslMode: DatabaseSslMode = 'auto',
): PoolConfig['ssl'] {
  const parsed = parseValidatedPgUrl(connectionString);
  const isLocal = isLocalDbHost(parsed.hostname);

  const sslModes = getQueryParamValuesCaseInsensitive(parsed.searchParams, 'sslmode');
  if (sslModes.length > 1) {
    throw new Error('PostgreSQL connection URL must not contain duplicate "sslmode" parameters.');
  }
  const urlSslMode = sslModes[0] ?? null;

  const sslFlags = getQueryParamValuesCaseInsensitive(parsed.searchParams, 'ssl');
  if (sslFlags.length > 1) {
    throw new Error('PostgreSQL connection URL must not contain duplicate "ssl" parameters.');
  }
  const urlSslFlag = sslFlags[0] ?? null;

  if (!isLocal) {
    if (sslMode === 'disable' || sslMode === 'no-verify') {
      throw new Error(
        `Insecure DATABASE_SSL="${sslMode}" is forbidden for non-local PostgreSQL hosts.`,
      );
    }
    if (urlSslMode !== null && !ALLOWED_REMOTE_URL_SSL_MODES.has(urlSslMode)) {
      throw new Error(
        `Insecure or unsupported PostgreSQL URL sslmode="${urlSslMode}" is forbidden for non-local hosts.`,
      );
    }
    if (urlSslFlag !== null && INSECURE_SSL_FLAG_VALUES.has(urlSslFlag)) {
      throw new Error(
        `Insecure PostgreSQL URL ssl="${urlSslFlag}" is forbidden for non-local hosts.`,
      );
    }
    return { rejectUnauthorized: true };
  }

  // Local Postgres host: explicit DATABASE_SSL overrides URL params cleanly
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
  // Validate first so malformed or unsafe URLs never bypass normalization
  const resolvedSsl = resolvePgSsl(connectionString, sslMode);
  const parsed = parseValidatedPgUrl(connectionString);
  const isLocal = isLocalDbHost(parsed.hostname);

  // pg-connection-string query params overwrite PoolConfig.ssl via Object.assign,
  // so normalize ssl/sslmode directly on the URL to match resolvedSsl exactly.
  deleteQueryParamsCaseInsensitive(parsed.searchParams, 'ssl');
  deleteQueryParamsCaseInsensitive(parsed.searchParams, 'sslmode');

  if (!isLocal) {
    parsed.searchParams.set('sslmode', 'verify-full');
    return parsed.toString();
  }

  if (resolvedSsl === false) {
    parsed.searchParams.set('sslmode', 'disable');
  } else if (typeof resolvedSsl === 'object' && resolvedSsl.rejectUnauthorized === false) {
    parsed.searchParams.set('sslmode', 'no-verify');
  } else {
    parsed.searchParams.set('sslmode', 'verify-full');
  }

  return parsed.toString();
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
