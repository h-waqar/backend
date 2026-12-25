import { config as loadDotenv } from 'dotenv';
import { defineConfig } from 'drizzle-kit';

// Load local env files if present (without overriding existing process.env)
loadDotenv({ path: '.env.local' });
loadDotenv({ path: '.env' });

const connectionUrl =
  process.env.DATABASE_URL_UNPOOLED ??
  process.env.DATABASE_URL ??
  'postgresql://postgres:postgres@localhost:5433/backend_dev';

export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    url: connectionUrl,
  },
  verbose: true,
  strict: true,
});
