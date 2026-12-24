import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import type { AppDatabase } from './db/client.js';
import { OriginAllowlistCache } from './lib/cors.js';
import type { AppEnv } from './lib/env.js';
import { buildLoggerOptions } from './lib/logger.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerLeadRoutes } from './routes/leads.js';
import { LeadIngestionService } from './services/lead-ingestion.js';
import { NotificationDispatcher, type FetchLike } from './services/notification-dispatcher.js';

export interface BuildAppOptions {
  env: AppEnv;
  db: AppDatabase;
  fetchImpl?: FetchLike;
  notificationTimeoutMs?: number;
  notificationRetryDelayMs?: number;
  corsCacheTtlMs?: number;
}

export interface AppContext {
  app: FastifyInstance;
  dispatcher: NotificationDispatcher;
  originCache: OriginAllowlistCache;
}

export async function buildApp(options: BuildAppOptions): Promise<AppContext> {
  const { env, db } = options;

  const app = Fastify({
    trustProxy:
      env.trustProxyHops === 0
        ? false
        : (_address: string, hop: number) => hop < env.trustProxyHops,
    bodyLimit: 32_768, // 32 KB protects JSONB columns against oversized payloads
    logger: buildLoggerOptions(env),
  });

  if (env.usedDevSecretFallback && env.nodeEnv === 'development') {
    app.log.warn(
      'Using development fallback secrets (ADMIN_API_KEY / IP_HASH_SALT / SECRETS_ENCRYPTION_KEY). Set real per-environment secrets in Heroku Config Vars.',
    );
  }

  const originCache = new OriginAllowlistCache({
    db,
    extraPublicOrigins: env.extraAllowedOrigins,
    adminAllowedOrigins: env.adminAllowedOrigins,
    allowHttpOrigins: env.nodeEnv !== 'production',
    ttlMs: options.corsCacheTtlMs ?? 30_000,
  });

  await app.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  });

  // Route-split CORS:
  // - /v1/admin/* allows ONLY explicit first-party ADMIN_ALLOWED_ORIGINS (never client origins)
  // - Public endpoints allow verified tenant_domains origins (+ non-prod localhost), credentials: false
  await app.register(cors, {
    delegator: (req, callback) => {
      const url = req.url ?? '';
      if (url.startsWith('/v1/admin')) {
        callback(null, {
          origin: (origin: string | undefined, cb: (err: Error | null, allow: boolean) => void) => {
            cb(null, originCache.isAdminOriginAllowed(origin));
          },
          methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
          allowedHeaders: ['Content-Type', 'Accept', 'Authorization'],
          credentials: true,
          maxAge: 600,
        });
        return;
      }

      callback(null, {
        origin: async (origin: string | undefined) => originCache.isPublicLeadOriginAllowed(origin),
        methods: ['GET', 'POST', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Accept'],
        credentials: false,
        maxAge: 600,
      });
    },
  });

  await app.register(rateLimit, {
    global: false,
    errorResponseBuilder: () => {
      const error = new Error(
        'Too many requests. Please wait a minute and try again.',
      ) as FastifyError;
      error.statusCode = 429;
      return error;
    },
  });

  // Allow empty body with Content-Type: application/json (common on DELETE &
  // parameterless POST replay endpoints) while delegating non-empty JSON to
  // Fastify's secure parser (prototype-pollution protected).
  const defaultJsonParser = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    if (raw.trim().length === 0) {
      done(null, undefined);
      return;
    }
    defaultJsonParser(req, raw, done);
  });

  // Global error handler guarantees `{ ok: false, message }` on every 4xx/5xx
  // (critical for `apex`, whose frontend error banner reads only `json.message`).
  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({
      ok: false,
      message: 'Route not found.',
    });
  });

  app.setErrorHandler((err: FastifyError, request, reply) => {
    const statusCode = typeof err.statusCode === 'number' ? err.statusCode : 500;

    if (statusCode === 413 || err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.code(413).send({
        ok: false,
        message: 'Request payload is too large.',
      });
    }

    if (statusCode === 415 || err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      return reply.code(415).send({
        ok: false,
        message: 'Content-Type must be application/json.',
      });
    }

    if (
      err.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ||
      err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY'
    ) {
      return reply.code(400).send({
        ok: false,
        message: 'Invalid JSON request body.',
      });
    }

    if (statusCode === 429) {
      return reply.code(429).send({
        ok: false,
        message: 'Too many requests. Please wait a minute and try again.',
      });
    }

    if (statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({
        ok: false,
        message: err.message || 'Invalid request.',
      });
    }

    request.log.error({ err }, 'Unhandled server error');
    return reply.code(500).send({
      ok: false,
      message: 'Something went wrong while processing your request. Please try again.',
    });
  });

  const dispatcher = new NotificationDispatcher({
    db,
    logger: app.log,
    secretsKeyring: env.secretsKeyring,
    allowLiveDelivery: env.allowLiveDelivery,
    defaultSandboxWebhookUrl: env.discordSandboxWebhookUrl,
    internalAuditWebhookUrl: env.discordInternalAuditWebhookUrl,
    fetchImpl: options.fetchImpl,
    requestTimeoutMs: options.notificationTimeoutMs,
    retryDelayMs: options.notificationRetryDelayMs,
  });

  const ingestion = new LeadIngestionService(db, dispatcher, originCache, app.log, env.ipHashSalt);

  registerHealthRoutes(app, { db, env, originCache });
  registerLeadRoutes(app, { ingestion, env });
  registerAdminRoutes(app, { db, env, originCache, dispatcher });

  return { app, dispatcher, originCache };
}
