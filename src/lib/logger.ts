import { DrizzleQueryError } from 'drizzle-orm/errors';
import type { FastifyLoggerOptions } from 'fastify';
import type { PinoLoggerOptions } from 'fastify/types/logger.js';
import type { AppEnv } from './env.js';

const MAX_ERROR_DEPTH = 5;
const MAX_AGGREGATE_ERRORS = 5;
const PARAMS_SUFFIX_PATTERN = /\r?\nparams:[\s\S]*$/i;
const FAILED_QUERY_PREFIX_PATTERN = /^Failed query:/i;
const STACK_FRAME_PATTERN = /^\s+at\s/;

type FastifyErrorSerializer = NonNullable<NonNullable<FastifyLoggerOptions['serializers']>['err']>;

function isDrizzleQueryError(err: object, rec: Record<string, unknown>): boolean {
  if (err instanceof DrizzleQueryError) {
    return true;
  }
  if ('query' in rec && 'params' in rec) {
    return true;
  }
  return typeof rec.message === 'string' && FAILED_QUERY_PREFIX_PATTERN.test(rec.message);
}

function resolveErrorType(err: object, rec: Record<string, unknown>, isDrizzle: boolean): string {
  if (isDrizzle) {
    return typeof rec.name === 'string' && rec.name === 'DrizzleQueryError'
      ? rec.name
      : 'DrizzleQueryError';
  }

  const rawName = typeof rec.name === 'string' ? rec.name.trim() : '';
  const ctorName =
    typeof err.constructor === 'function' && typeof err.constructor.name === 'string'
      ? err.constructor.name.trim()
      : '';

  if (rawName.length > 0 && rawName !== 'Error' && rawName !== 'error') {
    return rawName;
  }
  if (ctorName.length > 0 && ctorName !== 'Object') {
    return ctorName;
  }
  if (rawName.length > 0) {
    return rawName;
  }
  return 'Error';
}

function sanitizeStack(rawStack: unknown, type: string, safeMessage: string): string | undefined {
  if (typeof rawStack !== 'string' || rawStack.length === 0) {
    return undefined;
  }
  const frameLines = rawStack.split(/\r?\n/).filter((line) => STACK_FRAME_PATTERN.test(line));
  if (frameLines.length === 0) {
    return undefined;
  }
  const header = safeMessage.length > 0 ? `${type}: ${safeMessage}` : type;
  return [header, ...frameLines].join('\n');
}

/**
 * Allowlist-only error serializer for Pino/Fastify logs.
 * Prevents Drizzle SQL/params, Postgres `detail`/`internalQuery`/`where`/`parameters`,
 * and V8 `stack` headers from leaking customer PII into application logs.
 */
export function serializeSafeError(
  err: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): Record<string, unknown> {
  if (err === null || typeof err !== 'object') {
    return {
      type: err === null ? 'null' : typeof err,
      message: 'Non-object error',
    };
  }

  if (depth >= MAX_ERROR_DEPTH || seen.has(err)) {
    return {
      type: 'Error',
      message: '[Truncated error cause]',
    };
  }

  seen.add(err);

  const rec = err as Record<string, unknown>;
  const drizzleError = isDrizzleQueryError(err, rec);
  const type = resolveErrorType(err, rec, drizzleError);
  const safeMessage = drizzleError
    ? 'Database query failed'
    : typeof rec.message === 'string'
      ? rec.message.replace(PARAMS_SUFFIX_PATTERN, '')
      : '';

  const serialized: Record<string, unknown> = {
    type,
    message: safeMessage,
  };

  if (typeof rec.code === 'string') {
    serialized.code = rec.code;
  }
  if (typeof rec.statusCode === 'number' && Number.isFinite(rec.statusCode)) {
    serialized.statusCode = rec.statusCode;
  }
  if (
    typeof rec.errno === 'string' ||
    (typeof rec.errno === 'number' && Number.isFinite(rec.errno))
  ) {
    serialized.errno = rec.errno;
  }
  if (typeof rec.syscall === 'string') {
    serialized.syscall = rec.syscall;
  }
  if (typeof rec.severity === 'string') {
    serialized.severity = rec.severity;
  }
  if (typeof rec.schema === 'string') {
    serialized.schema = rec.schema;
  }
  if (typeof rec.table === 'string') {
    serialized.table = rec.table;
  }
  if (typeof rec.column === 'string') {
    serialized.column = rec.column;
  }
  if (typeof rec.constraint === 'string') {
    serialized.constraint = rec.constraint;
  }
  if (typeof rec.routine === 'string') {
    serialized.routine = rec.routine;
  }

  const safeStack = sanitizeStack(rec.stack, type, safeMessage);
  if (safeStack !== undefined) {
    serialized.stack = safeStack;
  }

  if ('cause' in rec && rec.cause !== undefined && rec.cause !== null) {
    serialized.cause = serializeSafeError(rec.cause, depth + 1, seen);
  }

  if (Array.isArray(rec.errors) && rec.errors.length > 0) {
    serialized.errors = rec.errors
      .slice(0, MAX_AGGREGATE_ERRORS)
      .map((entry) => serializeSafeError(entry, depth + 1, seen));
  }

  return serialized;
}

export function buildLoggerOptions(
  env: Pick<AppEnv, 'nodeEnv' | 'isLocalDevOrTest' | 'logLevel'>,
): (FastifyLoggerOptions & PinoLoggerOptions) | boolean {
  if (env.logLevel === 'silent') {
    return false;
  }

  return {
    level: env.logLevel,
    serializers: {
      err: serializeSafeError as unknown as FastifyErrorSerializer,
      error: serializeSafeError,
    },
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
        'err.params',
        'err.query',
        'err.detail',
        'err.parameters',
        'err.internalQuery',
        'err.where',
        'error.params',
        'error.query',
        'error.detail',
        'error.parameters',
        'error.internalQuery',
        'error.where',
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
