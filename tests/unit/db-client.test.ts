import { describe, expect, it } from 'vitest';
import {
  DATABASE_SSL_MODES,
  isLocalConnectionString,
  isLocalDbHost,
  normalizeConnectionString,
  parseDatabaseSslMode,
  resolvePgSsl,
} from '../../src/db/client.js';
import { resolveMigrationTarget } from '../../src/db/migrate.js';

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

    it('rejects pg-connection-string query parameter TLS/host bypasses', () => {
      // Duplicate sslmode (case-insensitive)
      expect(() =>
        resolvePgSsl(`${NEON_URL_NO_SSLMODE}?sslmode=verify-full&sslmode=disable`, 'auto'),
      ).toThrow(/duplicate "sslmode"/i);
      expect(() =>
        resolvePgSsl(`${NEON_URL_NO_SSLMODE}?SSLMODE=verify-full&sslmode=no-verify`, 'auto'),
      ).toThrow(/duplicate "sslmode"/i);

      // Duplicate ssl flag and insecure ssl flag values on remote hosts
      expect(() => resolvePgSsl(`${NEON_URL_NO_SSLMODE}?ssl=1&ssl=0`, 'auto')).toThrow(
        /duplicate "ssl"/i,
      );
      for (const badSsl of ['0', 'false', 'no', 'off', 'no-verify', 'disable']) {
        expect(() => resolvePgSsl(`${NEON_URL_NO_SSLMODE}?ssl=${badSsl}`, 'auto')).toThrow(
          new RegExp(`ssl="${badSsl}"`),
        );
      }

      // ?host= override sneaking a remote host into a localhost URL
      expect(() =>
        resolvePgSsl(`${LOCAL_URL}?host=ep-cool-rain-12345.us-east-1.aws.neon.tech`, 'auto'),
      ).toThrow(/"host" query override/);
      expect(
        isLocalConnectionString(`${LOCAL_URL}?host=ep-cool-rain-12345.us-east-1.aws.neon.tech`),
      ).toBe(false);

      // ?uselibpqcompat= downgrade
      expect(() => resolvePgSsl(`${NEON_URL_REQUIRE}&uselibpqcompat=true`, 'auto')).toThrow(
        /uselibpqcompat/,
      );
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

    it('normalizes local URLs with explicit sslmode matching resolvedSsl and strips ssl params', () => {
      expect(
        new URL(normalizeConnectionString(LOCAL_URL, 'auto')).searchParams.get('sslmode'),
      ).toBe('disable');
      expect(
        new URL(normalizeConnectionString(LOCAL_IPV6_URL, 'auto')).searchParams.get('sslmode'),
      ).toBe('disable');

      const upgraded = new URL(
        normalizeConnectionString(`${LOCAL_URL}?sslmode=disable&ssl=0`, 'require'),
      );
      expect(upgraded.searchParams.get('sslmode')).toBe('verify-full');
      expect(upgraded.searchParams.get('ssl')).toBeNull();

      const disabled = new URL(
        normalizeConnectionString(`${LOCAL_URL}?sslmode=require`, 'disable'),
      );
      expect(disabled.searchParams.get('sslmode')).toBe('disable');

      const noVerify = new URL(normalizeConnectionString(LOCAL_URL, 'no-verify'));
      expect(noVerify.searchParams.get('sslmode')).toBe('no-verify');
    });
  });

  describe('resolveMigrationTarget safety rails', () => {
    const NEON_DIRECT_URL =
      'postgresql://neondb_owner:secret@ep-cool-rain-12345.us-east-1.aws.neon.tech/neondb?sslmode=require';

    it('allows local Postgres migrations without special flags', () => {
      const target = resolveMigrationTarget({
        DATABASE_URL: LOCAL_URL,
        DATABASE_SSL: 'disable',
      });
      expect(target).toEqual({ connectionString: LOCAL_URL, sslMode: 'disable' });
    });

    it('refuses remote migrations locally unless DYNO, CI=true, or ALLOW_REMOTE_MIGRATIONS=true is set', () => {
      expect(() =>
        resolveMigrationTarget({
          DATABASE_URL_UNPOOLED: NEON_DIRECT_URL,
          DATABASE_URL: NEON_URL_REQUIRE,
        }),
      ).toThrow(/Refusing to run migrations against a non-local database/);

      expect(
        resolveMigrationTarget({
          DATABASE_URL_UNPOOLED: NEON_DIRECT_URL,
          DATABASE_URL: NEON_URL_REQUIRE,
          DYNO: 'release.1234',
        }),
      ).toEqual({ connectionString: NEON_DIRECT_URL, sslMode: 'auto' });

      expect(
        resolveMigrationTarget({
          DATABASE_URL_UNPOOLED: NEON_DIRECT_URL,
          ALLOW_REMOTE_MIGRATIONS: 'true',
        }),
      ).toEqual({ connectionString: NEON_DIRECT_URL, sslMode: 'auto' });
    });

    it('refuses DDL migrations over pooled Neon hostnames (-pooler)', () => {
      expect(() =>
        resolveMigrationTarget({
          DATABASE_URL: NEON_URL_REQUIRE,
          DYNO: 'release.1234',
        }),
      ).toThrow(/pooled Neon hostname/i);
    });
  });
});
