import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { AppDatabase } from '../db/client.js';
import { REQUIRED_TABLES } from '../db/schema.js';
import { createBearerAuthPreHandler } from '../lib/admin-auth.js';
import type { AppEnv } from '../lib/env.js';

export interface HealthRouteDeps {
  db: Pick<AppDatabase, 'execute'>;
  env: Pick<AppEnv, 'healthReadyToken'>;
}

const READINESS_QUERY = sql.join(
  [
    sql`SELECT 1 AS alive`,
    ...REQUIRED_TABLES.map((table) => {
      if (!/^[a-z_]+$/.test(table)) {
        throw new Error(`Invalid required table identifier: ${table}`);
      }
      return sql.raw(`(to_regclass('public.${table}') IS NOT NULL) AS "${table}"`);
    }),
  ],
  sql`, `,
);

type ReadinessRow = Record<string, unknown>;

export function registerHealthRoutes(app: FastifyInstance, deps: HealthRouteDeps): void {
  const { db, env } = deps;
  const requireHealthReadyAuth = createBearerAuthPreHandler(env.healthReadyToken);

  app.get('/health', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return {
      ok: true,
      status: 'ok' as const,
    };
  });

  app.get(
    '/health/ready',
    {
      config: {
        rateLimit: {
          max: 30,
          timeWindow: 60_000,
        },
      },
      onSend: async (_request, reply, payload) => {
        reply.header('Cache-Control', 'no-store');
        return payload;
      },
      preHandler: requireHealthReadyAuth,
    },
    async (request, reply) => {
      reply.header('Cache-Control', 'no-store');

      let row: ReadinessRow | undefined;
      try {
        const result = (await db.execute(READINESS_QUERY)) as unknown as {
          rows?: ReadinessRow[];
        };
        row = Array.isArray(result?.rows) ? result.rows[0] : undefined;
      } catch (err) {
        request.log.error({ err }, 'Readiness database check failed');
        return reply.code(503).send({
          ok: false,
          message: 'Database unavailable.',
        });
      }

      const isAlive =
        row !== undefined && (row.alive === 1 || row.alive === '1' || row.alive === true);
      const allTablesReady = isAlive && REQUIRED_TABLES.every((table) => row?.[table] === true);

      if (!allTablesReady) {
        return reply.code(503).send({
          ok: false,
          message: 'Database schema is not ready.',
        });
      }

      return {
        ok: true,
        status: 'ready' as const,
        db: 'ok' as const,
      };
    },
  );
}
