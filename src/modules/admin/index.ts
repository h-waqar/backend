import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import type { FastifyError, FastifyInstance } from 'fastify';
import type { AppDatabase } from '../../db/client.js';
import { createAdminCorsOptions, type OriginRegistry } from '../../lib/cors.js';
import type { AppEnv } from '../../lib/env.js';
import { mapPostgresError, registerAdminRoutes } from './routes.js';

export interface AdminPluginDeps {
  db: AppDatabase;
  env: Pick<
    AppEnv,
    | 'adminApiKey'
    | 'adminAllowedOrigins'
    | 'allowLiveDelivery'
    | 'isLocalDevOrTest'
    | 'rateLimitAdminMax'
    | 'rateLimitWindowMs'
  >;
  originRegistry: OriginRegistry;
  now?: () => Date;
  onOutboxRetry?: () => void;
}

export async function registerAdminPlugin(
  app: FastifyInstance,
  deps: AdminPluginDeps,
): Promise<void> {
  const { db, env, originRegistry, now, onOutboxRetry } = deps;

  await app.register(
    async (adminApp) => {
      // 1. Register route-scoped Admin CORS FIRST (credentials: false, ONLY env.adminAllowedOrigins)
      //    so 401/429/4xx/5xx responses preserve CORS for allowed admin origins and omit it otherwise.
      await adminApp.register(cors, createAdminCorsOptions(env));

      // 2. Register route-scoped rate limiter SECOND (global: false) only if not already registered
      //    on the parent Fastify instance. Instance-level CORS `onRequest` hooks always run before
      //    route-level rate-limit `onRequest` hooks, preserving CORS headers on 429 responses.
      if (!adminApp.hasDecorator('rateLimit')) {
        await adminApp.register(rateLimit, {
          global: false,
          errorResponseBuilder: () => {
            const error = new Error(
              'Too many requests. Please wait a minute and try again.',
            ) as FastifyError;
            error.statusCode = 429;
            return error;
          },
        });
      }

      adminApp.addHook('onSend', async (_request, reply, payload) => {
        reply.header('Cache-Control', 'no-store');
        return payload;
      });

      adminApp.setNotFoundHandler((_request, reply) => {
        return reply.code(404).send({
          ok: false,
          message: 'Route not found.',
        });
      });

      adminApp.setErrorHandler((err: FastifyError, request, reply) => {
        const mappedPg = mapPostgresError(err);
        if (mappedPg) {
          return reply.code(mappedPg.statusCode).send({
            ok: false,
            message: mappedPg.message,
          });
        }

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

        request.log.error({ err }, 'Unhandled admin API error');
        return reply.code(500).send({
          ok: false,
          message: 'Something went wrong while processing your request. Please try again.',
        });
      });

      registerAdminRoutes(adminApp, { db, env, originRegistry, now, onOutboxRetry });
    },
    { prefix: '/v1/admin' },
  );
}

export {
  extractPgError,
  mapPostgresError,
  registerAdminRoutes,
  type AdminRoutesDeps,
  type MappedHttpError,
  type PgErrorInfo,
} from './routes.js';
export {
  PROMOTE_LIVE_REDIRECT_MESSAGE,
  REFERENCE_PREFIX_PATTERN,
  SITE_SLUG_PATTERN,
  UUID_PATTERN,
  createOriginBodySchema,
  createSiteBodySchema,
  deadLetterQuerySchema,
  formatAdminValidationError,
  originIdParamsSchema,
  outboxIdParamsSchema,
  patchSiteBodySchema,
  siteSlugParamsSchema,
  uuidParamSchema,
  type AdminOutboxItemDto,
  type AdminSiteDto,
  type AdminSiteOriginDto,
  type AdminSiteOriginSummary,
  type CreateOriginBody,
  type CreateSiteBody,
  type DeadLetterQuery,
  type PatchSiteBody,
} from './schemas.js';
