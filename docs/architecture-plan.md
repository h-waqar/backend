# Multi-Site Client & Demo Backend — Architecture Plan

> **Purpose:** Concise, share-safe blueprint for `h-waqar/backend` powering client and demo websites.
> **Hygiene:** Contains zero secrets, zero PII, and zero local filesystem paths.
> **Status:** Step 1 (Foundation) & Step 2 (Forms, Resend Outbox, Turnstile & Minimal Admin) complete; legacy lead-capture API archived at tag `archive/lead-capture-v1`. See [docs/deploy-runbook.md](deploy-runbook.md) for the staging-first Heroku + Neon cutover runbook.

## 1. Scope & Stack

- **Product Scope:** Client-facing and demo website capabilities only:
  - **Now (Step 2):** Forms (`src/modules/forms/`) with durable email delivery.
  - **Later (demand-driven only):** Calculators (`src/modules/calculators/`) and Bookings (`src/modules/bookings/`).
  - **Out of Scope:** Agency cold-outreach, prospecting, and sales-lead CRM belong in a separate project.
- **Core Stack:**
  - **API Runtime:** Fastify v5, TypeScript ESM on Node 24 LTS, Drizzle ORM, Zod v4, Pino structured logging.
  - **Database:** External **Neon Postgres 18** (`DATABASE_URL` `-pooler` for runtime queries with `idleTimeoutMillis: 20_000` to preserve scale-to-zero; `DATABASE_URL_UNPOOLED` direct URI for Drizzle migrations and `pg_dump`).
  - **Hosting & Delivery:** **Heroku** (`Procfile`: `release: npm run release` -> `node dist/db/migrate.js`, `web: npm start`), **Cloudflare** static frontends, and **Resend** transactional email.
- **Modular Layout (`src/`):**
  - `src/modules/<name>/` — vertical feature modules (`forms` implemented in Step 2; `calculators` and `bookings` later only as needed).
  - `src/db/` — 5-table Drizzle schema (`schema.ts`), TLS-hardened PG pool client (`client.ts`), migration runner (`migrate.ts`), and idempotent demo seed (`seed.ts`, driven by `DEMO_RECIPIENT_EMAIL`).
  - `src/lib/` — env parsing & secret hygiene (`env.ts`), route-split CORS registry (`cors.ts`), timing-safe Bearer auth (`admin-auth.ts`), logger (`logger.ts`), and bare reference IDs (`reference-id.ts`).
  - `src/routes/` — core HTTP routes (`health.ts`).
  - Keep a single API + shared `public` schema (`site_id` scoping); split services only if a paying client contractually requires dedicated isolation.

## 2. 5-Table Schema & Safety Invariants

Defined in `src/db/schema.ts` and `drizzle/0000_spotty_amphibian.sql`. Uses **`text` + `CHECK` constraints exclusively (zero Postgres enums)** for painless migrations:

| Table | Role | Key Columns & Constraints |
| --- | --- | --- |
| `sites` | Site registry & policy | `mode IN ('demo', 'live', 'disabled')` (default `'demo'`); unique `slug` & `reference_prefix`; `demo_email_daily_limit` (`1..100`, default `10`); `enabled_modules`; `mode = 'live'` requires `notification_email` and `live_enabled_at`; required IANA `timezone` (no default). |
| `site_origins` | Origin-to-site binding | Globally unique lowercase `https://` origin -> `site_id` (`ON DELETE RESTRICT`). |
| `test_recipients` | Demo email allowlist | Per-site unique `(site_id, email)`, optional `label`, `expires_at`, and `revoked_at`. |
| `submissions` | Captured form entries | Unique bare `reference_id`, unique `(site_id, idempotency_key)`, SHA-256 `request_hash`, immutable `mode_at_capture` (`demo \| live`), customer fields, `payload` JSONB, optional `payload_fingerprint` & `client_ip_hash`. |
| `notification_outbox` | Transactional outbox | `id` reused as Resend `Idempotency-Key`; `provider = 'resend'`; `status IN ('pending', 'processing', 'sent', 'dead_letter', 'cancelled')`; bounded `attempts <= max_attempts`, `next_attempt_at`, `leased_until`, `sent_at`. |

**Database-Enforced Safety Invariants:**
- **Demo Mode Containment (`demo | live | disabled`):**
  - `demo` behaves like `live` end-to-end **except** emails route exclusively to active, non-revoked, non-expired `test_recipients` for that site—never `sites.notification_email`.
  - Enforced by two 3-column composite foreign keys on `notification_outbox` (`ON DELETE RESTRICT ON UPDATE RESTRICT`):
    1. `(site_id, submission_id, delivery_mode)` -> `submissions(site_id, id, mode_at_capture)` guarantees promoting a site to `live` never delivers historical `demo` captures as `live`.
    2. `(site_id, test_recipient_id, recipient_email)` -> `test_recipients(site_id, id, email)` paired with `notification_outbox_demo_recipient_chk` (`demo` requires non-null `test_recipient_id`; `live` requires `NULL`) enforces tenant and recipient-identity binding at the DB engine level; Step 2 enqueue and pre-send worker checks enforce non-revoked and non-expired status.
- **Demo Daily Caps & Kill-Switch:**
  - Per-site (`sites.demo_email_daily_limit`) + global 24h demo caps prevent demo traffic from exhausting Resend quota.
  - `ALLOW_LIVE_DELIVERY` defaults to `false` and is rejected at startup unless both `NODE_ENV=production` and `APP_ENV=production`.
- **Required IANA Timezone:** `sites.timezone` has no DB or code default; validated in-memory via `isValidIanaTimeZone` (`Intl.supportedValuesOf('timeZone')` + `Intl.DateTimeFormat`).

## 3. Health, Security & Secret Hygiene

| Endpoint | Auth & Rate Limit | Behavior |
| --- | --- | --- |
| `GET /health` | Public | Liveness probe (`{ ok: true, status: "ok" }`, `Cache-Control: no-store`). Mounted on the root Fastify instance with **zero** `@fastify/cors` and **zero** DB queries so monitors and `Origin` headers never wake Neon or fail during DB outages. |
| `GET /health/ready` | `Bearer <HEALTH_READY_TOKEN>` (30/min) | Readiness probe (`{ ok: true, status: "ready", db: "ok" }`, `Cache-Control: no-store`). Dedicated timing-safe token distinct from `ADMIN_API_KEY`; verifies Postgres connectivity + all 5 `REQUIRED_TABLES` via `to_regclass`. |

- **Removed Legacy Probes:** `/healthz` and `/readyz` are permanently removed and must not be re-added.
- **CORS Scoping:** `/v1/*` routes mount inside encapsulated Fastify child plugins where `@fastify/cors` applies strictly per route family (`site_origins` + local-only `EXTRA_ALLOWED_ORIGINS` on `/v1/forms/*`; `ADMIN_ALLOWED_ORIGINS` only on `/v1/admin/*`, `credentials: false`).
- **Secret Hygiene:** Startup validation (`src/lib/env.ts`) rejects published/placeholder dev secrets, Cloudflare Turnstile `1x`/`2x`/`3x` test secrets, low-entropy secrets, pairwise reused secrets across `ADMIN_API_KEY` / `HEALTH_READY_TOKEN` / `IP_HASH_SALT` / `RESEND_API_KEY` / `TURNSTILE_SECRET_KEY`, and `EXTRA_ALLOWED_ORIGINS` outside local `development`/`test` (including any Heroku `DYNO`). Required secrets: `ADMIN_API_KEY` (>=32 chars), `HEALTH_READY_TOKEN` (>=32 chars), `IP_HASH_SALT` (>=16 chars), `RESEND_API_KEY` (>=16 chars), `RESEND_FROM_EMAIL`, and `TURNSTILE_SECRET_KEY` (>=16 chars). Pino redacts auth headers, secrets, and DB URIs.
- **Remote TLS & Local-Only DB Checks:** `src/db/client.ts` enforces verified TLS (`rejectUnauthorized: true`, `sslmode=verify-full`) on every non-local Postgres host and rejects `disable`/`no-verify`. Never run `db:migrate` or `npm test` against remote Neon; use local Docker Compose Postgres 18 (`pgdata:/var/lib/postgresql`) or CI Postgres 18.
- **Error Contract & Reference IDs:** Every `4xx`/`5xx` returns `{ "ok": false, "message": "<human-readable>" }`; reference IDs are always bare without a leading `#` (e.g., `APX-2026-4K9M`).

## 4. Step-by-Step Build Plan

### Step 1: Foundation — Complete
- Archived legacy lead-capture API at tag `archive/lead-capture-v1` and removed legacy lead, niche, Discord, and v1 admin code.
- Implemented the 5-table `text` + `CHECK` Drizzle schema and initial Postgres 18 migration (`drizzle/0000_spotty_amphibian.sql`).
- Hardened remote Postgres TLS, placeholder-secret rejection, `/health` & `/health/ready`, Docker Compose Postgres 18, and GitHub Actions CI.

### Step 2: Forms, Resend Outbox, Turnstile & Minimal Admin — Complete
- **Public Forms (`POST /v1/forms/:siteSlug/submissions` in `src/modules/forms/`):** Ordered security pipeline:
  1. Per-IP rate limit (respecting `TRUST_PROXY_HOPS`) + `32 KB` JSON-only payload guards.
  2. Mandatory `Origin` bound to `site_origins` **before** `:siteSlug` lookup (no pre-`Origin` site enumeration).
  3. Schema validation + silent honeypot drop (`200` plausible bare `referenceId`, 0 DB/outbox writes).
  4. `Idempotency-Key` header (`8..128` chars) checked **before** Turnstile (`200` replay with original `referenceId` / `409` on `request_hash` mismatch).
  5. Fail-closed Cloudflare Turnstile `siteverify` (`turnstileToken`, `hostname`, `TURNSTILE_EXPECTED_ACTION=form_submit`, challenge freshness; `503` on upstream failure).
  6. Single Postgres TX inserting `submissions` + `notification_outbox` (0 outbox rows if `demo` has 0 active `test_recipients`).
- **Zero-Idle Resend Outbox Worker:**
  - Demand-driven `FOR UPDATE SKIP LOCKED` drain (`isDraining`/`pendingNudge`, exponential backoff, boot lease reclaim, graceful `SIGTERM` drain).
  - Stops all timers completely when empty so Neon scales to zero cleanly.
  - Reuses `outbox.id` as Resend `Idempotency-Key`, re-checks site/recipient state before send, enforces per-site + global (`DEMO_EMAIL_GLOBAL_DAILY_LIMIT`) demo caps, and sanitizes `Reply-To`.
- **Minimal Admin Routes (`Bearer ADMIN_API_KEY`, CORS `ADMIN_ALLOWED_ORIGINS` only):**
  - Site CRUD & live promotion: `GET/POST /v1/admin/sites`, `GET/PATCH /v1/admin/sites/:slug`, `POST /v1/admin/sites/:slug/promote-live` (strict `isValidIanaTimeZone` validation).
  - Origin allowlist management: `GET/POST /v1/admin/sites/:slug/origins`, `DELETE /v1/admin/sites/:slug/origins/:originId`.
  - Dead-letter outbox operations: `GET /v1/admin/outbox/dead-letter`, `POST /v1/admin/outbox/:id/retry`.
  - Note: `test_recipients` admin CRUD is intentionally deferred from Step 2; demo test recipients are seeded idempotently via `DEMO_RECIPIENT_EMAIL` (`npm run db:seed` / `node dist/db/seed.js`).
- **Verification & Cutover:** Covered by `docs/step-2-test-checklist.md`; staging-first Heroku + Neon deployment and rollback steps are documented in [docs/deploy-runbook.md](deploy-runbook.md).

### Pre-Client #1 Operations Gate (Mandatory Before Live Traffic)
- **Neon Launch & Protected Production:**
  - Upgrade Neon Free -> **Launch** (`$0` base, pay-as-you-go, removes the 100 CU-hr/mo hard compute suspension cliff).
  - Enable `protected: true` on `production` and create `staging`/`dev` branches via `--schema-only`.
- **Monitoring & Alerting:**
  - Point UptimeRobot at `GET /health` ONLY (0 DB wakes) and run infrequent authenticated `/health/ready` checks.
  - Wire Sentry for `5xx`/pool errors and send PII-free dead-letter alerts to ops.
- **Encrypted Daily Backups + Restore Test:**
  - Schedule daily `age`-encrypted `pg_dump` over `DATABASE_URL_UNPOOLED` to private object storage.
  - Verify at least one clean full restore into Postgres 18 before onboarding Client #1.
- **Frontend Fallback CTAs:**
  - Every client site form must render direct `tel:` / `mailto:` / `wa.me` fallback links on API error or timeout.

### Later Modules (Demand-Driven Only)
- **Calculators (`src/modules/calculators/`):**
  - Default: static browser TS/JSON math (`$0` backend, labeled non-binding estimate).
  - Upgrade to DB-backed `ETag`-cached configs only if a client edits prices frequently, and to server-verified quotes only when estimates bind bookings or deposits.
- **Bookings (`src/modules/bookings/`):**
  - Default: **Cal.com** embed (`$0`, includes 2-way Google/Outlook sync, DST handling, and reminders).
  - Build a native Postgres 18 GiST multi-resource booking engine only when a paying client contracts for multi-bay/staff capacity or custom white-label scheduling.
