import { describe, expect, it, vi } from 'vitest';
import { computeSubmissionPayloadFingerprint } from '../../src/modules/forms/ingestion.js';
import {
  DEFAULT_OUTBOX_BACKOFF_MULTIPLIER,
  DEFAULT_OUTBOX_BASE_BACKOFF_MS,
  DEFAULT_OUTBOX_BATCH_SIZE,
  DEFAULT_OUTBOX_JITTER_RATIO,
  DEFAULT_OUTBOX_LEASE_MS,
  DEFAULT_OUTBOX_MAX_ATTEMPTS,
  DEFAULT_OUTBOX_MAX_BACKOFF_MS,
  computeOutboxRetryBackoffMs,
} from '../../src/modules/forms/outbox-worker.js';
import {
  RESEND_API_URL,
  createResendClient,
  escapeHtml,
  renderSubmissionEmail,
} from '../../src/modules/forms/resend.js';
import {
  MAX_PAYLOAD_DEPTH,
  formSubmissionBodySchema,
  idempotencyKeyHeaderSchema,
  sanitizeReplyToEmail,
} from '../../src/modules/forms/schemas.js';
import {
  TURNSTILE_SITEVERIFY_URL,
  createTurnstileVerifier,
} from '../../src/modules/forms/turnstile.js';

function buildValidSubmissionBody(overrides: Record<string, unknown> = {}) {
  return {
    customerName: 'Jordan Lee',
    customerContact: '+1 (214) 555-0199',
    turnstileToken: 'cf-turnstile-token-valid-12345',
    ...overrides,
  };
}

function buildNestedObject(levels: number): Record<string, unknown> {
  let current: unknown = 'leaf';
  for (let i = 0; i < levels; i += 1) {
    current = { nested: current };
  }
  return current as Record<string, unknown>;
}

describe('forms schemas and email hygiene', () => {
  describe('formSubmissionBodySchema', () => {
    it('applies default formType "contact" and normalizes blank optional fields to null', () => {
      const parsed = formSubmissionBodySchema.parse(
        buildValidSubmissionBody({
          customerEmail: '',
          notes: '',
          sourceUrl: '',
        }),
      );

      expect(parsed.formType).toBe('contact');
      expect(parsed.customerName).toBe('Jordan Lee');
      expect(parsed.customerContact).toBe('+1 (214) 555-0199');
      expect(parsed.customerEmail).toBeNull();
      expect(parsed.notes).toBeNull();
      expect(parsed.sourceUrl).toBeNull();
      expect(parsed.payload).toEqual({});
    });

    it('normalizes whitespace-only customerEmail, notes, and sourceUrl to null and lowercases valid emails', () => {
      const blankParsed = formSubmissionBodySchema.parse(
        buildValidSubmissionBody({
          customerEmail: '   ',
          notes: '   \t\n  ',
          sourceUrl: '   ',
        }),
      );
      expect(blankParsed.customerEmail).toBeNull();
      expect(blankParsed.notes).toBeNull();
      expect(blankParsed.sourceUrl).toBeNull();

      const validParsed = formSubmissionBodySchema.parse(
        buildValidSubmissionBody({
          formType: 'quote_request-2',
          customerEmail: '  Jordan.Lee+Quote@Example.COM  ',
          notes: '  Ceramic coating on 2024 Porsche 911  ',
          sourceUrl: '  https://demo.v3.cardetailing.hwaqar.me/contact?pkg=gold  ',
        }),
      );
      expect(validParsed.formType).toBe('quote_request-2');
      expect(validParsed.customerEmail).toBe('jordan.lee+quote@example.com');
      expect(validParsed.notes).toBe('Ceramic coating on 2024 Porsche 911');
      expect(validParsed.sourceUrl).toBe('https://demo.v3.cardetailing.hwaqar.me/contact?pkg=gold');
    });

    it('rejects CRLF, comma/semicolon multi-address, angle brackets, and consecutive dots in customerEmail', () => {
      for (const badEmail of [
        'user@example.com\r\nBcc: evil@example.com',
        'user@example.com\nX-Injected: yes',
        'user@example.com\r',
        'a@example.com,b@example.com',
        'a@example.com, b@example.com',
        'a@example.com;b@example.com',
        'a..b@example.com',
        'user@example..com',
        'Jordan <user@example.com>',
        'user\0@example.com',
      ]) {
        const result = formSubmissionBodySchema.safeParse(
          buildValidSubmissionBody({ customerEmail: badEmail }),
        );
        expect(result.success, `Expected customerEmail "${badEmail}" to be rejected`).toBe(false);
      }
    });

    it('rejects javascript:, data:, ftp:, and control-character sourceUrl values', () => {
      for (const badUrl of [
        'javascript:alert(1)',
        'JAVASCRIPT:alert(document.cookie)',
        'data:text/html,<script>alert(1)</script>',
        'ftp://files.example.com/quote.pdf',
        'https://example.com/path\r\nInjected: 1',
        'not-a-url',
      ]) {
        const result = formSubmissionBodySchema.safeParse(
          buildValidSubmissionBody({ sourceUrl: badUrl }),
        );
        expect(result.success, `Expected sourceUrl "${badUrl}" to be rejected`).toBe(false);
      }
    });

    it('enforces maximum payload nesting depth of 8 and rejects null bytes and non-finite numbers', () => {
      expect(MAX_PAYLOAD_DEPTH).toBe(8);

      const okAtLimit = formSubmissionBodySchema.safeParse(
        buildValidSubmissionBody({ payload: buildNestedObject(8) }),
      );
      expect(okAtLimit.success).toBe(true);

      const tooDeepObject = formSubmissionBodySchema.safeParse(
        buildValidSubmissionBody({ payload: buildNestedObject(9) }),
      );
      expect(tooDeepObject.success).toBe(false);

      // Deep array exceeding depth 8
      let deepArray: unknown = ['leaf'];
      for (let i = 0; i < 8; i += 1) {
        deepArray = [deepArray];
      }
      const tooDeepArray = formSubmissionBodySchema.safeParse(
        buildValidSubmissionBody({ payload: { list: deepArray } }),
      );
      expect(tooDeepArray.success).toBe(false);

      const nullByteValue = formSubmissionBodySchema.safeParse(
        buildValidSubmissionBody({ payload: { vehicle: '911\0GT3' } }),
      );
      expect(nullByteValue.success).toBe(false);

      const nonFinite = formSubmissionBodySchema.safeParse(
        buildValidSubmissionBody({ payload: { mileage: Number.POSITIVE_INFINITY } }),
      );
      expect(nonFinite.success).toBe(false);
    });
  });

  describe('sanitizeReplyToEmail', () => {
    it('returns null for blank, nullish, multi-address, or CRLF-injected values and normalizes valid emails', () => {
      expect(sanitizeReplyToEmail('')).toBeNull();
      expect(sanitizeReplyToEmail('   ')).toBeNull();
      expect(sanitizeReplyToEmail(null)).toBeNull();
      expect(sanitizeReplyToEmail(undefined)).toBeNull();
      expect(sanitizeReplyToEmail('a@example.com, b@example.com')).toBeNull();
      expect(sanitizeReplyToEmail('a@example.com;b@example.com')).toBeNull();
      expect(sanitizeReplyToEmail('user@example.com\r\nBcc: attacker@example.com')).toBeNull();
      expect(sanitizeReplyToEmail('user@example.com\n')).toBeNull();
      expect(sanitizeReplyToEmail('Name <user@example.com>')).toBeNull();
      expect(sanitizeReplyToEmail('bad..dots@example.com')).toBeNull();

      expect(sanitizeReplyToEmail('  Customer@Example.COM  ')).toBe('customer@example.com');
    });
  });

  describe('idempotencyKeyHeaderSchema', () => {
    it('enforces 8..128 printable non-whitespace ASCII characters', () => {
      expect(idempotencyKeyHeaderSchema.parse('12345678')).toBe('12345678');
      expect(idempotencyKeyHeaderSchema.parse('k'.repeat(128))).toBe('k'.repeat(128));
      expect(idempotencyKeyHeaderSchema.parse('  sub_2026-01_ABC!~$  ')).toBe('sub_2026-01_ABC!~$');

      for (const invalidKey of [
        '',
        '1234567',
        'k'.repeat(129),
        'abcd efgh',
        'abcd\tefgh',
        'abcd\r\nefgh',
        'abcd\x00efgh',
        'abcdéfg1',
      ]) {
        expect(
          idempotencyKeyHeaderSchema.safeParse(invalidKey).success,
          `Expected idempotency key "${invalidKey}" to be rejected`,
        ).toBe(false);
      }
    });
  });

  describe('computeSubmissionPayloadFingerprint', () => {
    it('produces distinct fingerprints for two different people even when customerEmail, notes, sourceUrl, and payload are empty or omitted', () => {
      const personA = formSubmissionBodySchema.parse({
        customerName: 'Alex Rivera',
        customerContact: '+1-555-0101',
        customerEmail: '',
        notes: '',
        sourceUrl: '',
        payload: {},
        turnstileToken: 'tok-a',
      });
      const personB = formSubmissionBodySchema.parse({
        customerName: 'Jordan Lee',
        customerContact: '+1-555-0102',
        customerEmail: '',
        notes: '',
        sourceUrl: '',
        payload: {},
        turnstileToken: 'tok-b',
      });
      const sameNameDifferentContact = formSubmissionBodySchema.parse({
        customerName: 'Alex Rivera',
        customerContact: '+1-555-0199',
        turnstileToken: 'tok-c',
      });
      const differentNameSameContact = formSubmissionBodySchema.parse({
        customerName: 'Sam Patel',
        customerContact: '+1-555-0101',
        customerEmail: null,
        notes: null,
        sourceUrl: null,
        turnstileToken: 'tok-d',
      });
      const samePersonDifferentPayload = formSubmissionBodySchema.parse({
        customerName: 'Alex Rivera',
        customerContact: '+1-555-0101',
        payload: { service: 'Interior Detail' },
        turnstileToken: 'tok-e',
      });
      const samePersonRetry = formSubmissionBodySchema.parse({
        customerName: '  alex rivera  ',
        customerContact: ' +1-555-0101 ',
        turnstileToken: 'tok-retry',
      });

      const fpA = computeSubmissionPayloadFingerprint(personA);
      const fpB = computeSubmissionPayloadFingerprint(personB);
      const fpSameName = computeSubmissionPayloadFingerprint(sameNameDifferentContact);
      const fpSameContact = computeSubmissionPayloadFingerprint(differentNameSameContact);
      const fpDiffPayload = computeSubmissionPayloadFingerprint(samePersonDifferentPayload);
      const fpRetry = computeSubmissionPayloadFingerprint(samePersonRetry);

      expect(new Set([fpA, fpB, fpSameName, fpSameContact, fpDiffPayload]).size).toBe(5);
      expect(fpRetry).toBe(fpA);
    });
  });
});

describe('createTurnstileVerifier', () => {
  const FIXED_NOW = new Date('2026-06-15T12:00:00.000Z');
  const VALID_SECRET = '0x4AAAAAAAbC9dEf2gHi5jKl8mNo1pQr4sTu7vWx';

  it('fails closed (reason: unavailable) when secretKey is missing or blank without calling fetch', async () => {
    for (const secretKey of [null, undefined, '', '   ']) {
      const fetchImpl = vi.fn<typeof fetch>();
      const verifier = createTurnstileVerifier({
        secretKey,
        fetchImpl,
        now: () => FIXED_NOW,
      });

      const result = await verifier.verify({
        token: 'some-token',
        expectedHostname: 'demo.v3.cardetailing.hwaqar.me',
        expectedAction: 'form_submit',
      });

      expect(result).toEqual({
        ok: false,
        reason: 'unavailable',
        message: 'Verification service temporarily unavailable. Please try again.',
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    }
  });

  it('fails closed (reason: unavailable) on network error, timeout/AbortError, HTTP 500, and malformed JSON', async () => {
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    const timeoutError = new Error('Timed out');
    timeoutError.name = 'TimeoutError';

    const unavailableFetchMocks: Array<() => Promise<Response>> = [
      async () => {
        throw new TypeError('fetch failed');
      },
      async () => {
        throw abortError;
      },
      async () => {
        throw timeoutError;
      },
      async () => new Response('internal error', { status: 500 }),
      async () => new Response('bad gateway', { status: 502 }),
      async () => new Response('{not valid json', { status: 200 }),
      async () => new Response('null', { status: 200 }),
      async () => new Response('[]', { status: 200 }),
      async () => new Response(JSON.stringify({ hostname: 'example.com' }), { status: 200 }),
    ];

    for (const mockFn of unavailableFetchMocks) {
      const verifier = createTurnstileVerifier({
        secretKey: VALID_SECRET,
        fetchImpl: vi.fn<typeof fetch>(mockFn),
        now: () => FIXED_NOW,
      });

      const result = await verifier.verify({
        token: 'valid-looking-token',
        expectedHostname: 'demo.v3.cardetailing.hwaqar.me',
        expectedAction: 'form_submit',
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('unavailable');
      }
    }
  });

  it('returns reason: invalid when Cloudflare reports success: false with client-only error codes', async () => {
    const verifier = createTurnstileVerifier({
      secretKey: VALID_SECRET,
      fetchImpl: vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              success: false,
              'error-codes': ['invalid-input-response', 'timeout-or-duplicate'],
            }),
            { status: 200 },
          ),
      ),
      now: () => FIXED_NOW,
    });

    const result = await verifier.verify({
      token: 'replayed-token',
      expectedHostname: 'demo.v3.cardetailing.hwaqar.me',
      expectedAction: 'form_submit',
    });

    expect(result).toEqual({
      ok: false,
      reason: 'invalid',
      message: 'Bot verification failed. Please try again.',
      errorCodes: ['invalid-input-response', 'timeout-or-duplicate'],
    });
  });

  it('maps Cloudflare server/configuration error codes (alone or mixed with client errors) to reason: unavailable', async () => {
    const cases: Array<{ reported: string[]; expected: string[] }> = [
      { reported: ['internal-error'], expected: ['internal-error'] },
      { reported: ['invalid-input-secret'], expected: ['invalid-input-secret'] },
      { reported: ['missing-input-secret'], expected: ['missing-input-secret'] },
      { reported: ['bad-request'], expected: ['bad-request'] },
      {
        reported: ['invalid-input-response', 'internal-error'],
        expected: ['internal-error'],
      },
    ];

    for (const testCase of cases) {
      const verifier = createTurnstileVerifier({
        secretKey: VALID_SECRET,
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response(
              JSON.stringify({
                success: false,
                'error-codes': testCase.reported,
              }),
              { status: 200 },
            ),
        ),
        now: () => FIXED_NOW,
      });

      const result = await verifier.verify({
        token: 'some-token',
        expectedHostname: 'demo.v3.cardetailing.hwaqar.me',
        expectedAction: 'form_submit',
      });

      expect(result).toEqual({
        ok: false,
        reason: 'unavailable',
        message: 'Verification service temporarily unavailable. Please try again.',
        errorCodes: testCase.expected,
      });
    }
  });

  it('enforces hostname match (case-insensitively) and rejects hostname mismatches', async () => {
    const mismatchVerifier = createTurnstileVerifier({
      secretKey: VALID_SECRET,
      fetchImpl: vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              success: true,
              hostname: 'other-site.example.com',
              action: 'form_submit',
              challenge_ts: '2026-06-15T11:59:30.000Z',
            }),
            { status: 200 },
          ),
      ),
      now: () => FIXED_NOW,
    });

    const mismatch = await mismatchVerifier.verify({
      token: 'token-1',
      expectedHostname: 'demo.v3.cardetailing.hwaqar.me',
      expectedAction: 'form_submit',
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) {
      expect(mismatch.reason).toBe('invalid');
      if (mismatch.reason === 'invalid') {
        expect(mismatch.errorCodes).toContain('hostname-mismatch');
      }
    }

    const caseInsensitiveVerifier = createTurnstileVerifier({
      secretKey: VALID_SECRET,
      fetchImpl: vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              success: true,
              hostname: 'DEMO.V3.CARDETAILING.HWAQAR.ME',
              action: 'form_submit',
              challenge_ts: '2026-06-15T11:59:30.000Z',
            }),
            { status: 200 },
          ),
      ),
      now: () => FIXED_NOW,
    });

    const matched = await caseInsensitiveVerifier.verify({
      token: 'token-2',
      expectedHostname: 'demo.v3.cardetailing.hwaqar.me',
      expectedAction: 'form_submit',
    });
    expect(matched).toEqual({
      ok: true,
      hostname: 'demo.v3.cardetailing.hwaqar.me',
      action: 'form_submit',
      challengeTs: '2026-06-15T11:59:30.000Z',
    });
  });

  it('rejects action mismatch', async () => {
    const verifier = createTurnstileVerifier({
      secretKey: VALID_SECRET,
      fetchImpl: vi.fn<typeof fetch>(
        async () =>
          new Response(
            JSON.stringify({
              success: true,
              hostname: 'demo.v3.cardetailing.hwaqar.me',
              action: 'login',
              challenge_ts: '2026-06-15T11:59:30.000Z',
            }),
            { status: 200 },
          ),
      ),
      now: () => FIXED_NOW,
    });

    const result = await verifier.verify({
      token: 'token-action',
      expectedHostname: 'demo.v3.cardetailing.hwaqar.me',
      expectedAction: 'form_submit',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('invalid');
      if (result.reason === 'invalid') {
        expect(result.errorCodes).toContain('action-mismatch');
      }
    }
  });

  it('rejects expired (> 5 min), far-future (> 60s), missing, or malformed challenge_ts', async () => {
    const invalidTimestamps: Array<unknown> = [
      '2026-06-15T11:54:59.000Z', // 5m 1s old (> 300s)
      '2026-06-15T12:01:01.000Z', // 61s in future (> 60s)
      undefined,
      '',
      'not-a-timestamp',
      '2026-06-15',
    ];

    for (const challengeTs of invalidTimestamps) {
      const verifier = createTurnstileVerifier({
        secretKey: VALID_SECRET,
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response(
              JSON.stringify({
                success: true,
                hostname: 'demo.v3.cardetailing.hwaqar.me',
                action: 'form_submit',
                ...(challengeTs !== undefined ? { challenge_ts: challengeTs } : {}),
              }),
              { status: 200 },
            ),
        ),
        now: () => FIXED_NOW,
      });

      const result = await verifier.verify({
        token: 'token-ts',
        expectedHostname: 'demo.v3.cardetailing.hwaqar.me',
        expectedAction: 'form_submit',
      });
      expect(result.ok, `Expected challenge_ts ${String(challengeTs)} to fail`).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('invalid');
      }
    }
  });

  it('posts URL-encoded secret, response, and remoteip and succeeds on valid verification', async () => {
    const fetchImpl = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            success: true,
            hostname: 'demo.v3.cardetailing.hwaqar.me',
            action: 'form_submit',
            challenge_ts: '2026-06-15T11:58:00.000Z',
          }),
          { status: 200 },
        ),
    );

    const verifier = createTurnstileVerifier({
      secretKey: VALID_SECRET,
      fetchImpl,
      now: () => FIXED_NOW,
    });

    const result = await verifier.verify({
      token: 'cf-live-token-xyz',
      expectedHostname: 'demo.v3.cardetailing.hwaqar.me',
      expectedAction: 'form_submit',
      remoteIp: '203.0.113.42',
    });

    expect(result).toEqual({
      ok: true,
      hostname: 'demo.v3.cardetailing.hwaqar.me',
      action: 'form_submit',
      challengeTs: '2026-06-15T11:58:00.000Z',
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(TURNSTILE_SITEVERIFY_URL);
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)['Content-Type']).toBe(
      'application/x-www-form-urlencoded',
    );
    const bodyParams = new URLSearchParams(String(init?.body));
    expect(bodyParams.get('secret')).toBe(VALID_SECRET);
    expect(bodyParams.get('response')).toBe('cf-live-token-xyz');
    expect(bodyParams.get('remoteip')).toBe('203.0.113.42');
  });
});

describe('createResendClient and renderSubmissionEmail', () => {
  const SECRET_RESEND_KEY = 're_W4nM8pQ2vK9xL3tR6yZ1bC5dF7gH0jN2';
  const RECIPIENT_EMAIL = 'private-recipient-check@example.test';
  const FIXED_NOW = new Date('2026-06-15T12:00:00.000Z');

  const sampleEmail = {
    idempotencyKey: 'outbox-uuid-1234-5678',
    from: 'Site Notifications <notifications@mail.example.com>',
    to: RECIPIENT_EMAIL,
    replyTo: 'customer@example.com',
    subject: 'New contact submission (APX-2026-4K9M) — Apex Ceramic Studio',
    text: 'Hello',
    html: '<p>Hello</p>',
  };

  describe('createResendClient', () => {
    it('returns non-retryable error when apiKey is missing without calling fetch', async () => {
      for (const apiKey of [null, undefined, '', '   ']) {
        const fetchImpl = vi.fn<typeof fetch>();
        const client = createResendClient({ apiKey, fetchImpl });

        const result = await client.sendEmail(sampleEmail);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.retryable).toBe(false);
          expect(result.error).not.toContain(RECIPIENT_EMAIL);
        }
        expect(fetchImpl).not.toHaveBeenCalled();
      }
    });

    it('sends Bearer authorization, Idempotency-Key header, and returns messageId on 200 OK', async () => {
      const fetchImpl = vi.fn<typeof fetch>(
        async () => new Response(JSON.stringify({ id: 're_msg_998877' }), { status: 200 }),
      );
      const client = createResendClient({
        apiKey: SECRET_RESEND_KEY,
        fetchImpl,
        now: () => FIXED_NOW,
      });

      const result = await client.sendEmail(sampleEmail);
      expect(result).toEqual({
        ok: true,
        messageId: 're_msg_998877',
      });

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      const [url, init] = fetchImpl.mock.calls[0]!;
      expect(url).toBe(RESEND_API_URL);
      expect(init?.method).toBe('POST');
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe(`Bearer ${SECRET_RESEND_KEY}`);
      expect(headers['Idempotency-Key']).toBe('outbox-uuid-1234-5678');
      expect(headers['Content-Type']).toBe('application/json');

      const parsedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      expect(parsedBody.to).toEqual([RECIPIENT_EMAIL]);
      expect(parsedBody.reply_to).toBe('customer@example.com');
    });

    it('treats HTTP 429 as retryable and parses both numeric and HTTP-date Retry-After headers', async () => {
      const numericClient = createResendClient({
        apiKey: SECRET_RESEND_KEY,
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response(
              JSON.stringify({
                message: `Rate limit hit for ${SECRET_RESEND_KEY} -> ${RECIPIENT_EMAIL}`,
              }),
              {
                status: 429,
                headers: { 'retry-after': '45' },
              },
            ),
        ),
        now: () => FIXED_NOW,
      });

      const numericRes = await numericClient.sendEmail(sampleEmail);
      expect(numericRes.ok).toBe(false);
      if (!numericRes.ok) {
        expect(numericRes.retryable).toBe(true);
        expect(numericRes.statusCode).toBe(429);
        expect(numericRes.retryAfterMs).toBe(45_000);
        expect(numericRes.error).not.toContain(SECRET_RESEND_KEY);
        expect(numericRes.error).not.toContain(RECIPIENT_EMAIL);
      }

      const futureDate = new Date(FIXED_NOW.getTime() + 120_000).toUTCString();
      const httpDateClient = createResendClient({
        apiKey: SECRET_RESEND_KEY,
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response('too many requests', {
              status: 429,
              headers: { 'retry-after': futureDate },
            }),
        ),
        now: () => FIXED_NOW,
      });

      const dateRes = await httpDateClient.sendEmail(sampleEmail);
      expect(dateRes.ok).toBe(false);
      if (!dateRes.ok) {
        expect(dateRes.retryable).toBe(true);
        expect(dateRes.statusCode).toBe(429);
        expect(dateRes.retryAfterMs).toBe(120_000);
      }
    });

    it('treats HTTP 500/503, network errors, and timeouts as retryable without leaking secrets or recipients', async () => {
      const timeoutErr = new Error(
        `Timeout sending to ${RECIPIENT_EMAIL} with ${SECRET_RESEND_KEY}`,
      );
      timeoutErr.name = 'TimeoutError';
      const networkErr = new TypeError(
        `Connection reset for ${RECIPIENT_EMAIL} using ${SECRET_RESEND_KEY}`,
      );

      const cases: Array<() => Promise<Response>> = [
        async () =>
          new Response(`Server error for ${SECRET_RESEND_KEY} / ${RECIPIENT_EMAIL}`, {
            status: 500,
          }),
        async () =>
          new Response(`Service unavailable for ${SECRET_RESEND_KEY} / ${RECIPIENT_EMAIL}`, {
            status: 503,
          }),
        async () => {
          throw networkErr;
        },
        async () => {
          throw timeoutErr;
        },
      ];

      for (const mockFn of cases) {
        const client = createResendClient({
          apiKey: SECRET_RESEND_KEY,
          fetchImpl: vi.fn<typeof fetch>(mockFn),
          now: () => FIXED_NOW,
        });

        const result = await client.sendEmail(sampleEmail);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.retryable).toBe(true);
          expect(result.error).not.toContain(SECRET_RESEND_KEY);
          expect(result.error).not.toContain(RECIPIENT_EMAIL);
        }
      }
    });

    it('treats HTTP 409 concurrent_idempotent_requests as retryable and other 409 codes as non-retryable', async () => {
      const concurrentClient = createResendClient({
        apiKey: SECRET_RESEND_KEY,
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response(
              JSON.stringify({
                name: 'concurrent_idempotent_requests',
                message: `In-flight request for ${RECIPIENT_EMAIL}`,
              }),
              { status: 409, headers: { 'retry-after': '5' } },
            ),
        ),
        now: () => FIXED_NOW,
      });

      const concurrentRes = await concurrentClient.sendEmail(sampleEmail);
      expect(concurrentRes.ok).toBe(false);
      if (!concurrentRes.ok) {
        expect(concurrentRes.retryable).toBe(true);
        expect(concurrentRes.statusCode).toBe(409);
        expect(concurrentRes.retryAfterMs).toBe(5_000);
        expect(concurrentRes.error).not.toContain(SECRET_RESEND_KEY);
        expect(concurrentRes.error).not.toContain(RECIPIENT_EMAIL);
      }

      const invalidIdempClient = createResendClient({
        apiKey: SECRET_RESEND_KEY,
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response(
              JSON.stringify({
                name: 'invalid_idempotent_request',
                message: 'Payload differs for key',
              }),
              { status: 409 },
            ),
        ),
        now: () => FIXED_NOW,
      });

      const invalidIdempRes = await invalidIdempClient.sendEmail(sampleEmail);
      expect(invalidIdempRes.ok).toBe(false);
      if (!invalidIdempRes.ok) {
        expect(invalidIdempRes.retryable).toBe(false);
        expect(invalidIdempRes.statusCode).toBe(409);
      }
    });

    it('treats HTTP 400/401/403/422 as non-retryable and NEVER leaks apiKey or recipient email', async () => {
      for (const statusCode of [400, 401, 403, 422]) {
        const client = createResendClient({
          apiKey: SECRET_RESEND_KEY,
          fetchImpl: vi.fn<typeof fetch>(
            async () =>
              new Response(
                JSON.stringify({
                  name: 'validation_error',
                  message: `Rejected apiKey=${SECRET_RESEND_KEY} recipient=${RECIPIENT_EMAIL}`,
                }),
                { status: statusCode },
              ),
          ),
          now: () => FIXED_NOW,
        });

        const result = await client.sendEmail(sampleEmail);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.retryable).toBe(false);
          expect(result.statusCode).toBe(statusCode);
          expect(result.error).toContain(`HTTP ${statusCode}`);
          expect(result.error).toContain('validation_error');
          expect(result.error).not.toContain(SECRET_RESEND_KEY);
          expect(result.error).not.toContain(RECIPIENT_EMAIL);
        }
      }
    });
  });

  describe('renderSubmissionEmail', () => {
    const baseRenderParams = {
      fromName: 'Site Notifications',
      fromEmail: 'notifications@mail.example.com',
      deliveryMode: 'demo' as const,
      siteName: 'Apex Ceramic Studio',
      siteSlug: 'apex',
      timezone: 'America/Chicago',
      referenceId: 'APX-2026-4K9M',
      formType: 'contact',
      customerName: 'Jordan Lee',
      customerContact: '+1 (214) 555-0199',
      customerEmail: '  Jordan.Lee@Example.COM  ',
      notes: 'Interested in full PPF + ceramic package.',
      sourceUrl: 'https://demo.v3.cardetailing.hwaqar.me/contact',
      payload: { vehicle: '2024 Porsche 911', package: 'Gold' },
      submittedAt: new Date('2026-01-15T18:30:00.000Z'), // 12:30:00 PM CST in America/Chicago
    };

    it('uses bare referenceId with NO "#" prefix anywhere and adds [DEMO] prefix only in demo mode', () => {
      // Even if a caller passes a leading '#', renderer strips it so referenceId stays bare
      const demoRendered = renderSubmissionEmail({
        ...baseRenderParams,
        deliveryMode: 'demo',
        referenceId: '#APX-2026-4K9M',
      });

      expect(demoRendered.subject.startsWith('[DEMO] ')).toBe(true);
      expect(demoRendered.subject).toContain('APX-2026-4K9M');
      expect(demoRendered.subject).not.toContain('#');
      expect(demoRendered.text).toContain('Reference ID: APX-2026-4K9M');
      expect(demoRendered.text).not.toContain('#APX-2026-4K9M');
      expect(demoRendered.text).toContain('[DEMO MODE]');
      expect(demoRendered.html).toContain('APX-2026-4K9M');
      expect(demoRendered.html).not.toContain('#APX-2026-4K9M');
      expect(demoRendered.html).toContain('DEMO MODE:');

      const liveRendered = renderSubmissionEmail({
        ...baseRenderParams,
        deliveryMode: 'live',
      });

      expect(liveRendered.subject).not.toContain('[DEMO]');
      expect(liveRendered.subject).toContain('APX-2026-4K9M');
      expect(liveRendered.subject).not.toContain('#');
      expect(liveRendered.text).not.toContain('[DEMO MODE]');
      expect(liveRendered.text).not.toContain('#APX-2026-4K9M');
      expect(liveRendered.html).not.toContain('DEMO MODE:');
      expect(liveRendered.html).not.toContain('#APX-2026-4K9M');
    });

    it('escapes HTML tags, quotes, and ampersands across customer fields, notes, and payload', () => {
      const rendered = renderSubmissionEmail({
        ...baseRenderParams,
        siteName: 'Apex & "Sons" <Studio>',
        customerName: `<script>alert("xss")</script> & 'Bob'`,
        customerContact: `<img src=x onerror="evil()"> & 'contact'`,
        notes: `Need <script>steal()</script> for "GT3" & 'RS'`,
        payload: {
          '<key>': `<b>"bold" & 'single'</b>`,
        },
        sourceUrl: 'javascript:alert(1)',
      });

      expect(escapeHtml(`<&>"'`)).toBe('&lt;&amp;&gt;&quot;&#39;');
      expect(rendered.html).not.toContain('<script>');
      expect(rendered.html).not.toContain('<img src=x');
      expect(rendered.html).not.toContain('javascript:alert(1)');
      expect(rendered.html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
      expect(rendered.html).toContain('&amp; &#39;Bob&#39;');
      expect(rendered.html).toContain('&lt;script&gt;steal()&lt;/script&gt;');
      expect(rendered.html).toContain('&lt;key&gt;');
      expect(rendered.html).toContain('&lt;b&gt;&quot;bold&quot; &amp; &#39;single&#39;&lt;/b&gt;');
    });

    it('formats submittedAt in the site IANA timezone', () => {
      const instant = new Date('2026-01-15T18:30:00.000Z');
      const chicago = renderSubmissionEmail({
        ...baseRenderParams,
        timezone: 'America/Chicago',
        submittedAt: instant,
      });
      const tokyo = renderSubmissionEmail({
        ...baseRenderParams,
        timezone: 'Asia/Tokyo',
        submittedAt: instant,
      });

      expect(chicago.text).toContain('(America/Chicago)');
      expect(chicago.text).toContain('12:30:00 PM');
      expect(chicago.html).toContain('(America/Chicago)');

      expect(tokyo.text).toContain('(Asia/Tokyo)');
      expect(tokyo.text).toContain('Jan 16, 2026');
      expect(tokyo.text).toContain('03:30:00 AM');
      expect(tokyo.html).toContain('(Asia/Tokyo)');
    });

    it('strips CRLF and control characters from subject and from headers', () => {
      const rendered = renderSubmissionEmail({
        ...baseRenderParams,
        fromName: 'Site\r\nBcc: evil@example.com',
        siteName: 'Apex\r\nBcc: attacker@example.com',
        formType: 'contact\nX-Injected: 1',
      });

      expect(rendered.subject).not.toMatch(/[\r\n]/);
      expect(rendered.from).not.toMatch(/[\r\n]/);
    });

    it('sets normalized replyTo when customerEmail is valid and omits replyTo when null, invalid, or CRLF-injected', () => {
      const validRendered = renderSubmissionEmail({
        ...baseRenderParams,
        customerEmail: '  Customer.Reply@Example.COM  ',
      });
      expect(validRendered.replyTo).toBe('customer.reply@example.com');

      for (const badEmail of [
        null,
        '',
        '   ',
        'not-an-email',
        'a@example.com, b@example.com',
        'user@example.com\r\nBcc: evil@example.com',
      ]) {
        const rendered = renderSubmissionEmail({
          ...baseRenderParams,
          customerEmail: badEmail,
        });
        expect(rendered.replyTo).toBeUndefined();
        expect('replyTo' in rendered).toBe(false);
      }
    });
  });
});

describe('outbox defaults and multi-hour retry backoff', () => {
  it('keeps worst-case batch Resend timeout strictly under lease duration with headroom and max attempts within DB bounds', () => {
    const worstCaseBatchResendTimeoutMs = DEFAULT_OUTBOX_BATCH_SIZE * 10_000;

    expect(DEFAULT_OUTBOX_BATCH_SIZE).toBe(4);
    expect(DEFAULT_OUTBOX_LEASE_MS).toBe(120_000);
    expect(worstCaseBatchResendTimeoutMs).toBe(40_000);
    expect(worstCaseBatchResendTimeoutMs).toBeLessThan(DEFAULT_OUTBOX_LEASE_MS);

    expect(DEFAULT_OUTBOX_MAX_ATTEMPTS).toBe(10);
    expect(DEFAULT_OUTBOX_MAX_ATTEMPTS).toBeGreaterThanOrEqual(1);
    expect(DEFAULT_OUTBOX_MAX_ATTEMPTS).toBeLessThanOrEqual(20);
  });

  describe('computeOutboxRetryBackoffMs', () => {
    it('honors explicit retryAfterMs without jittering and clamps to [0, maxBackoffMs]', () => {
      expect(
        computeOutboxRetryBackoffMs({
          attempts: 0,
          retryAfterMs: 45_000,
          random: () => 0,
        }),
      ).toBe(45_000);
      expect(
        computeOutboxRetryBackoffMs({
          attempts: 4,
          retryAfterMs: 45_000,
          random: () => 1,
        }),
      ).toBe(45_000);

      expect(
        computeOutboxRetryBackoffMs({
          attempts: 0,
          retryAfterMs: -5_000,
          random: () => 0.5,
        }),
      ).toBe(0);
      expect(
        computeOutboxRetryBackoffMs({
          attempts: 0,
          retryAfterMs: 10_000_000,
          random: () => 0.5,
        }),
      ).toBe(DEFAULT_OUTBOX_MAX_BACKOFF_MS);
      expect(
        computeOutboxRetryBackoffMs({
          attempts: 0,
          maxBackoffMs: 60_000,
          retryAfterMs: 120_000,
          random: () => 0.5,
        }),
      ).toBe(60_000);
    });

    it('returns 0 when baseBackoffMs <= 0', () => {
      expect(
        computeOutboxRetryBackoffMs({
          attempts: 0,
          baseBackoffMs: 0,
          random: () => 0.5,
        }),
      ).toBe(0);
      expect(
        computeOutboxRetryBackoffMs({
          attempts: 3,
          baseBackoffMs: -1_000,
          random: () => 1,
        }),
      ).toBe(0);
    });

    it('matches exact multi-hour retry schedule across attempts 0..8 at midpoint, minimum, and maximum jitter', () => {
      expect(DEFAULT_OUTBOX_BASE_BACKOFF_MS).toBe(30_000);
      expect(DEFAULT_OUTBOX_BACKOFF_MULTIPLIER).toBe(3);
      expect(DEFAULT_OUTBOX_MAX_BACKOFF_MS).toBe(3_600_000);
      expect(DEFAULT_OUTBOX_JITTER_RATIO).toBe(0.15);

      const attemptIndices = Array.from({ length: DEFAULT_OUTBOX_MAX_ATTEMPTS - 1 }, (_, i) => i);

      // Midpoint (random = 0.5): zero jitter offset -> exact deterministic schedule summing to 18,030,000 ms (~5.01h)
      const midpointSchedule = attemptIndices.map((attempts) =>
        computeOutboxRetryBackoffMs({
          attempts,
          random: () => 0.5,
        }),
      );
      expect(midpointSchedule).toEqual([
        30_000, 90_000, 270_000, 810_000, 2_430_000, 3_600_000, 3_600_000, 3_600_000, 3_600_000,
      ]);
      const midpointTotalMs = midpointSchedule.reduce((sum, ms) => sum + ms, 0);
      expect(midpointTotalMs).toBe(18_030_000);
      expect(midpointTotalMs).toBeGreaterThan(4 * 3_600_000);

      // Minimum jitter (random = 0): still spans > 4 hours across 9 retries and never exceeds maxBackoffMs
      const minJitterSchedule = attemptIndices.map((attempts) =>
        computeOutboxRetryBackoffMs({
          attempts,
          random: () => 0,
        }),
      );
      const minJitterTotalMs = minJitterSchedule.reduce((sum, ms) => sum + ms, 0);
      expect(minJitterTotalMs).toBeGreaterThan(4 * 3_600_000);
      for (const delayMs of minJitterSchedule) {
        expect(delayMs).toBeGreaterThan(0);
        expect(delayMs).toBeLessThanOrEqual(DEFAULT_OUTBOX_MAX_BACKOFF_MS);
      }

      // Maximum jitter (random = 1): every retry is capped at maxBackoffMs (3,600,000 ms)
      const maxJitterSchedule = attemptIndices.map((attempts) =>
        computeOutboxRetryBackoffMs({
          attempts,
          random: () => 1,
        }),
      );
      for (const delayMs of maxJitterSchedule) {
        expect(delayMs).toBeGreaterThan(0);
        expect(delayMs).toBeLessThanOrEqual(DEFAULT_OUTBOX_MAX_BACKOFF_MS);
      }
      expect(maxJitterSchedule.slice(5)).toEqual([3_600_000, 3_600_000, 3_600_000, 3_600_000]);
    });
  });
});
