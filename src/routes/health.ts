import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { AppDatabase } from '../db/client.js';
import type { OriginAllowlistCache } from '../lib/cors.js';
import type { AppEnv } from '../lib/env.js';
import { listNiches } from '../niches/registry.js';

export interface HealthRouteDeps {
  db: AppDatabase;
  env: Pick<
    AppEnv,
    | 'nodeEnv'
    | 'appEnv'
    | 'allowLiveDelivery'
    | 'discordSandboxWebhookUrl'
    | 'discordInternalAuditWebhookUrl'
    | 'secretsKeyring'
    | 'usedDevSecretFallback'
  >;
  originCache: OriginAllowlistCache;
}

type ServiceStatus = 'ok' | 'degraded' | 'down';

export function registerHealthRoutes(app: FastifyInstance, deps: HealthRouteDeps): void {
  const { db, env, originCache } = deps;

  const buildLivenessPayload = () => ({
    ok: true,
    status: 'ok' as const,
    service: 'hwaqar-backend',
    environment: env.appEnv,
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });

  app.get('/health', async (_request, reply) => {
    const dbStart = performance.now();
    let databaseStatus: ServiceStatus = 'ok';
    let databaseLatencyMs = 0;
    let schemaReady = false;
    let tenantsStatus: ServiceStatus = 'ok';

    try {
      await db.execute(
        sql`SELECT 1, EXISTS (SELECT 1 FROM niches LIMIT 1) AS has_niches, EXISTS (SELECT 1 FROM tenants LIMIT 1) AS has_tenants, EXISTS (SELECT 1 FROM tenant_domains LIMIT 1) AS has_domains`,
      );
      databaseLatencyMs = Math.round(performance.now() - dbStart);
      schemaReady = true;
    } catch (err) {
      databaseLatencyMs = Math.round(performance.now() - dbStart);
      databaseStatus = 'down';
      tenantsStatus = 'down';
      app.log.error({ err }, 'Health database/schema check failed');
    }

    let corsStatus: ServiceStatus = 'ok';
    let allowlistReady = false;
    if (databaseStatus === 'down') {
      corsStatus = 'down';
    } else {
      try {
        allowlistReady = await originCache.verifyReady();
      } catch (err) {
        corsStatus = 'down';
        app.log.error({ err }, 'Health CORS allowlist check failed');
      }
    }

    const encryptionStatus: ServiceStatus =
      env.usedDevSecretFallback && env.nodeEnv !== 'test' ? 'degraded' : 'ok';

    const services = {
      api: {
        status: 'ok' as ServiceStatus,
        runtime: 'fastify',
        nodeVersion: process.version,
      },
      database: {
        status: databaseStatus,
        latencyMs: databaseLatencyMs,
      },
      tenants: {
        status: tenantsStatus,
        registryNiches: listNiches().length,
        schemaReady,
      },
      cors: {
        status: corsStatus,
        allowlistReady,
      },
      encryption: {
        status: encryptionStatus,
        algorithm: 'aes-256-gcm',
        keyVersion: env.secretsKeyring.activeVersion,
      },
      notifications: {
        status: 'ok' as ServiceStatus,
        liveDeliveryEnabled: env.allowLiveDelivery,
        sandboxWebhookConfigured: Boolean(env.discordSandboxWebhookUrl),
        auditWebhookConfigured: Boolean(env.discordInternalAuditWebhookUrl),
      },
    };

    const allCriticalHealthy =
      databaseStatus === 'ok' && tenantsStatus === 'ok' && corsStatus === 'ok';
    const hasDegraded = encryptionStatus === 'degraded';

    if (!allCriticalHealthy) {
      return reply.code(503).send({
        ok: false,
        status: 'degraded',
        message: 'One or more critical services are unavailable.',
        service: 'hwaqar-backend',
        environment: env.appEnv,
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
        services,
      });
    }

    return {
      ok: true,
      status: hasDegraded ? 'degraded' : 'ok',
      service: 'hwaqar-backend',
      environment: env.appEnv,
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      services,
    };
  });

  app.get('/healthz', async () => buildLivenessPayload());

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
