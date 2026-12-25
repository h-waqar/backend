import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import { DrizzleQueryError, eq } from 'drizzle-orm';
import { isValidIanaTimeZone, normalizeSingleEmail, normalizeSiteOrigin } from '../lib/env.js';
import {
  createDatabase,
  isLocalConnectionString,
  parseDatabaseSslMode,
  resolvePgSsl,
  type AppDatabase,
  type DatabaseSslMode,
} from './client.js';
import { siteOrigins, sites, testRecipients } from './schema.js';

const __filename = fileURLToPath(import.meta.url);

export interface DemoSeedSiteFixture {
  readonly slug: string;
  readonly name: string;
  readonly referencePrefix: string;
  readonly timezone: string;
  readonly origin: string;
}

// Explicit canonical IANA timezone per demo fixture (all 4 v3 demos are DFW, Texas) — never a schema/code default.
export const DEMO_SEED_SITES: readonly DemoSeedSiteFixture[] = [
  {
    slug: 'apex',
    name: 'Apex Ceramic Studio',
    referencePrefix: 'APX',
    timezone: 'America/Chicago',
    origin: 'https://demo.v3.cardetailing.hwaqar.me',
  },
  {
    slug: 'detail-doctor',
    name: 'Detail Doctor',
    referencePrefix: 'DD',
    timezone: 'America/Chicago',
    origin: 'https://detail-doctor.v3.cardetailing.hwaqar.me',
  },
  {
    slug: 'dgn',
    name: 'DGN Garage',
    referencePrefix: 'DGN',
    timezone: 'America/Chicago',
    origin: 'https://dgn-garage.v3.cardetailing.hwaqar.me',
  },
  {
    slug: 'gwerkz',
    name: 'G-WERKZ DETAIL',
    referencePrefix: 'GW',
    timezone: 'America/Chicago',
    origin: 'https://g-werkz.v3.cardetailing.hwaqar.me',
  },
] as const;

export interface SeedTarget {
  connectionString: string;
  sslMode: DatabaseSslMode;
}

export interface SeedConfig extends SeedTarget {
  demoRecipientEmail: string;
}

export interface SeedDemoCatalogResult {
  sitesInserted: number;
  sitesExisting: number;
  originsInserted: number;
  recipientsInserted: number;
  recipientsExisting: number;
}

export function resolveSeedTarget(source: NodeJS.ProcessEnv): SeedTarget {
  const connectionString =
    source.DATABASE_URL_UNPOOLED?.trim() || source.DATABASE_URL?.trim() || '';
  if (!connectionString) {
    throw new Error('DATABASE_URL_UNPOOLED or DATABASE_URL must be set to run seed.');
  }

  const sslMode = parseDatabaseSslMode(source.DATABASE_SSL);
  // Fail fast on malformed URLs, host overrides, or insecure remote TLS modes
  resolvePgSsl(connectionString, sslMode);

  if (!isLocalConnectionString(connectionString)) {
    const isAllowedRemote =
      Boolean(source.DYNO?.trim()) ||
      source.CI?.trim().toLowerCase() === 'true' ||
      source.ALLOW_REMOTE_SEED?.trim().toLowerCase() === 'true';

    if (!isAllowedRemote) {
      throw new Error(
        'Refusing to run seed against a non-local database outside Heroku/CI. Use local Docker Postgres 18 or set ALLOW_REMOTE_SEED=true explicitly.',
      );
    }
  }

  return { connectionString, sslMode };
}

export function resolveSeedConfig(source: NodeJS.ProcessEnv): SeedConfig {
  const rawEmail = source.DEMO_RECIPIENT_EMAIL;
  if (typeof rawEmail !== 'string' || rawEmail.trim().length === 0) {
    throw new Error('DEMO_RECIPIENT_EMAIL must be set to a valid email address to run seed.');
  }

  const demoRecipientEmail = normalizeSingleEmail(rawEmail);
  if (demoRecipientEmail === null) {
    throw new Error('DEMO_RECIPIENT_EMAIL must be a valid single email address.');
  }

  const target = resolveSeedTarget(source);

  return {
    ...target,
    demoRecipientEmail,
  };
}

export async function seedDemoCatalog(
  db: AppDatabase,
  options: { demoRecipientEmail: string },
): Promise<SeedDemoCatalogResult> {
  const normalizedEmail = normalizeSingleEmail(options.demoRecipientEmail);
  if (normalizedEmail === null) {
    throw new Error('DEMO_RECIPIENT_EMAIL must be a valid single email address.');
  }

  const validatedFixtures = DEMO_SEED_SITES.map((fixture) => {
    if (!isValidIanaTimeZone(fixture.timezone)) {
      throw new Error(`Invalid IANA timezone on seed fixture "${fixture.slug}".`);
    }
    const normalizedOrigin = normalizeSiteOrigin(fixture.origin);
    if (normalizedOrigin === null) {
      throw new Error(`Invalid HTTPS origin on seed fixture "${fixture.slug}".`);
    }
    return {
      ...fixture,
      origin: normalizedOrigin,
    };
  });

  return db.transaction(async (tx) => {
    let sitesInserted = 0;
    let sitesExisting = 0;
    let originsInserted = 0;
    let recipientsInserted = 0;
    let recipientsExisting = 0;

    for (const fixture of validatedFixtures) {
      const insertedSites = await tx
        .insert(sites)
        .values({
          slug: fixture.slug,
          name: fixture.name,
          mode: 'demo',
          timezone: fixture.timezone,
          referencePrefix: fixture.referencePrefix,
          enabledModules: ['forms'],
        })
        .onConflictDoNothing({ target: sites.slug })
        .returning({ id: sites.id, mode: sites.mode });

      let siteRecord = insertedSites[0];

      if (siteRecord) {
        sitesInserted += 1;
        const insertedOrigins = await tx
          .insert(siteOrigins)
          .values({
            siteId: siteRecord.id,
            origin: fixture.origin,
          })
          .onConflictDoNothing({ target: siteOrigins.origin })
          .returning({ id: siteOrigins.id });

        if (insertedOrigins.length > 0) {
          originsInserted += 1;
        }
      } else {
        sitesExisting += 1;
        const [existingSite] = await tx
          .select({ id: sites.id, mode: sites.mode })
          .from(sites)
          .where(eq(sites.slug, fixture.slug));
        siteRecord = existingSite;
      }

      if (siteRecord && siteRecord.mode === 'demo') {
        const insertedRecipients = await tx
          .insert(testRecipients)
          .values({
            siteId: siteRecord.id,
            email: normalizedEmail,
            label: 'Internal demo recipient',
          })
          .onConflictDoNothing({ target: [testRecipients.siteId, testRecipients.email] })
          .returning({ id: testRecipients.id });

        if (insertedRecipients.length > 0) {
          recipientsInserted += 1;
        } else {
          recipientsExisting += 1;
        }
      }
    }

    return {
      sitesInserted,
      sitesExisting,
      originsInserted,
      recipientsInserted,
      recipientsExisting,
    };
  });
}

function formatSafeSeedError(err: unknown): string {
  if (err instanceof DrizzleQueryError) {
    const cause = err.cause as { code?: unknown; constraint?: unknown } | undefined;
    const code = typeof cause?.code === 'string' ? cause.code : 'unknown';
    const constraint = typeof cause?.constraint === 'string' ? ` (${cause.constraint})` : '';
    return `Database error ${code}${constraint}.`;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return 'Unknown seed error.';
}

async function main(): Promise<void> {
  loadDotenv({ path: '.env.local' });
  loadDotenv({ path: '.env' });

  const { connectionString, sslMode, demoRecipientEmail } = resolveSeedConfig(process.env);
  const handle = createDatabase({
    connectionString,
    sslMode,
    max: 1,
  });

  try {
    const result = await seedDemoCatalog(handle.db, { demoRecipientEmail });
    console.log(
      `[db:seed] Demo catalog synced (sitesInserted=${result.sitesInserted}, sitesExisting=${result.sitesExisting}, originsInserted=${result.originsInserted}, recipientsInserted=${result.recipientsInserted}, recipientsExisting=${result.recipientsExisting})`,
    );
  } finally {
    await handle.close();
  }
}

const isDirectEntry = process.argv[1] !== undefined && path.resolve(process.argv[1]) === __filename;

if (isDirectEntry) {
  main().catch((err) => {
    console.error(`[db:seed] Failed: ${formatSafeSeedError(err)}`);
    process.exit(1);
  });
}
