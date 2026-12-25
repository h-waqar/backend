import type { FastifyBaseLogger } from 'fastify';
import { buildApp } from './app.js';
import { createDatabase } from './db/client.js';
import { loadEnv } from './lib/env.js';

const SHUTDOWN_OUTBOX_DRAIN_MS = 15_000;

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

  const { app, outboxWorker } = await buildApp({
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
      // 1. Stop accepting new HTTP requests and wait for active handlers to finish
      await app.close();
      // 2. Stop scheduling new outbox timers and drain any in-flight Resend sends cleanly
      if (outboxWorker) {
        await outboxWorker.stop(SHUTDOWN_OUTBOX_DRAIN_MS);
      }
      // 3. Close the PostgreSQL pool after all DB writes complete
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

  // Trigger boot lease reclaim + initial drain without blocking Heroku $PORT binding.
  // Once drained, zero timers remain active so Neon Postgres scales to zero cleanly.
  if (outboxWorker && !shuttingDown) {
    void outboxWorker.start();
  }
}

start().catch((err) => {
  console.error('[server] Fatal startup error:', err);
  process.exit(1);
});
