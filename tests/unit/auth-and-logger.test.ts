import { describe, expect, it } from 'vitest';
import { timingSafeEquals } from '../../src/lib/admin-auth.js';
import { buildLoggerOptions } from '../../src/lib/logger.js';

describe('admin-auth helpers', () => {
  it('compares tokens safely regardless of length differences', () => {
    expect(timingSafeEquals('secret-token-value', 'secret-token-value')).toBe(true);
    expect(timingSafeEquals('secret-token-value', 'secret-token-valuf')).toBe(false);
    expect(timingSafeEquals('short', 'much-longer-secret-token')).toBe(false);
    expect(timingSafeEquals('', '')).toBe(true);
  });
});

describe('logger options', () => {
  it('disables logging when logLevel is silent', () => {
    expect(
      buildLoggerOptions({ nodeEnv: 'test', isLocalDevOrTest: true, logLevel: 'silent' }),
    ).toBe(false);
  });

  it('enables pino-pretty ONLY for local development and omits it for deployed/prod environments', () => {
    const localDev = buildLoggerOptions({
      nodeEnv: 'development',
      isLocalDevOrTest: true,
      logLevel: 'info',
    });
    expect(localDev).toMatchObject({
      level: 'info',
      transport: { target: 'pino-pretty' },
    });

    const deployedDev = buildLoggerOptions({
      nodeEnv: 'development',
      isLocalDevOrTest: false,
      logLevel: 'info',
    });
    expect(typeof deployedDev).toBe('object');
    expect(deployedDev && typeof deployedDev === 'object' && 'transport' in deployedDev).toBe(
      false,
    );

    const prod = buildLoggerOptions({
      nodeEnv: 'production',
      isLocalDevOrTest: false,
      logLevel: 'info',
    });
    expect(typeof prod).toBe('object');
    expect(prod && typeof prod === 'object' && 'transport' in prod).toBe(false);
  });

  it('redacts sensitive headers and both top-level and nested secret fields', () => {
    const opts = buildLoggerOptions({
      nodeEnv: 'production',
      isLocalDevOrTest: false,
      logLevel: 'info',
    });
    expect(opts).toBeTypeOf('object');
    const redact = (opts as { redact?: { paths: string[]; censor: string } }).redact;
    expect(redact?.censor).toBe('[REDACTED]');
    expect(redact?.paths).toEqual(
      expect.arrayContaining([
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-api-key"]',
        'res.headers["set-cookie"]',
        'adminApiKey',
        '*.adminApiKey',
        'healthReadyToken',
        '*.healthReadyToken',
        'ipHashSalt',
        '*.ipHashSalt',
        'resendApiKey',
        '*.resendApiKey',
        'turnstileSecretKey',
        '*.turnstileSecretKey',
        'turnstileToken',
        '*.turnstileToken',
        'databaseUrl',
        '*.databaseUrl',
        'databaseUrlUnpooled',
        '*.databaseUrlUnpooled',
      ]),
    );
  });
});
