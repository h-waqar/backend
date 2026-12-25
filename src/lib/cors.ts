import type { FastifyCorsOptions } from '@fastify/cors';
import type { AppDatabase } from '../db/client.js';
import { siteOrigins } from '../db/schema.js';
import { normalizeOrigin, type AppEnv } from './env.js';

export interface OriginRegistry {
  isAllowedFormOrigin(rawOrigin: string): Promise<boolean>;
  invalidate(): void;
}

export interface CreateOriginRegistryOptions {
  db: Pick<AppDatabase, 'select'>;
  env: Pick<AppEnv, 'isLocalDevOrTest' | 'nodeEnv' | 'extraAllowedOrigins'>;
  cacheTtlMs?: number;
}

/**
 * Bounded, invalidatable `site_origins` lookup cache for route-scoped public form CORS.
 * Caches the finite set of registered origins (never keyed by untrusted request Origins,
 * preventing unbounded memory growth from random Origin headers).
 */
export function createOriginRegistry(options: CreateOriginRegistryOptions): OriginRegistry {
  const { db, env } = options;
  const cacheTtlMs =
    options.cacheTtlMs ?? (env.isLocalDevOrTest && env.nodeEnv === 'test' ? 0 : 15_000);
  const localExtraOrigins = new Set(env.isLocalDevOrTest ? env.extraAllowedOrigins : []);

  let cachedOrigins: ReadonlySet<string> | null = null;
  let expiresAt = 0;
  let inFlightLoad: Promise<ReadonlySet<string>> | null = null;

  async function loadRegisteredOrigins(): Promise<ReadonlySet<string>> {
    const now = Date.now();
    if (cacheTtlMs > 0 && cachedOrigins !== null && now < expiresAt) {
      return cachedOrigins;
    }

    if (inFlightLoad) {
      return inFlightLoad;
    }

    inFlightLoad = (async () => {
      const rows = await db.select({ origin: siteOrigins.origin }).from(siteOrigins);
      const set = new Set<string>(rows.map((row) => row.origin.toLowerCase()));
      if (cacheTtlMs > 0) {
        cachedOrigins = set;
        expiresAt = Date.now() + cacheTtlMs;
      }
      return set;
    })().finally(() => {
      inFlightLoad = null;
    });

    return inFlightLoad;
  }

  return {
    async isAllowedFormOrigin(rawOrigin: string): Promise<boolean> {
      const normalized = normalizeOrigin(rawOrigin, { allowHttp: env.isLocalDevOrTest });
      if (!normalized) return false;
      if (env.isLocalDevOrTest && localExtraOrigins.has(normalized)) {
        return true;
      }
      if (!normalized.startsWith('https://')) {
        return false;
      }
      const registered = await loadRegisteredOrigins();
      return registered.has(normalized);
    },
    invalidate(): void {
      cachedOrigins = null;
      expiresAt = 0;
    },
  };
}

/**
 * Scoped CORS configuration for `/v1/forms/*`.
 * Allows only registered `site_origins` (plus local-only `EXTRA_ALLOWED_ORIGINS`),
 * never allows missing origins, and keeps `credentials: false`.
 */
export function createFormsCorsOptions(originRegistry: OriginRegistry): FastifyCorsOptions {
  return {
    credentials: false,
    methods: ['POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Idempotency-Key'],
    maxAge: 600,
    strictPreflight: false,
    origin: (rawOrigin, cb) => {
      if (!rawOrigin) {
        cb(null, false);
        return;
      }
      originRegistry
        .isAllowedFormOrigin(rawOrigin)
        .then((allowed) => cb(null, allowed))
        .catch(() => cb(null, false));
    },
  };
}

/**
 * Scoped CORS configuration for `/v1/admin/*`.
 * Allows ONLY explicit `ADMIN_ALLOWED_ORIGINS` (`credentials: false`, Bearer auth only),
 * NEVER `site_origins` and NEVER `EXTRA_ALLOWED_ORIGINS`.
 */
export function createAdminCorsOptions(
  env: Pick<AppEnv, 'adminAllowedOrigins' | 'isLocalDevOrTest'>,
): FastifyCorsOptions {
  const allowedAdminOrigins = new Set(env.adminAllowedOrigins);

  return {
    credentials: false,
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type'],
    maxAge: 600,
    strictPreflight: false,
    origin: (rawOrigin, cb) => {
      if (!rawOrigin || allowedAdminOrigins.size === 0) {
        cb(null, false);
        return;
      }
      const normalized = normalizeOrigin(rawOrigin, { allowHttp: env.isLocalDevOrTest });
      cb(null, normalized !== null && allowedAdminOrigins.has(normalized));
    },
  };
}
