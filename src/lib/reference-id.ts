import crypto from 'node:crypto';

// Excludes visually ambiguous characters (0, O, 1, I, L)
const REF_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const REF_PREFIX_PATTERN = /^[A-Z0-9]{2,6}$/;

/**
 * Generates a bare reference ID (NO leading `#`), e.g. `GW-2026-7K4M`.
 */
export function generateReferenceId(prefix: string, now: Date = new Date()): string {
  const cleanPrefix = prefix.trim().toUpperCase();
  if (!REF_PREFIX_PATTERN.test(cleanPrefix)) {
    throw new Error('Reference prefix must be 2-6 uppercase ASCII letters or digits.');
  }
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    throw new Error('Reference ID timestamp must be a valid Date.');
  }

  const year = now.getUTCFullYear();
  let suffix = '';
  for (let i = 0; i < 4; i += 1) {
    suffix += REF_ALPHABET[crypto.randomInt(0, REF_ALPHABET.length)];
  }
  return `${cleanPrefix}-${year}-${suffix}`;
}

function canonicalizeValue(value: unknown, depth: number, maxDepth: number): unknown {
  if (depth > maxDepth) {
    throw new Error(`Request payload exceeds maximum nesting depth of ${maxDepth}.`);
  }

  if (typeof value === 'bigint') {
    throw new Error('Request payload cannot contain BigInt values.');
  }

  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item, depth + 1, maxDepth));
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }

  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    // Null-prototype prevents `__proto__` keys from triggering prototype setters
    const sorted = Object.create(null) as Record<string, unknown>;
    for (const [key, nested] of entries) {
      if (nested !== undefined) {
        sorted[key] = canonicalizeValue(nested, depth + 1, maxDepth);
      }
    }
    return sorted;
  }

  return value;
}

/**
 * Computes a deterministic SHA-256 hex digest over canonical sorted-key JSON.
 * Guards against deeply nested or circular payloads by enforcing `maxDepth`.
 */
export function hashRequestPayload(value: unknown, maxDepth = 16): string {
  if (!Number.isInteger(maxDepth) || maxDepth < 0) {
    throw new Error('maxDepth must be a non-negative integer.');
  }

  const canonicalized = canonicalizeValue(value, 0, maxDepth);
  const serialized = JSON.stringify(canonicalized) ?? 'undefined';
  return crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
}

export function hashClientIp(ip: string | undefined, salt: string): string | null {
  if (!ip || ip.trim().length === 0) return null;
  return crypto.createHmac('sha256', salt).update(ip.trim().toLowerCase()).digest('hex');
}
