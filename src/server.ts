import type { FastifyBaseLogger } from 'fastify';
import { buildApp } from './app.js';
import { createDatabase } from './db/client.js';
import { loadEnv } from './lib/env.js';

async function start(): Promise<void> {
  const env = loadEnv();

  let appLogger: FastifyBaseLogger | null = null;
  const database = createDatabase({
    connectionString: env.databaseUrl,
    sslMode: env.databaseSsl,
    max: 10,
    onPoolError: (err) => {
      if (appLogger) {
        appLogger.warn({ err }, 'Idle database pool client error');
      } else {
        console.warn('[db] idle pool client error:', err.message);
      }
    },
  });

  const { app } = await buildApp({
    env,
    db: database.db,
  });
  appLogger = app.log;

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, 'Graceful shutdown initiated');

    try {
      await app.close();
      await database.close();
      process.exit(0);
    } catch (err) {
      app.log.error({ err }, 'Error during graceful shutdown');
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ host: env.host, port: env.port });
  app.log.info(
    { host: env.host, port: env.port, nodeEnv: env.nodeEnv, appEnv: env.appEnv },
    'Multi-site backend listening',
  );
}

start().catch((err) => {
  console.error('[server] Fatal startup error:', err);
  process.exit(1);
});
