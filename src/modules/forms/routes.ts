import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import type { FastifyError, FastifyInstance } from 'fastify';
import type { AppDatabase } from '../../db/client.js';
import { createFormsCorsOptions, type OriginRegistry } from '../../lib/cors.js';
import type { AppEnv } from '../../lib/env.js';
import { createFormSubmissionHandler } from './ingestion.js';
import type { OutboxWorker } from './outbox-worker.js';
import type { TurnstileVerifier } from './turnstile.js';

export interface FormsRouteDeps {
  db: AppDatabase;
  env: Pick<
    AppEnv,
    | 'isLocalDevOrTest'
    | 'extraAllowedOrigins'
    | 'turnstileExpectedAction'
    | 'submissionDedupWindowMs'
    | 'demoEmailGlobalDailyLimit'
    | 'allowLiveDelivery'
    | 'ipHashSalt'
    | 'rateLimitPublicMax'
    | 'rateLimitWindowMs'
  >;
  originRegistry: OriginRegistry;
  turnstile: TurnstileVerifier;
  outboxWorker: Pick<OutboxWorker, 'nudge'>;
  now?: () => Date;
  generateReferenceIdFn?: (prefix: string, now?: Date) => string;
}

/**
 * Registers public form submission routes inside an encapsulated `/v1/forms` plugin.
 * `@fastify/cors` is registered FIRST (instance-level `onRequest`) and rate-limiting SECOND,
 * ensuring `400`, `403`, `413`, `415`, and `429` responses preserve `Access-Control-Allow-Origin`
 * for valid `site_origins` while unregistered origins receive no CORS headers.
 */
export async function registerFormsRoutes(
  app: FastifyInstance,
  deps: FormsRouteDeps,
): Promise<void> {
  await app.register(
    async (formsScope) => {
      await formsScope.register(cors, createFormsCorsOptions(deps.originRegistry));

      if (!formsScope.hasDecorator('rateLimit')) {
        await formsScope.register(rateLimit, {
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

      formsScope.addHook('onSend', async (request, reply, payload) => {
        if (request.method !== 'OPTIONS') {
          reply.header('Cache-Control', 'no-store');
        }
        return payload;
      });

      const handleSubmission = createFormSubmissionHandler({
        db: deps.db,
        env: deps.env,
        turnstile: deps.turnstile,
        outboxWorker: deps.outboxWorker,
        now: deps.now,
        generateReferenceIdFn: deps.generateReferenceIdFn,
      });

      formsScope.post<{ Params: { siteSlug: string } }>(
        '/:siteSlug/submissions',
        {
          config: {
            rateLimit: {
              max: deps.env.rateLimitPublicMax,
              timeWindow: deps.env.rateLimitWindowMs,
            },
          },
        },
        async (request, reply) => {
          const result = await handleSubmission({
            siteSlug: request.params.siteSlug,
            originHeader: request.headers.origin,
            idempotencyKeyHeader: request.headers['idempotency-key'],
            rawBody: request.body,
            clientIp: request.ip,
            userAgentHeader: request.headers['user-agent'],
            logger: request.log,
          });
          return reply.code(result.statusCode).send(result.body);
        },
      );
    },
    { prefix: '/v1/forms' },
  );
}
