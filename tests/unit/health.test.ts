import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.js';
import type { AppDatabase } from '../../src/db/client.js';
import { REQUIRED_TABLES } from '../../src/db/schema.js';
import { parseEnv, type AppEnv } from '../../src/lib/env.js';

const TEST_ADMIN_KEY = 'K8mP2xQ9vL4nR7tW3yZ6bC1dF5gH8jM0pN4qS7uV';
const TEST_HEALTH_TOKEN = 'R3vN8pL2kM6xQ1wZ9cB4fG7hJ0sT5yD2eU8aK6mP';
const TEST_IP_SALT = 'X9qM4vL7pK2wN5zR8bT1cF6g';

function createTestEnv(overrides: NodeJS.ProcessEnv = {}): AppEnv {
  return parseEnv({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://postgres:postgres@localhost:5433/backend_dev',
    DATABASE_SSL: 'disable',
    ADMIN_API_KEY: TEST_ADMIN_KEY,
    HEALTH_READY_TOKEN: TEST_HEALTH_TOKEN,
    IP_HASH_SALT: TEST_IP_SALT,
    ...overrides,
  });
}

function buildReadyRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const row: Record<string, unknown> = { alive: 1 };
  for (const table of REQUIRED_TABLES) {
    row[table] = true;
  }
  return { ...row, ...overrides };
}

function createMockDb(impl: () => Promise<unknown> = async () => ({ rows: [buildReadyRow()] })): {
  db: Pick<AppDatabase, 'execute'>;
  executeSpy: ReturnType<typeof vi.fn>;
} {
  const executeSpy = vi.fn(impl);
  return {
    db: {
      execute: executeSpy as unknown as AppDatabase['execute'],
    },
    executeSpy,
  };
}

const openApps: Array<{ close: () => Promise<void> }> = [];

async function makeApp(mockImpl?: () => Promise<unknown>, envOverrides: NodeJS.ProcessEnv = {}) {
  const { db, executeSpy } = createMockDb(mockImpl);
  const { app } = await buildApp({ env: createTestEnv(envOverrides), db });
  openApps.push(app);
  return { app, executeSpy };
}

afterEach(async () => {
  while (openApps.length > 0) {
    const app = openApps.pop();
    if (app) await app.close();
  }
});

describe('health routes and global HTTP contract', () => {
  describe('GET /health (public liveness, zero DB, zero CORS)', () => {
    it('returns 200 { ok: true, status: "ok" } with Cache-Control: no-store and 0 DB calls even when DB throws', async () => {
      const { app, executeSpy } = await makeApp(async () => {
        throw new Error('DB exploded');
      });

      const res = await app.inject({
        method: 'GET',
        url: '/health',
        headers: {
          origin: 'https://evil.example',
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, status: 'ok' });
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      const varyHeader = String(res.headers.vary ?? '');
      expect(varyHeader.toLowerCase()).not.toContain('origin');
      expect(executeSpy).toHaveBeenCalledTimes(0);
    });

    it('does not invoke CORS on OPTIONS /health and makes 0 DB calls', async () => {
      const { app, executeSpy } = await makeApp();

      const res = await app.inject({
        method: 'OPTIONS',
        url: '/health',
        headers: {
          origin: 'https://evil.example',
          'access-control-request-method': 'GET',
        },
      });

      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ ok: false, message: 'Route not found.' });
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(res.headers['access-control-allow-methods']).toBeUndefined();
      const varyHeader = String(res.headers.vary ?? '');
      expect(varyHeader.toLowerCase()).not.toContain('origin');
      expect(executeSpy).toHaveBeenCalledTimes(0);
    });
  });

  describe('GET /health/ready (authenticated readiness)', () => {
    it('returns 401 with 0 DB calls when auth is missing, malformed, wrong, or uses ADMIN_API_KEY', async () => {
      const { app, executeSpy } = await makeApp();

      const unauthorizedHeaders: Array<Record<string, string>> = [
        {},
        { authorization: 'Basic dXNlcjpwYXNz' },
        { authorization: 'Bearer ' },
        { authorization: `Bearer  ${TEST_HEALTH_TOKEN}` },
        { authorization: `Bearer ${TEST_HEALTH_TOKEN} ` },
        { authorization: 'Bearer wrong-token-value' },
        { authorization: `Bearer ${TEST_ADMIN_KEY}` },
      ];

      for (const headers of unauthorizedHeaders) {
        const res = await app.inject({
          method: 'GET',
          url: '/health/ready',
          headers,
        });

        expect(res.statusCode).toBe(401);
        expect(res.json()).toEqual({ ok: false, message: 'Unauthorized.' });
        expect(res.headers['www-authenticate']).toBe('Bearer');
        expect(res.headers['cache-control']).toBe('no-store');
      }

      expect(executeSpy).toHaveBeenCalledTimes(0);
    });

    it('accepts RFC 9110 case-insensitive Bearer scheme on GET /health/ready', async () => {
      const { app, executeSpy } = await makeApp();

      const res = await app.inject({
        method: 'GET',
        url: '/health/ready',
        headers: {
          authorization: `bearer ${TEST_HEALTH_TOKEN}`,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, status: 'ready', db: 'ok' });
      expect(executeSpy).toHaveBeenCalledTimes(1);
    });

    it('returns 200 { ok: true, status: "ready", db: "ok" } when Bearer matches HEALTH_READY_TOKEN and all 5 tables exist', async () => {
      const { app, executeSpy } = await makeApp();

      const res = await app.inject({
        method: 'GET',
        url: '/health/ready',
        headers: {
          authorization: `Bearer ${TEST_HEALTH_TOKEN}`,
        },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, status: 'ready', db: 'ok' });
      expect(res.headers['cache-control']).toBe('no-store');
      expect(executeSpy).toHaveBeenCalledTimes(1);
    });

    it('returns 503 when DB throws without leaking internal SQL or connection strings', async () => {
      const { app, executeSpy } = await makeApp(async () => {
        throw new Error('connect ECONNREFUSED postgres://secret@ep-hidden.neon.tech/neondb');
      });

      const res = await app.inject({
        method: 'GET',
        url: '/health/ready',
        headers: {
          authorization: `Bearer ${TEST_HEALTH_TOKEN}`,
        },
      });

      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ ok: false, message: 'Database unavailable.' });
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).not.toContain('neon.tech');
      expect(res.body).not.toContain('secret');
      expect(executeSpy).toHaveBeenCalledTimes(1);
    });

    it('returns 503 when ANY required table reports false or query returns empty rows', async () => {
      for (const missingTable of REQUIRED_TABLES) {
        const { app, executeSpy } = await makeApp(async () => ({
          rows: [buildReadyRow({ [missingTable]: false })],
        }));

        const res = await app.inject({
          method: 'GET',
          url: '/health/ready',
          headers: {
            authorization: `Bearer ${TEST_HEALTH_TOKEN}`,
          },
        });

        expect(res.statusCode).toBe(503);
        expect(res.json()).toEqual({
          ok: false,
          message: 'Database schema is not ready.',
        });
        expect(res.headers['cache-control']).toBe('no-store');
        expect(executeSpy).toHaveBeenCalledTimes(1);
      }

      const { app: emptyApp } = await makeApp(async () => ({ rows: [] }));
      const emptyRes = await emptyApp.inject({
        method: 'GET',
        url: '/health/ready',
        headers: {
          authorization: `Bearer ${TEST_HEALTH_TOKEN}`,
        },
      });
      expect(emptyRes.statusCode).toBe(503);
      expect(emptyRes.json()).toEqual({
        ok: false,
        message: 'Database schema is not ready.',
      });

      for (const badAlive of [0, false, null, undefined]) {
        const { app: badAliveApp } = await makeApp(async () => ({
          rows: [buildReadyRow({ alive: badAlive })],
        }));
        const badRes = await badAliveApp.inject({
          method: 'GET',
          url: '/health/ready',
          headers: {
            authorization: `Bearer ${TEST_HEALTH_TOKEN}`,
          },
        });
        expect(badRes.statusCode).toBe(503);
        expect(badRes.json()).toEqual({
          ok: false,
          message: 'Database schema is not ready.',
        });
      }
    });

    it('enforces per-IP rate limiting (30 req/min) on GET /health/ready for both auth and unauth calls', async () => {
      const { app } = await makeApp();

      for (let i = 0; i < 30; i += 1) {
        const okRes = await app.inject({
          method: 'GET',
          url: '/health/ready',
          headers: {
            authorization: `Bearer ${TEST_HEALTH_TOKEN}`,
          },
        });
        expect(okRes.statusCode).toBe(200);
      }

      const limitedRes = await app.inject({
        method: 'GET',
        url: '/health/ready',
        headers: {
          authorization: `Bearer ${TEST_HEALTH_TOKEN}`,
        },
      });

      expect(limitedRes.statusCode).toBe(429);
      expect(limitedRes.headers['cache-control']).toBe('no-store');
      expect(limitedRes.json()).toEqual({
        ok: false,
        message: 'Too many requests. Please wait a minute and try again.',
      });

      const { app: unauthApp, executeSpy } = await makeApp();
      for (let i = 0; i < 30; i += 1) {
        const res = await unauthApp.inject({ method: 'GET', url: '/health/ready' });
        expect(res.statusCode).toBe(401);
      }
      const unauthLimited = await unauthApp.inject({ method: 'GET', url: '/health/ready' });
      expect(unauthLimited.statusCode).toBe(429);
      expect(unauthLimited.headers['cache-control']).toBe('no-store');
      expect(executeSpy).toHaveBeenCalledTimes(0);
    });
  });

  describe('legacy health endpoints removed & global error contract', () => {
    it('returns 404 { ok: false, message: "Route not found." } for /healthz, /readyz, and unknown routes', async () => {
      const { app, executeSpy } = await makeApp();

      for (const url of ['/healthz', '/readyz', '/unknown-route']) {
        const res = await app.inject({ method: 'GET', url });
        expect(res.statusCode).toBe(404);
        expect(res.json()).toEqual({ ok: false, message: 'Route not found.' });
      }

      expect(executeSpy).toHaveBeenCalledTimes(0);
    });

    it('enforces { ok: false, message } across 400 malformed JSON, 413 oversized payload, 415 invalid content-type, and 500 errors', async () => {
      const { app } = await makeApp();
      app.post('/__test/echo', async (request) => ({ ok: true, body: request.body ?? null }));
      app.get('/__test/boom', async () => {
        throw new Error('sensitive internal stack details');
      });

      // Empty JSON body is handled safely
      const emptyJsonRes = await app.inject({
        method: 'POST',
        url: '/__test/echo',
        headers: { 'content-type': 'application/json' },
        payload: '',
      });
      expect(emptyJsonRes.statusCode).toBe(200);
      expect(emptyJsonRes.json()).toEqual({ ok: true, body: null });

      // 400 malformed JSON
      const badJsonRes = await app.inject({
        method: 'POST',
        url: '/__test/echo',
        headers: { 'content-type': 'application/json' },
        payload: '{not valid json',
      });
      expect(badJsonRes.statusCode).toBe(400);
      expect(badJsonRes.json()).toEqual({
        ok: false,
        message: 'Invalid JSON request body.',
      });

      // 413 oversized payload (> 32,768 bytes)
      const largePayloadRes = await app.inject({
        method: 'POST',
        url: '/__test/echo',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ blob: 'x'.repeat(40_000) }),
      });
      expect(largePayloadRes.statusCode).toBe(413);
      expect(largePayloadRes.json()).toEqual({
        ok: false,
        message: 'Request payload is too large.',
      });

      // 415 invalid Content-Type (both application/xml and CORS simple-request text/plain)
      for (const [contentType, payload] of [
        ['application/xml', '<submission><name>Test</name></submission>'],
        ['text/plain', '{"name":"Test"}'],
      ] as const) {
        const badContentTypeRes = await app.inject({
          method: 'POST',
          url: '/__test/echo',
          headers: { 'content-type': contentType },
          payload,
        });
        expect(badContentTypeRes.statusCode).toBe(415);
        expect(badContentTypeRes.json()).toEqual({
          ok: false,
          message: 'Content-Type must be application/json.',
        });
      }

      // 400 malformed URL triggers frameworkErrors with uniform { ok: false, message }
      const badUrlRes = await app.inject({
        method: 'GET',
        url: '/%E0%A4%A',
      });
      expect(badUrlRes.statusCode).toBe(400);
      expect(badUrlRes.json()).toEqual({
        ok: false,
        message: 'Invalid request URL.',
      });

      // 500 unhandled error does not leak internal error text
      const boomRes = await app.inject({
        method: 'GET',
        url: '/__test/boom',
      });
      expect(boomRes.statusCode).toBe(500);
      expect(boomRes.json()).toEqual({
        ok: false,
        message: 'Something went wrong while processing your request. Please try again.',
      });
      expect(boomRes.body).not.toContain('sensitive internal stack details');
    });

    it('resolves request.ip accurately across TRUST_PROXY_HOPS = 0, 1, and 2', async () => {
      const xff = '198.51.100.7, 203.0.113.42, 172.16.0.10';

      for (const [hops, expectedIp] of [
        ['0', '127.0.0.1'],
        ['1', '172.16.0.10'],
        ['2', '203.0.113.42'],
      ] as const) {
        const { app } = await makeApp(undefined, { TRUST_PROXY_HOPS: hops });
        app.get('/__test/ip', async (request) => ({ ip: request.ip }));

        const res = await app.inject({
          method: 'GET',
          url: '/__test/ip',
          remoteAddress: '127.0.0.1',
          headers: { 'x-forwarded-for': xff },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ ip: expectedIp });
      }
    });
  });
});
