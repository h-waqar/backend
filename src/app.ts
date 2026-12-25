import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply } from 'fastify';
import type { AppDatabase } from './db/client.js';
import type { AppEnv } from './lib/env.js';
import { buildLoggerOptions } from './lib/logger.js';
import { registerHealthRoutes } from './routes/health.js';

export interface BuildAppOptions {
  env: AppEnv;
  db: Pick<AppDatabase, 'execute'>;
}

export interface AppContext {
  app: FastifyInstance;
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
    // Guarantee uniform `{ ok: false, message }` even on framework-level router errors (e.g. FST_ERR_BAD_URL)
    frameworkErrors: (err, request, reply) => {
      const untypedReply = reply as unknown as FastifyReply;
      if (err.code === 'FST_ERR_BAD_URL' || err.statusCode === 400) {
        return untypedReply.code(400).send({
          ok: false,
          message: 'Invalid request URL.',
        });
      }
      request.log.error({ err }, 'Unhandled Fastify framework error');
      return untypedReply.code(500).send({
        ok: false,
        message: 'Something went wrong while processing your request. Please try again.',
      });
    },
  });

  if (env.usedDevSecretFallback && env.isLocalDevOrTest && env.nodeEnv === 'development') {
    app.log.warn(
      'Using development fallback secrets (ADMIN_API_KEY / HEALTH_READY_TOKEN / IP_HASH_SALT). Set real per-environment secrets in Heroku Config Vars.',
    );
  }

  await app.register(helmet, {
    contentSecurityPolicy: false,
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

  // Enforce strict JSON-only payloads: remove Fastify's built-in text/plain parser
  // so CORS simple-request `text/plain` bodies are rejected with 415.
  app.removeContentTypeParser('text/plain');

  // Allow empty body with Content-Type: application/json while delegating non-empty JSON
  // to Fastify's secure parser (prototype-pollution protected).
  const defaultJsonParser = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const raw = typeof body === 'string' ? body : body.toString('utf8');
    if (raw.trim().length === 0) {
      done(null, undefined);
      return;
    }
    defaultJsonParser(req, raw, done);
  });

  // Global handlers guarantee `{ ok: false, message }` on every 4xx/5xx response.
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
      err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY' ||
      (statusCode === 400 && err instanceof SyntaxError)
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

  // Health endpoints are mounted on the root Fastify instance with ZERO @fastify/cors
  // so GET /health stays fast, public, DB-free, and unaffected by CORS allowlist lookups.
  registerHealthRoutes(app, { db, env });

  // Step 2 will mount `/v1` modules (starting with `src/modules/forms/`) inside an
  // encapsulated Fastify child plugin where `@fastify/cors` is scoped strictly to `/v1/*`.

  return { app };
}
