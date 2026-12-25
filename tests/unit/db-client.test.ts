import { describe, expect, it } from 'vitest';
import {
  DATABASE_SSL_MODES,
  isLocalConnectionString,
  isLocalDbHost,
  normalizeConnectionString,
  parseDatabaseSslMode,
  resolvePgSsl,
} from '../../src/db/client.js';

const LOCAL_URL = 'postgresql://postgres:postgres@localhost:5433/backend_dev';
const LOCAL_IPV6_URL = 'postgresql://postgres:postgres@[::1]:5433/backend_dev';
const NEON_URL_NO_SSLMODE =
  'postgresql://neondb_owner:secret@ep-cool-rain-12345-pooler.us-east-1.aws.neon.tech/neondb';
const NEON_URL_REQUIRE = `${NEON_URL_NO_SSLMODE}?sslmode=require`;

describe('db/client helpers', () => {
  it('recognizes local DB hosts including IPv6 loopback [::1]', () => {
    expect(isLocalDbHost('localhost')).toBe(true);
    expect(isLocalDbHost('LOCALHOST')).toBe(true);
    expect(isLocalDbHost(' 127.0.0.1 ')).toBe(true);
    expect(isLocalDbHost('::1')).toBe(true);
    expect(isLocalDbHost('[::1]')).toBe(true);

    expect(isLocalDbHost('ep-cool-rain-12345-pooler.us-east-1.aws.neon.tech')).toBe(false);
    expect(isLocalDbHost('db.internal.example.com')).toBe(false);
    expect(isLocalDbHost('10.0.0.5')).toBe(false);
    expect(isLocalDbHost('')).toBe(false);
  });

  it('detects local vs remote connection strings cleanly', () => {
    expect(isLocalConnectionString(LOCAL_URL)).toBe(true);
    expect(isLocalConnectionString(LOCAL_IPV6_URL)).toBe(true);
    expect(isLocalConnectionString(NEON_URL_REQUIRE)).toBe(false);
    expect(isLocalConnectionString('not-a-url')).toBe(false);
  });

  it('parses DATABASE_SSL values strictly', () => {
    expect(DATABASE_SSL_MODES).toEqual(['auto', 'require', 'no-verify', 'disable']);
    expect(parseDatabaseSslMode(undefined)).toBe('auto');
    expect(parseDatabaseSslMode('')).toBe('auto');
    expect(parseDatabaseSslMode('  REQUIRE ')).toBe('require');
    expect(parseDatabaseSslMode('no-verify')).toBe('no-verify');
    expect(parseDatabaseSslMode('disable')).toBe('disable');
    expect(() => parseDatabaseSslMode('allow')).toThrow(/Invalid DATABASE_SSL/);
  });

  describe('resolvePgSsl', () => {
    it('enforces verified TLS on remote hosts and rejects insecure DATABASE_SSL modes', () => {
      expect(resolvePgSsl(NEON_URL_NO_SSLMODE, 'auto')).toEqual({ rejectUnauthorized: true });
      expect(resolvePgSsl(NEON_URL_REQUIRE, 'auto')).toEqual({ rejectUnauthorized: true });
      expect(resolvePgSsl(NEON_URL_REQUIRE, 'require')).toEqual({ rejectUnauthorized: true });

      expect(() => resolvePgSsl(NEON_URL_REQUIRE, 'disable')).toThrow(
        /Insecure DATABASE_SSL="disable"/,
      );
      expect(() => resolvePgSsl(NEON_URL_REQUIRE, 'no-verify')).toThrow(
        /Insecure DATABASE_SSL="no-verify"/,
      );
    });

    it('rejects insecure URL sslmode query parameters on remote hosts', () => {
      for (const insecureMode of ['disable', 'allow', 'no-verify']) {
        expect(() =>
          resolvePgSsl(`${NEON_URL_NO_SSLMODE}?sslmode=${insecureMode}`, 'auto'),
        ).toThrow(new RegExp(`sslmode="${insecureMode}"`));
      }
    });

    it('handles local host SSL modes flexibly', () => {
      expect(resolvePgSsl(LOCAL_URL, 'auto')).toBe(false);
      expect(resolvePgSsl(LOCAL_IPV6_URL, 'auto')).toBe(false);
      expect(resolvePgSsl(LOCAL_URL, 'disable')).toBe(false);
      expect(resolvePgSsl(LOCAL_URL, 'no-verify')).toEqual({ rejectUnauthorized: false });
      expect(resolvePgSsl(LOCAL_URL, 'require')).toEqual({ rejectUnauthorized: true });
      expect(resolvePgSsl(`${LOCAL_URL}?sslmode=require`, 'auto')).toEqual({
        rejectUnauthorized: true,
      });
    });
  });

  describe('normalizeConnectionString', () => {
    it('upgrades Neon URLs to sslmode=verify-full', () => {
      for (const url of [
        NEON_URL_NO_SSLMODE,
        `${NEON_URL_NO_SSLMODE}?sslmode=require`,
        `${NEON_URL_NO_SSLMODE}?sslmode=prefer`,
        `${NEON_URL_NO_SSLMODE}?sslmode=verify-ca`,
      ]) {
        const normalized = new URL(normalizeConnectionString(url, 'auto'));
        expect(normalized.searchParams.get('sslmode')).toBe('verify-full');
      }

      const alreadyFull = `${NEON_URL_NO_SSLMODE}?sslmode=verify-full`;
      expect(normalizeConnectionString(alreadyFull, 'auto')).toBe(alreadyFull);
    });

    it('leaves local URLs untouched', () => {
      expect(normalizeConnectionString(LOCAL_URL, 'auto')).toBe(LOCAL_URL);
      expect(normalizeConnectionString(LOCAL_IPV6_URL, 'auto')).toBe(LOCAL_IPV6_URL);
    });
  });
});
