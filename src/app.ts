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
      'Using development fallback for ADMIN_API_KEY and/or IP_HASH_SALT. Set real secrets in .env.local or Heroku Config Vars.',
    );
  }

  const originCache = new OriginAllowlistCache(
    db,
    env.extraAllowedOrigins,
    options.corsCacheTtlMs ?? 30_000,
  );

  await app.register(helmet, {
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  });

  await app.register(cors, {
    origin: async (origin: string | undefined) => originCache.isOriginAllowed(origin),
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Accept', 'Authorization'],
    maxAge: 600,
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
  // parameterless POST replay endpoints) while strictly rejecting malformed JSON.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    if (raw.trim().length === 0) {
      done(null, undefined);
      return;
    }
    try {
      done(null, JSON.parse(raw));
    } catch {
      const err = new Error('Invalid JSON request body.') as FastifyError;
      err.statusCode = 400;
      done(err, undefined);
    }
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
    defaultSandboxWebhookUrl: env.discordSandboxWebhookUrl,
    internalAuditWebhookUrl: env.discordInternalAuditWebhookUrl,
    fetchImpl: options.fetchImpl,
    requestTimeoutMs: options.notificationTimeoutMs,
    retryDelayMs: options.notificationRetryDelayMs,
  });

  const ingestion = new LeadIngestionService(db, dispatcher, app.log, env.ipHashSalt);

  registerHealthRoutes(app, db);
  registerLeadRoutes(app, { ingestion, env });
  registerAdminRoutes(app, { db, env, originCache, dispatcher });

  return { app, dispatcher, originCache };
}
