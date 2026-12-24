import { buildApp, type AppContext } from '../../src/app.js';
import type { AppDatabase } from '../../src/db/client.js';
import { buildKeyring } from '../../src/lib/crypto.js';
import type { AppEnv } from '../../src/lib/env.js';
import type { FetchLike } from '../../src/services/notification-dispatcher.js';

export const TEST_ADMIN_API_KEY = 'test-admin-api-key-0123456789abcdef012345';
export const TEST_ADMIN_ORIGIN = 'https://admin.hwaqar.dev';
export const TEST_ENCRYPTION_KEY_PROD =
  '1111111111111111111111111111111111111111111111111111111111111111';
export const TEST_ENCRYPTION_KEY_STAGING =
  '9999999999999999999999999999999999999999999999999999999999999999';

export const TEST_SANDBOX_WEBHOOK =
  'https://discord.com/api/webhooks/111111111111111111/sandbox-mock-token-aaaa1111bbbb2222';
export const TEST_LIVE_WEBHOOK =
  'https://discord.com/api/webhooks/222222222222222222/live-mock-token-cccc3333dddd4444';
export const TEST_AUDIT_WEBHOOK =
  'https://discord.com/api/webhooks/333333333333333333/audit-mock-token-eeee5555ffff6666';

export interface CapturedWebhookCall {
  url: string;
  body: Record<string, unknown>;
}

export interface TestAppHarness extends AppContext {
  env: AppEnv;
  capturedCalls: CapturedWebhookCall[];
  setFetchBehavior: (fn: FetchLike) => void;
}

export async function createTestApp(
  db: AppDatabase,
  envOverrides: Partial<AppEnv> = {},
): Promise<TestAppHarness> {
  const capturedCalls: CapturedWebhookCall[] = [];

  let currentFetch: FetchLike = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const parsedBody =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    capturedCalls.push({ url, body: parsedBody });
    return new Response(JSON.stringify({ id: `msg_${capturedCalls.length}` }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const fetchImpl: FetchLike = (input, init) => currentFetch(input, init);

  const env: AppEnv = {
    nodeEnv: 'test',
    appEnv: 'test',
    host: '127.0.0.1',
    port: 0,
    logLevel: 'silent',
    databaseUrl: process.env.DATABASE_URL ?? 'postgresql://localhost:5433/test',
    databaseUrlUnpooled: process.env.DATABASE_URL_UNPOOLED ?? null,
    databaseSsl: 'auto',
    adminApiKey: TEST_ADMIN_API_KEY,
    ipHashSalt: 'test-ip-hash-salt-0123456789',
    secretsKeyring: buildKeyring({ activeVersion: 1, activeKeyRaw: TEST_ENCRYPTION_KEY_PROD }),
    allowLiveDelivery: true,
    trustProxyHops: 1,
    extraAllowedOrigins: ['http://localhost:4321'],
    adminAllowedOrigins: [TEST_ADMIN_ORIGIN],
    discordSandboxWebhookUrl: TEST_SANDBOX_WEBHOOK,
    discordInternalAuditWebhookUrl: null,
    rateLimitLeadsMax: 50,
    rateLimitAdminMax: 200,
    rateLimitWindowMs: 60_000,
    usedDevSecretFallback: false,
    ...envOverrides,
  };

  const ctx = await buildApp({
    env,
    db,
    fetchImpl,
    notificationTimeoutMs: 1_000,
    notificationRetryDelayMs: 10,
    corsCacheTtlMs: 30_000,
  });

  return {
    ...ctx,
    env,
    capturedCalls,
    setFetchBehavior: (fn) => {
      currentFetch = fn;
    },
  };
}
