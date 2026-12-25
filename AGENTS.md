# Repository Guidelines (`h-waqar/backend`)

## Architecture & Directory Layout
Small multi-site backend (**Fastify v5**, **TypeScript ESM** on **Node 24**, **Drizzle ORM**, **Neon Postgres 18**, **Heroku**) serving client and demo websites: **forms** in Step 2, with **calculators** and **bookings** added later only when client demand requires backend state. **Agency cold-outreach and sales-lead CRM are explicitly out of scope.** (The legacy Lead Capture API is archived at tag `archive/lead-capture-v1`.)

- `src/modules/<name>/` — vertical feature modules (`forms` in Step 2; `calculators` and `bookings` later as needed).
- `src/db/` — Drizzle schema (`schema.ts`), TLS-hardened Neon/PG pool client (`client.ts`), and migration runner (`migrate.ts`).
- `src/lib/` — env parsing & secret hygiene (`env.ts`), timing-safe Bearer auth (`admin-auth.ts`), structured Pino logger (`logger.ts`), and bare reference IDs (`reference-id.ts`).
- `src/routes/` — core HTTP routes (`health.ts` in Step 1).
- `drizzle/` — generated SQL migrations applied via `drizzle-orm` migrator.

## Non-Negotiable Core Invariants
1. **5-Table `text` + `CHECK` Schema (Zero Postgres Enums):** The core schema consists exclusively of `sites`, `site_origins`, `test_recipients`, `submissions`, and `notification_outbox` (`REQUIRED_TABLES` in `src/db/schema.ts`). Use `text` columns with explicit `CHECK` constraints—never `pgEnum`.
2. **Site Modes & DB-Enforced Demo Containment (`demo | live | disabled`):**
   - `sites.mode` defaults to `'demo'`. Promoting to `'live'` requires both `notification_email IS NOT NULL` and `live_enabled_at IS NOT NULL` (DB `CHECK`).
   - `demo` behaves like `live` end-to-end **except** emails may ONLY be delivered to approved, non-revoked, non-expired `test_recipients` belonging to that exact site.
   - Tenant, mode, and recipient-identity binding are enforced at the database engine level by two 3-column composite foreign keys on `notification_outbox` (`(site_id, submission_id, delivery_mode) -> submissions(site_id, id, mode_at_capture)` and `(site_id, test_recipient_id, recipient_email) -> test_recipients(site_id, id, email)`, both `ON DELETE RESTRICT ON UPDATE RESTRICT`) plus `notification_outbox_demo_recipient_chk`. Non-revoked and non-expired recipient checks, per-site/global daily demo caps (`sites.demo_email_daily_limit`), and the `ALLOW_LIVE_DELIVERY` kill-switch (`true` ONLY when `NODE_ENV=production` and `APP_ENV=production`) are enforced in application/worker logic.
3. **Required IANA Timezone per Site (No Default):** `sites.timezone` is `NOT NULL` with no database or code default. Always validate against `isValidIanaTimeZone` (canonical IANA check via `Intl.supportedValuesOf('timeZone')` + `Intl.DateTimeFormat` in `src/lib/env.ts`) on write.
4. **Health Contract (`/health` and `/health/ready` Only):**
   - `GET /health` is mounted on the root Fastify instance with **zero** `@fastify/cors`, performs **zero** database queries, sets `Cache-Control: no-store`, and returns `{ ok: true, status: 'ok' }` (so monitors and `Origin` headers never wake Neon or fail during DB outages). Mount `/v1/*` modules inside an encapsulated child plugin where `@fastify/cors` is scoped strictly to `/v1/*`.
   - `GET /health/ready` is rate-limited (`30/min`), sets `Cache-Control: no-store`, requires a dedicated timing-safe `Authorization: Bearer <HEALTH_READY_TOKEN>` header (enforced distinct from `ADMIN_API_KEY` outside local dev/test), verifies Postgres connectivity plus all 5 `REQUIRED_TABLES` via `to_regclass`, and returns `{ ok: true, status: 'ready', db: 'ok' }`.
   - **Never re-add `/healthz` or `/readyz`.**
5. **Secret Hygiene, Remote TLS & DB Safety:**
   - Reject published/placeholder dev secrets, low-entropy secrets, `EXTRA_ALLOWED_ORIGINS`, `ALLOW_LIVE_DELIVERY=true` outside `NODE_ENV=production && APP_ENV=production`, and reused secrets (`HEALTH_READY_TOKEN`, `ADMIN_API_KEY`, `IP_HASH_SALT`) outside local `development` and `test` (`src/lib/env.ts`, including any Heroku `DYNO`).
   - Enforce verified TLS (`rejectUnauthorized: true`, `sslmode=verify-full`) on all non-local Postgres hosts; reject `DATABASE_SSL=disable`/`no-verify` or insecure URL `sslmode` outside local dev/test or on any remote host (`src/db/client.ts`, `src/lib/env.ts`).
   - Never commit, inspect raw contents of, or log `.env`, `.env.local`, `.neon`, API keys, tokens, or database URLs.
   - **Never run `npm run db:migrate` or `npm test` against a remote Neon database.** Run them only against local Docker Compose Postgres 18 (`localhost:5433/backend_dev`) or CI Postgres 18.
6. **Uniform Error Contract & Bare Reference IDs:**
   - Every `4xx`/`5xx` response MUST return `{ "ok": false, "message": "<human-readable string>" }`. Never expose stack traces, SQL errors, or raw Fastify defaults.
   - Always return bare reference IDs without a leading `#` (e.g., `APX-2026-4K9M`).
7. **Neon Pooled vs. Direct URLs:** Use `DATABASE_URL` (`-pooler`) for runtime queries and `DATABASE_URL_UNPOOLED` (direct) for Drizzle migrations (`src/db/migrate.ts`, `drizzle-kit`, Heroku `release`).

## Verification Commands
```bash
npm run typecheck
npm run lint
npm run format:check
npm run build
npm run db:migrate   # local Docker Compose Postgres 18 ONLY (never remote Neon)
npm test             # uses local/CI Postgres 18; use `npm run test:unit` for DB-free unit tests
```

## Git Workflow
Never commit or push directly to `main`. Use semantic branches (`feat/*`, `fix/*`, `chore/*`, `docs/*`, `refactor/*`), Conventional Commits, and squash-merge PRs.
