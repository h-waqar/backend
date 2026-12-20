import crypto from 'node:crypto';

// Excludes visually ambiguous characters (0, O, 1, I, L)
const REF_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/**
 * Generates a bare reference ID (NO leading `#`), e.g. `GW-2026-7K4M`.
 * Frontend clients (`apex`, `gwerkz`, `dgn`) prepend `#` on render while
 * `detail-doctor` prints verbatim.
 */
export function generateReferenceId(prefix: string, now: Date = new Date()): string {
  const cleanPrefix = prefix.trim().toUpperCase();
  const year = now.getUTCFullYear();
  let suffix = '';
  for (let i = 0; i < 4; i += 1) {
    suffix += REF_ALPHABET[crypto.randomInt(0, REF_ALPHABET.length)];
  }
  return `${cleanPrefix}-${year}-${suffix}`;
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    const sorted: Record<string, unknown> = {};
    for (const [key, nested] of entries) {
      if (nested !== undefined) {
        sorted[key] = canonicalizeValue(nested);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Computes a deterministic deduplication key bucketed into 5-minute windows
 * so double-clicks or network retries return the original referenceId without
 * duplicating DB rows or spamming Discord.
 */
export function computeIdempotencyKey(input: {
  siteSlug: string;
  customerName: string;
  customerContact: string;
  details: Record<string, unknown>;
  now?: Date;
  bucketMinutes?: number;
}): string {
  const now = input.now ?? new Date();
  const bucketMs = (input.bucketMinutes ?? 5) * 60_000;
  const bucket = Math.floor(now.getTime() / bucketMs);

  const canonical = JSON.stringify({
    b: bucket,
    s: input.siteSlug.trim().toLowerCase(),
    n: input.customerName.trim().toLowerCase(),
    c: input.customerContact.trim().toLowerCase(),
    d: canonicalizeValue(input.details),
  });

  return crypto.createHash('sha256').update(canonical).digest('hex');
}

export function hashClientIp(ip: string | undefined, salt: string): string | null {
  if (!ip || ip.trim().length === 0) return null;
  return crypto.createHmac('sha256', salt).update(ip.trim()).digest('hex');
}
