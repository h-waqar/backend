import type { FastifyLoggerOptions } from 'fastify';
import type { PinoLoggerOptions } from 'fastify/types/logger.js';
import type { AppEnv } from './env.js';

export function buildLoggerOptions(
  env: Pick<AppEnv, 'nodeEnv' | 'isLocalDevOrTest' | 'logLevel'>,
): (FastifyLoggerOptions & PinoLoggerOptions) | boolean {
  if (env.logLevel === 'silent') {
    return false;
  }

  return {
    level: env.logLevel,
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'req.headers["x-api-key"]',
        'res.headers["set-cookie"]',
        'adminApiKey',
        'healthReadyToken',
        'ipHashSalt',
        'resendApiKey',
        'turnstileSecretKey',
        'turnstileToken',
        'databaseUrl',
        'databaseUrlUnpooled',
        '*.adminApiKey',
        '*.healthReadyToken',
        '*.ipHashSalt',
        '*.resendApiKey',
        '*.turnstileSecretKey',
        '*.turnstileToken',
        '*.databaseUrl',
        '*.databaseUrlUnpooled',
      ],
      censor: '[REDACTED]',
    },
    ...(env.isLocalDevOrTest && env.nodeEnv === 'development'
      ? {
          transport: {
            target: 'pino-pretty',
            options: {
              colorize: true,
              translateTime: 'SYS:HH:MM:ss.l',
              ignore: 'pid,hostname',
            },
          },
        }
      : {}),
  };
}
