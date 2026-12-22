import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { AppDatabase } from '../db/client.js';
import type { AppEnv } from '../lib/env.js';

export function registerHealthRoutes(
  app: FastifyInstance,
  db: AppDatabase,
  env: Pick<AppEnv, 'nodeEnv'>,
): void {
  const buildHealthPayload = () => ({
    ok: true,
    status: 'ok',
    service: 'hwaqar-backend',
    environment: env.nodeEnv,
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });

  app.get('/health', async () => buildHealthPayload());
  app.get('/healthz', async () => buildHealthPayload());

  app.get('/readyz', async (_request, reply) => {
    try {
      await db.execute(sql`SELECT 1`);
      return { ok: true, db: 'ok' };
    } catch (err) {
      app.log.error({ err }, 'Readiness check failed');
      return reply.code(503).send({
        ok: false,
        message: 'Database unavailable.',
      });
    }
  });
}
