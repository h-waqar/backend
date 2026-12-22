import type { FastifyInstance } from 'fastify';
import type { AppEnv } from '../lib/env.js';
import type { LeadIngestionService } from '../services/lead-ingestion.js';

export interface LeadRoutesDeps {
  ingestion: LeadIngestionService;
  env: AppEnv;
}

export function registerLeadRoutes(app: FastifyInstance, deps: LeadRoutesDeps): void {
  const rateLimitConfig = {
    rateLimit: {
      max: deps.env.rateLimitLeadsMax,
      timeWindow: deps.env.rateLimitWindowMs,
    },
  };

  app.post('/v1/leads', { config: rateLimitConfig }, async (request, reply) => {
    const result = await deps.ingestion.ingest({
      rawBody: request.body,
      hostHeader: request.headers.host,
      originHeader: request.headers.origin,
      clientIp: request.ip,
      userAgent: request.headers['user-agent'],
    });

    if (!result.ok) {
      return reply.code(result.statusCode).send({
        ok: false,
        message: result.message,
      });
    }

    return reply.code(result.statusCode).send({
      ok: true,
      referenceId: result.referenceId,
    });
  });

  app.post<{ Params: { niche: string } }>(
    '/v1/:niche/leads',
    { config: rateLimitConfig },
    async (request, reply) => {
      const result = await deps.ingestion.ingest({
        rawBody: request.body,
        explicitNiche: request.params.niche,
        hostHeader: request.headers.host,
        originHeader: request.headers.origin,
        clientIp: request.ip,
        userAgent: request.headers['user-agent'],
      });

      if (!result.ok) {
        return reply.code(result.statusCode).send({
          ok: false,
          message: result.message,
        });
      }

      return reply.code(result.statusCode).send({
        ok: true,
        referenceId: result.referenceId,
      });
    },
  );
}
