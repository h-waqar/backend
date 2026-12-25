import { DrizzleQueryError } from 'drizzle-orm/errors';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { timingSafeEquals } from '../../src/lib/admin-auth.js';
import { buildLoggerOptions, serializeSafeError } from '../../src/lib/logger.js';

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

  it('redacts sensitive headers, secret fields, and defense-in-depth error query/param paths', () => {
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
        'err.params',
        'err.query',
        'err.detail',
        'err.parameters',
        'err.internalQuery',
        'err.where',
      ]),
    );
  });
});

describe('serializeSafeError & Pino integration', () => {
  function buildPiiDrizzleError() {
    const pii = {
      customerName: 'Jordan Rivera-Sensitive',
      customerContact: '+1 (214) 555-0199',
      customerEmail: 'jordan.rivera.private@example.test',
      notes: 'VIN 1HGCM82633A004352 gate code 8842',
      userAgent: 'Mozilla/5.0 PrivateSubmissionAgent/9.9',
    };

    const pgCause = Object.assign(
      new Error(
        'duplicate key value violates unique constraint "submissions_site_idempotency_uidx"',
      ),
      {
        name: 'DatabaseError',
        code: '23505',
        severity: 'ERROR',
        schema: 'public',
        table: 'submissions',
        column: 'idempotency_key',
        constraint: 'submissions_site_idempotency_uidx',
        routine: '_bt_check_unique',
        detail: `Key (customer_email, customer_contact)=(${pii.customerEmail}, ${pii.customerContact}) already exists.`,
        internalQuery: `SELECT '${pii.customerName}' FROM submissions`,
        where: `PL/pgSQL function check_submission() line 4 with ${pii.notes}`,
        parameters: [pii.customerName, pii.customerEmail, pii.userAgent],
        hint: `Inspect UA ${pii.userAgent}`,
      },
    );

    const query =
      'insert into "submissions" ("customer_name", "customer_contact", "customer_email", "notes", "user_agent") values ($1, $2, $3, $4, $5)';
    const params = [
      pii.customerName,
      pii.customerContact,
      pii.customerEmail,
      pii.notes,
      pii.userAgent,
    ];
    const drizzleErr = new DrizzleQueryError(query, params, pgCause);

    return { pii, drizzleErr };
  }

  it('strips all SQL, params, and Postgres PII fields across both { err } and { error } in real Pino JSON logs', async () => {
    const { pii, drizzleErr } = buildPiiDrizzleError();

    // Sanity check: raw DrizzleQueryError embeds PII in both message and V8 stack header
    expect(drizzleErr.message).toContain(pii.customerEmail);
    expect(drizzleErr.stack).toContain(pii.customerName);

    const lines: string[] = [];
    const opts = buildLoggerOptions({
      nodeEnv: 'production',
      isLocalDevOrTest: false,
      logLevel: 'error',
    });
    expect(typeof opts).toBe('object');
    if (typeof opts !== 'object' || opts === null) {
      throw new Error('Expected logger options object');
    }

    const app = Fastify({
      logger: {
        ...opts,
        stream: {
          write(msg: string) {
            lines.push(msg);
          },
        },
      },
    });

    try {
      app.log.error({ err: drizzleErr }, 'Unhandled server error');
      app.log.error({ error: drizzleErr }, 'Outbox processing failed');
    } finally {
      await app.close();
    }

    expect(lines).toHaveLength(2);

    for (const [index, key] of [
      [0, 'err'],
      [1, 'error'],
    ] as const) {
      const rawLine = lines[index]!;

      for (const secretOrPii of Object.values(pii)) {
        expect(rawLine).not.toContain(secretOrPii);
      }
      expect(rawLine).not.toContain('Failed query');
      expect(rawLine).not.toContain('params');
      expect(rawLine).not.toContain('detail');
      expect(rawLine).not.toContain('internalQuery');
      expect(rawLine).not.toContain('where');
      expect(rawLine).not.toContain('parameters');
      expect(rawLine).not.toContain('insert into');

      const parsed = JSON.parse(rawLine) as Record<string, Record<string, unknown>>;
      const serializedErr = parsed[key]!;
      expect(serializedErr.type).toBe('DrizzleQueryError');
      expect(serializedErr.message).toBe('Database query failed');
      expect(serializedErr.query).toBeUndefined();
      expect(serializedErr.params).toBeUndefined();

      expect(typeof serializedErr.stack).toBe('string');
      const stack = String(serializedErr.stack);
      expect(stack.startsWith('DrizzleQueryError: Database query failed\n')).toBe(true);
      expect(stack).toMatch(/^\s+at\s/m);

      const cause = serializedErr.cause as Record<string, unknown>;
      expect(cause.type).toBe('DatabaseError');
      expect(cause.code).toBe('23505');
      expect(cause.constraint).toBe('submissions_site_idempotency_uidx');
      expect(cause.table).toBe('submissions');
      expect(cause.schema).toBe('public');
      expect(cause.column).toBe('idempotency_key');
      expect(cause.severity).toBe('ERROR');
      expect(cause.routine).toBe('_bt_check_unique');
      expect(cause.detail).toBeUndefined();
      expect(cause.internalQuery).toBeUndefined();
      expect(cause.where).toBeUndefined();
      expect(cause.parameters).toBeUndefined();
      expect(cause.hint).toBeUndefined();
    }
  });

  it('handles cyclic cause chains, recursion depth caps, AggregateError capping, and non-object errors safely', () => {
    const errA = new Error('Outer error') as Error & { cause?: unknown };
    const errB = new Error('Inner error') as Error & { cause?: unknown };
    errA.cause = errB;
    errB.cause = errA;

    const cyclic = serializeSafeError(errA);
    expect(cyclic.message).toBe('Outer error');
    const inner = cyclic.cause as Record<string, unknown>;
    expect(inner.message).toBe('Inner error');
    expect(inner.cause).toEqual({
      type: 'Error',
      message: '[Truncated error cause]',
    });

    // Self-cycle
    const selfErr = new Error('Self cycle') as Error & { cause?: unknown };
    selfErr.cause = selfErr;
    expect(serializeSafeError(selfErr).cause).toEqual({
      type: 'Error',
      message: '[Truncated error cause]',
    });

    // Deep chain truncated at depth >= 5
    let deepest: Error = new Error('Level 6');
    for (let i = 5; i >= 0; i -= 1) {
      deepest = new Error(`Level ${i}`, { cause: deepest });
    }
    let cursor = serializeSafeError(deepest);
    for (let i = 0; i < 5; i += 1) {
      expect(cursor.message).toBe(`Level ${i}`);
      cursor = cursor.cause as Record<string, unknown>;
    }
    expect(cursor).toEqual({
      type: 'Error',
      message: '[Truncated error cause]',
    });

    // Non-object errors never leak raw string payloads
    expect(serializeSafeError('raw PII string jane@example.com')).toEqual({
      type: 'string',
      message: 'Non-object error',
    });
    expect(serializeSafeError(null)).toEqual({
      type: 'null',
      message: 'Non-object error',
    });
    expect(serializeSafeError(undefined)).toEqual({
      type: 'undefined',
      message: 'Non-object error',
    });

    // AggregateError entries capped at 5
    const agg = new AggregateError(
      Array.from({ length: 8 }, (_, idx) => new Error(`Sub-error ${idx}`)),
      'Multiple failures',
    );
    const serializedAgg = serializeSafeError(agg);
    expect(serializedAgg.type).toBe('AggregateError');
    expect(Array.isArray(serializedAgg.errors)).toBe(true);
    expect((serializedAgg.errors as unknown[]).length).toBe(5);
  });

  it('strips trailing params blocks from non-Drizzle errors and omits stack when no stack frames exist', () => {
    const errWithParams = Object.assign(
      new Error('Query wrapper failed\nparams: secret@example.com, +1-555-0100'),
      {
        statusCode: 500,
        errno: -111,
        syscall: 'connect',
        body: { customerEmail: 'secret@example.com' },
        headers: { authorization: 'Bearer top-secret' },
        stack:
          'Error: Query wrapper failed\nparams: secret@example.com, +1-555-0100\n    at doWork (/app/src/work.ts:10:5)',
      },
    );

    const serialized = serializeSafeError(errWithParams);
    expect(serialized.message).toBe('Query wrapper failed');
    expect(serialized.statusCode).toBe(500);
    expect(serialized.errno).toBe(-111);
    expect(serialized.syscall).toBe('connect');
    expect(serialized.body).toBeUndefined();
    expect(serialized.headers).toBeUndefined();
    expect(serialized.stack).toBe(
      'Error: Query wrapper failed\n    at doWork (/app/src/work.ts:10:5)',
    );
    expect(JSON.stringify(serialized)).not.toContain('secret@example.com');
    expect(JSON.stringify(serialized)).not.toContain('top-secret');

    const framelessErr = Object.assign(new Error('No frames'), {
      stack: 'Error: No frames\nsome extra leaked text',
    });
    const serializedFrameless = serializeSafeError(framelessErr);
    expect(serializedFrameless.stack).toBeUndefined();
    expect('stack' in serializedFrameless).toBe(false);
  });

  it('never leaks multiline customer PII starting with indented "at " inside DrizzleQueryError params and fails closed on mismatched stacks', () => {
    const piiEmail = 'multiline-secret@example.test';
    const piiPhone = '555-0199-8877';
    const multilineNote = [
      'Please meet me tomorrow',
      `  at ${piiPhone} or email ${piiEmail}`,
      `    at fakeFrame (/app/src/x.ts:1:1) ${piiEmail}`,
    ].join('\n');

    const drizzleErr = new DrizzleQueryError(
      'insert into "submissions" ("notes") values ($1)',
      [multilineNote],
      new Error('connection terminated unexpectedly'),
    );

    // Confirm raw V8 stack embeds both indented "at " lines from params
    expect(drizzleErr.stack).toContain(`  at ${piiPhone}`);
    expect(drizzleErr.stack).toContain(`    at fakeFrame (/app/src/x.ts:1:1) ${piiEmail}`);

    const serialized = serializeSafeError(drizzleErr);
    const json = JSON.stringify(serialized);
    expect(json).not.toContain(piiEmail);
    expect(json).not.toContain(piiPhone);
    expect(json).not.toContain('fakeFrame');
    expect(json).not.toContain('Please meet me tomorrow');
    expect(serialized.type).toBe('DrizzleQueryError');
    expect(serialized.message).toBe('Database query failed');
    expect(typeof serialized.stack).toBe('string');
    expect(String(serialized.stack).startsWith('DrizzleQueryError: Database query failed\n')).toBe(
      true,
    );
    expect(String(serialized.stack)).toMatch(/^ {4}at\s/m);

    // Fail closed when stack header no longer matches rawMessage (e.g., mutated message after stack materialized)
    const tamperedDrizzle = new DrizzleQueryError(
      'insert into "submissions" ("notes") values ($1)',
      [`  at ${piiPhone} ${piiEmail}`],
      new Error('boom'),
    );
    expect(tamperedDrizzle.stack).toContain(piiEmail);
    tamperedDrizzle.message = 'Failed query: overwritten';
    const serializedTampered = serializeSafeError(tamperedDrizzle);
    expect(serializedTampered.stack).toBeUndefined();
    expect(JSON.stringify(serializedTampered)).not.toContain(piiEmail);
    expect(JSON.stringify(serializedTampered)).not.toContain(piiPhone);

    // Fail closed if non-frame or PII-bearing lines appear in stack remainder (e.g. truncated message or appended lines)
    const mutatedRemainder = new DrizzleQueryError(
      'insert into "submissions" ("notes") values ($1)',
      ['clean'],
      new Error('boom'),
    );
    mutatedRemainder.stack = `${mutatedRemainder.stack}\n    at leak (secret@example.test:1:1)`;
    const serializedMutated = serializeSafeError(mutatedRemainder);
    expect(serializedMutated.stack).toBeUndefined();
    expect(JSON.stringify(serializedMutated)).not.toContain('secret@example.test');

    // Fail closed for empty-message errors whose first stack line still carries a ": <message>" payload
    const emptyMsgWithHeader = Object.assign(new Error(''), {
      stack: `Error: leaked ${piiEmail}\n    at doWork (/app/src/work.ts:10:5)`,
    });
    const serializedEmptyMsg = serializeSafeError(emptyMsgWithHeader);
    expect(serializedEmptyMsg.stack).toBeUndefined();
    expect(JSON.stringify(serializedEmptyMsg)).not.toContain(piiEmail);

    // Public 1-arg signature works cleanly as an Array.prototype.map callback
    const mapped = [new Error('first'), new Error('second')].map(serializeSafeError);
    expect(mapped).toHaveLength(2);
    expect(mapped[0]?.message).toBe('first');
    expect(mapped[1]?.message).toBe('second');
  });
});
