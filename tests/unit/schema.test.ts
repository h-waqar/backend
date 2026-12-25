import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { REQUIRED_TABLES } from '../../src/db/schema.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DRIZZLE_DIR = path.resolve(__dirname, '../../drizzle');

function readInitialMigrationSql(): string {
  const files = fs
    .readdirSync(DRIZZLE_DIR)
    .filter((entry) => /^0000_.*\.sql$/.test(entry))
    .sort();
  expect(files).toHaveLength(1);
  const firstFile = files[0]!;
  return fs.readFileSync(path.join(DRIZZLE_DIR, firstFile), 'utf8');
}

describe('initial Drizzle SQL migration invariants', () => {
  const migrationSql = readInitialMigrationSql();

  it('uses zero CREATE TYPE ... AS ENUM statements (text + CHECK only)', () => {
    expect(migrationSql).not.toMatch(/CREATE\s+TYPE\b[\s\S]*?\bAS\s+ENUM\b/i);
  });

  it('creates all 5 required tables', () => {
    expect(REQUIRED_TABLES).toHaveLength(5);
    for (const table of REQUIRED_TABLES) {
      expect(migrationSql).toContain(`CREATE TABLE "${table}" (`);
    }
  });

  it('defines sites.timezone as NOT NULL with NO DEFAULT', () => {
    const sitesBlockMatch = migrationSql.match(/CREATE TABLE "sites" \(([\s\S]*?)\);/);
    expect(sitesBlockMatch).not.toBeNull();
    const sitesBody = sitesBlockMatch![1]!;
    const timezoneLine = sitesBody
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.startsWith('"timezone"'));

    expect(timezoneLine).toBeDefined();
    expect(timezoneLine).toMatch(/^"timezone"\s+text\s+NOT NULL,?$/);
    expect(timezoneLine).not.toMatch(/\bDEFAULT\b/i);
  });

  it('enforces both 3-column composite demo-containment foreign keys with RESTRICT on delete & update', () => {
    expect(migrationSql).toContain(
      'ALTER TABLE "notification_outbox" ADD CONSTRAINT "notification_outbox_site_submission_mode_fk" FOREIGN KEY ("site_id","submission_id","delivery_mode") REFERENCES "public"."submissions"("site_id","id","mode_at_capture") ON DELETE restrict ON UPDATE restrict;',
    );

    expect(migrationSql).toContain(
      'ALTER TABLE "notification_outbox" ADD CONSTRAINT "notification_outbox_site_test_recipient_fk" FOREIGN KEY ("site_id","test_recipient_id","recipient_email") REFERENCES "public"."test_recipients"("site_id","id","email") ON DELETE restrict ON UPDATE restrict;',
    );
  });

  it('enforces global 1:1 uniqueness on site_origins.origin and rejects IPv4 literals', () => {
    expect(migrationSql).toContain(
      'CREATE UNIQUE INDEX "site_origins_origin_uidx" ON "site_origins" USING btree ("origin");',
    );
    expect(migrationSql).toContain(String.raw`!~ '^https://[0-9]+(\.[0-9]+){3}$'`);
  });

  it('enforces single-address customer_email shape (no whitespace/commas/CRLF)', () => {
    expect(migrationSql).toContain(
      String.raw`CONSTRAINT "submissions_customer_email_chk" CHECK ("submissions"."customer_email" IS NULL OR ("submissions"."customer_email" = btrim("submissions"."customer_email") AND char_length("submissions"."customer_email") <= 254 AND "submissions"."customer_email" !~ '\.\.' AND "submissions"."customer_email" ~ '^[^[:space:]@,]+@[^[:space:]@,]+\.[^[:space:]@,]+$'))`,
    );
  });
});
