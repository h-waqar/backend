import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { AppDatabase } from '../db/client.js';

export function registerHealthRoutes(app: FastifyInstance, db: AppDatabase): void {
  app.get('/healthz', async () => {
    return {
      ok: true,
      status: 'ok',
      uptimeSeconds: Math.floor(process.uptime()),
    };
  });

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
