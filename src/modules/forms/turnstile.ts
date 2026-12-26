export const TURNSTILE_SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

const UNAVAILABLE_MESSAGE = 'Verification service temporarily unavailable. Please try again.';
const INVALID_MESSAGE = 'Bot verification failed. Please try again.';
const TURNSTILE_SERVER_ERROR_CODES = new Set([
  'internal-error',
  'invalid-input-secret',
  'missing-input-secret',
  'bad-request',
]);

export interface TurnstileVerifyParams {
  token: string;
  expectedHostname: string;
  expectedAction: string;
  remoteIp?: string | null;
}

export type TurnstileVerifyResult =
  | {
      ok: true;
      hostname: string;
      action: string;
      challengeTs: string;
    }
  | {
      ok: false;
      reason: 'invalid';
      message: string;
      errorCodes: string[];
    }
  | {
      ok: false;
      reason: 'unavailable';
      message: string;
      errorCodes?: string[];
    };

export interface TurnstileVerifier {
  verify(params: TurnstileVerifyParams): Promise<TurnstileVerifyResult>;
}

export interface CreateTurnstileVerifierOptions {
  secretKey: string | null | undefined;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxTokenAgeMs?: number;
  maxFutureSkewMs?: number;
  now?: () => Date;
}

function unavailableResult(errorCodes?: string[]): TurnstileVerifyResult {
  return {
    ok: false,
    reason: 'unavailable',
    message: UNAVAILABLE_MESSAGE,
    ...(errorCodes && errorCodes.length > 0 ? { errorCodes } : {}),
  };
}

function invalidResult(errorCodes: string[]): TurnstileVerifyResult {
  return {
    ok: false,
    reason: 'invalid',
    message: INVALID_MESSAGE,
    errorCodes,
  };
}

function parseErrorCodes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

/**
 * Single-widget Cloudflare Turnstile verifier.
 * Fails closed (`reason: 'unavailable'` -> HTTP 503) when unconfigured, timed out,
 * unreachable, returning non-2xx, returning malformed JSON, or returning Cloudflare
 * server/configuration error codes.
 */
export function createTurnstileVerifier(
  options: CreateTurnstileVerifierOptions,
): TurnstileVerifier {
  const secretKey = options.secretKey?.trim() ?? '';
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const maxTokenAgeMs = options.maxTokenAgeMs ?? 300_000;
  const maxFutureSkewMs = options.maxFutureSkewMs ?? 60_000;
  const now = options.now ?? (() => new Date());

  return {
    async verify(params: TurnstileVerifyParams): Promise<TurnstileVerifyResult> {
      if (secretKey.length === 0) {
        return unavailableResult();
      }

      const token = params.token.trim();
      if (token.length === 0) {
        return invalidResult(['missing-input-response']);
      }

      const expectedHostname = params.expectedHostname.trim().toLowerCase();
      const expectedAction = params.expectedAction.trim();

      const formBody = new URLSearchParams();
      formBody.set('secret', secretKey);
      formBody.set('response', token);
      if (params.remoteIp && params.remoteIp.trim().length > 0) {
        formBody.set('remoteip', params.remoteIp.trim());
      }

      let response: Response;
      try {
        response = await fetchImpl(TURNSTILE_SITEVERIFY_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: formBody.toString(),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        return unavailableResult();
      }

      if (!response.ok) {
        return unavailableResult();
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch {
        return unavailableResult();
      }

      if (rawJson === null || typeof rawJson !== 'object' || Array.isArray(rawJson)) {
        return unavailableResult();
      }

      const data = rawJson as Record<string, unknown>;
      if (typeof data.success !== 'boolean') {
        return unavailableResult();
      }

      const errorCodes = parseErrorCodes(data['error-codes']);
      if (data.success !== true) {
        const serverErrorCodes = errorCodes.filter((code) =>
          TURNSTILE_SERVER_ERROR_CODES.has(code),
        );
        if (serverErrorCodes.length > 0) {
          return unavailableResult(serverErrorCodes);
        }
        return invalidResult(errorCodes);
      }

      const actualHostname =
        typeof data.hostname === 'string' ? data.hostname.trim().toLowerCase() : '';
      if (
        expectedHostname.length === 0 ||
        actualHostname.length === 0 ||
        actualHostname !== expectedHostname
      ) {
        return invalidResult([...errorCodes, 'hostname-mismatch']);
      }

      const actualAction = typeof data.action === 'string' ? data.action.trim() : '';
      if (
        expectedAction.length === 0 ||
        actualAction.length === 0 ||
        actualAction !== expectedAction
      ) {
        return invalidResult([...errorCodes, 'action-mismatch']);
      }

      const challengeTs = typeof data.challenge_ts === 'string' ? data.challenge_ts.trim() : '';
      if (!ISO_TIMESTAMP_PATTERN.test(challengeTs)) {
        return invalidResult([...errorCodes, 'challenge-ts-invalid']);
      }

      const challengeMs = Date.parse(challengeTs);
      if (!Number.isFinite(challengeMs)) {
        return invalidResult([...errorCodes, 'challenge-ts-invalid']);
      }

      const ageMs = now().getTime() - challengeMs;
      if (ageMs > maxTokenAgeMs || ageMs < -maxFutureSkewMs) {
        return invalidResult([...errorCodes, 'challenge-ts-expired']);
      }

      return {
        ok: true,
        hostname: actualHostname,
        action: actualAction,
        challengeTs,
      };
    },
  };
}
