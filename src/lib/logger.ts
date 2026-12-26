import { DrizzleQueryError } from 'drizzle-orm/errors';
import type { FastifyLoggerOptions } from 'fastify';
import type { PinoLoggerOptions } from 'fastify/types/logger.js';
import type { AppEnv } from './env.js';

const MAX_ERROR_DEPTH = 5;
const MAX_AGGREGATE_ERRORS = 5;
const PARAMS_SUFFIX_PATTERN = /\r?\nparams:[\s\S]*$/i;
const FAILED_QUERY_PREFIX_PATTERN = /^Failed query:/i;
const V8_FRAME_LOCATION =
  '(?:native|<anonymous>|index \\d+|(?:file:\\/\\/|node:|\\/|[A-Za-z]:\\\\)[^\\s()\\r\\n]+:\\d+:\\d+)';
const V8_STACK_FRAME_PATTERN = new RegExp(
  `^ {4}at (?:${V8_FRAME_LOCATION}|(?:async )?(?:new )?[A-Za-z0-9_$.<>\\[\\] ]+ \\(${V8_FRAME_LOCATION}\\))$`,
);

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

function matchHeaderPrefix(rawStack: string, rawMessage: string, rawName: string): string | null {
  const checkAt = (offset: number): string | null => {
    if (!rawStack.startsWith(rawMessage, offset)) {
      return null;
    }
    const after = rawStack.slice(offset + rawMessage.length);
    if (after.length === 0 || after.startsWith('\n') || after.startsWith('\r\n')) {
      return after;
    }
    return null;
  };

  const direct = checkAt(0);
  if (direct !== null) {
    return direct;
  }

  if (rawName.length > 0 && rawStack.startsWith(`${rawName}: `)) {
    const named = checkAt(rawName.length + 2);
    if (named !== null) {
      return named;
    }
  }

  const firstNewlineIdx = rawStack.indexOf('\n');
  const firstLineEnd = firstNewlineIdx === -1 ? rawStack.length : firstNewlineIdx;
  const firstLine = rawStack.slice(0, firstLineEnd);
  let searchFrom = 0;
  while (searchFrom < firstLine.length) {
    const colonIdx = firstLine.indexOf(': ', searchFrom);
    if (colonIdx === -1) break;
    const candidate = checkAt(colonIdx + 2);
    if (candidate !== null) {
      return candidate;
    }
    searchFrom = colonIdx + 2;
  }

  return null;
}

function stripLeadingMessageHeader(
  rawStack: string,
  rawMessage: string,
  rawName: string,
): string | null {
  const exact = matchHeaderPrefix(rawStack, rawMessage, rawName);
  if (exact !== null) {
    return exact;
  }

  // Fallback for CRLF-normalized stacks while still requiring exact prefix match
  const normalizedStack = rawStack.replace(/\r\n/g, '\n');
  const normalizedMessage = rawMessage.replace(/\r\n/g, '\n');
  if (normalizedStack !== rawStack || normalizedMessage !== rawMessage) {
    return matchHeaderPrefix(normalizedStack, normalizedMessage, rawName);
  }

  return null;
}

function extractValidatedV8Frames(remainder: string): string[] | null {
  const withoutLeadingEol = remainder.startsWith('\r\n')
    ? remainder.slice(2)
    : remainder.startsWith('\n')
      ? remainder.slice(1)
      : remainder;

  const lines = withoutLeadingEol.split(/\r?\n/);
  let end = lines.length;
  while (end > 0 && lines[end - 1] === '') {
    end -= 1;
  }
  const candidateLines = lines.slice(0, end);
  if (candidateLines.length === 0) {
    return null;
  }
  // Fail closed if ANY line in the remainder is not a strictly formatted V8 frame
  if (!candidateLines.every((line) => V8_STACK_FRAME_PATTERN.test(line))) {
    return null;
  }
  return candidateLines;
}

function sanitizeStack(
  rawStack: unknown,
  rawMessage: unknown,
  rawName: unknown,
  type: string,
  safeMessage: string,
  drizzleError: boolean,
): string | undefined {
  if (typeof rawStack !== 'string' || rawStack.length === 0) {
    return undefined;
  }

  const messageText = typeof rawMessage === 'string' ? rawMessage : '';
  const nameText = typeof rawName === 'string' ? rawName : '';
  let remainder: string;

  if (messageText.length > 0) {
    const stripped = stripLeadingMessageHeader(rawStack, messageText, nameText);
    if (stripped === null) {
      // Fail closed whenever the leading message header cannot be cleanly stripped
      return undefined;
    }
    remainder = stripped;
  } else {
    if (drizzleError) {
      return undefined;
    }
    const firstNewlineIdx = rawStack.indexOf('\n');
    const firstLine = (
      firstNewlineIdx === -1 ? rawStack : rawStack.slice(0, firstNewlineIdx)
    ).replace(/\r$/, '');
    if (firstLine !== '' && firstLine !== nameText && firstLine !== type && firstLine !== 'Error') {
      // Fail closed if line 0 carries an unexpected ": <message>" payload
      return undefined;
    }
    remainder = firstNewlineIdx === -1 ? '' : rawStack.slice(firstNewlineIdx + 1);
  }

  const frameLines = extractValidatedV8Frames(remainder);
  if (frameLines === null || frameLines.length === 0) {
    return undefined;
  }
  const header = safeMessage.length > 0 ? `${type}: ${safeMessage}` : type;
  return [header, ...frameLines].join('\n');
}

function serializeSafeErrorInternal(
  err: unknown,
  depth: number,
  seen: WeakSet<object>,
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

  const safeStack = sanitizeStack(
    rec.stack,
    rec.message,
    rec.name,
    type,
    safeMessage,
    drizzleError,
  );
  if (safeStack !== undefined) {
    serialized.stack = safeStack;
  }

  if ('cause' in rec && rec.cause !== undefined && rec.cause !== null) {
    serialized.cause = serializeSafeErrorInternal(rec.cause, depth + 1, seen);
  }

  if (Array.isArray(rec.errors) && rec.errors.length > 0) {
    serialized.errors = rec.errors
      .slice(0, MAX_AGGREGATE_ERRORS)
      .map((entry) => serializeSafeErrorInternal(entry, depth + 1, seen));
  }

  return serialized;
}

/**
 * Allowlist-only error serializer for Pino/Fastify logs.
 * Prevents Drizzle SQL/params, Postgres `detail`/`internalQuery`/`where`/`parameters`,
 * and V8 `stack` headers from leaking customer PII into application logs.
 */
export function serializeSafeError(err: unknown): Record<string, unknown> {
  return serializeSafeErrorInternal(err, 0, new WeakSet<object>());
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
