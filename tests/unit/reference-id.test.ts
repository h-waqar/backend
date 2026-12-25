import { describe, expect, it } from 'vitest';
import {
  generateReferenceId,
  hashClientIp,
  hashRequestPayload,
} from '../../src/lib/reference-id.js';

describe('reference-id & hashing utilities', () => {
  describe('generateReferenceId', () => {
    it('generates bare uppercase reference IDs without leading # and without ambiguous chars', () => {
      const fixedDate = new Date('2026-08-15T12:00:00.000Z');
      const barePattern = /^GW-2026-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/;

      for (let i = 0; i < 200; i += 1) {
        const id = generateReferenceId(' gw ', fixedDate);
        expect(id.startsWith('#')).toBe(false);
        expect(id).toMatch(barePattern);
        const suffix = id.split('-')[2] ?? '';
        expect(suffix).not.toMatch(/[0O1IL]/);
      }
    });
  });

  describe('hashRequestPayload', () => {
    it('produces identical SHA-256 hex digests regardless of object key order', () => {
      const a = {
        zebra: 1,
        alpha: {
          second: 'two',
          first: 'one',
          skipped: undefined,
        },
        list: [{ y: 2, x: 1 }, 'raw'],
      };
      const b = {
        list: [{ x: 1, y: 2 }, 'raw'],
        alpha: {
          first: 'one',
          second: 'two',
        },
        zebra: 1,
      };

      const hashA = hashRequestPayload(a);
      const hashB = hashRequestPayload(b);

      expect(hashA).toMatch(/^[0-9a-f]{64}$/);
      expect(hashA).toBe(hashB);
    });

    it('preserves array order sensitivity and detects payload differences', () => {
      const first = hashRequestPayload({ items: ['a', 'b'] });
      const second = hashRequestPayload({ items: ['b', 'a'] });
      expect(first).not.toBe(second);
    });

    it('enforces maxDepth guard against deeply nested and circular payloads', () => {
      const buildNested = (levels: number): Record<string, unknown> => {
        let current: Record<string, unknown> = { leaf: 'ok' };
        for (let i = 0; i < levels; i += 1) {
          current = { child: current };
        }
        return current;
      };

      // Within default maxDepth=16 (root at 0, 14 wrappers, leaf value at depth 15)
      expect(hashRequestPayload(buildNested(14))).toMatch(/^[0-9a-f]{64}$/);

      // Exceeding default maxDepth=16 throws clearly
      expect(() => hashRequestPayload(buildNested(17))).toThrow(/maximum nesting depth/i);

      // Custom maxDepth
      expect(() => hashRequestPayload({ a: { b: { c: 1 } } }, 2)).toThrow(/maximum nesting depth/i);

      // Circular reference is caught cleanly by the depth guard instead of overflowing stack
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      expect(() => hashRequestPayload(circular)).toThrow(/maximum nesting depth/i);
    });
  });

  describe('hashClientIp', () => {
    it('returns deterministic HMAC-SHA256 hex digests and null on empty input', () => {
      const h1 = hashClientIp(' 203.0.113.42 ', 'salt-one');
      const h2 = hashClientIp('203.0.113.42', 'salt-one');
      const h3 = hashClientIp('203.0.113.42', 'salt-two');

      expect(h1).toMatch(/^[0-9a-f]{64}$/);
      expect(h1).toBe(h2);
      expect(h1).not.toBe(h3);

      expect(hashClientIp(undefined, 'salt-one')).toBeNull();
      expect(hashClientIp('   ', 'salt-one')).toBeNull();
    });
  });
});
