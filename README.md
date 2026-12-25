<img src="assets/icon.svg" width="64" height="64" alt="">

# `h-waqar/backend` — Multi-Site Client & Demo Backend

Small multi-site backend built with **Fastify v5**, **TypeScript ESM (Node 24 LTS)**, **Drizzle ORM**, **Zod v4**, and **Neon Postgres 18**, deployed on **Heroku**.

Designed to power client and demo websites (**forms** first; **calculators** and **bookings** later only when backend state is required). Not a lead-capture or sales CRM.

- **Current Status — Step 2 (Forms, Resend Outbox, Turnstile & Minimal Admin) Complete:** 5-table `text` + `CHECK` schema, initial PG 18 migration, TLS-hardened DB client, strict secret/env validation, `/health` & `/health/ready`, `POST /v1/forms/:siteSlug/submissions` with Cloudflare Turnstile & idempotency, zero-idle Resend transactional outbox worker, minimal `/v1/admin/*` API, demo seed (`DEMO_RECIPIENT_EMAIL`), Docker Compose Postgres 18, and GitHub Actions CI.
- **Docs & Runbooks:** See [docs/architecture-plan.md](docs/architecture-plan.md), [docs/step-2-test-checklist.md](docs/step-2-test-checklist.md), and [docs/deploy-runbook.md](docs/deploy-runbook.md) (staging-first Heroku + Neon cutover & rollback runbook).
- **Legacy Archive:** The previous Discord-only Car-Detailing Lead Capture API is preserved intact at git tag `archive/lead-capture-v1`.

---

## Database Schema (5 Tables, `text` + `CHECK`, Zero PG Enums)

Defined in [`src/db/schema.ts`](src/db/schema.ts) and [`drizzle/0000_spotty_amphibian.sql`](drizzle/0000_spotty_amphibian.sql):

| Table | Purpose & Key Constraints |
| --- | --- |
| `sites` | Site registry (`slug`, `name`, `mode`: `demo \| live \| disabled`, required IANA `timezone` with no default, unique `reference_prefix`, `notification_email`, `enabled_modules`, `demo_email_daily_limit` 1–100, `live_enabled_at`). `mode = 'live'` requires `notification_email` and `live_enabled_at`. |
| `site_origins` | 1:1 globally unique lowercase `https://` origin-to-site binding (`ON DELETE RESTRICT`). |
| `test_recipients` | Per-site allowlist of approved demo email recipients (`site_id`, lowercase `email`, optional `label`, `expires_at`, `revoked_at`). |
| `submissions` | Form submissions (`site_id`, `form_type`, unique bare `reference_id`, immutable `mode_at_capture` `demo \| live`, customer fields, `payload` JSONB, `idempotency_key`, SHA-256 `request_hash`, optional `payload_fingerprint`, `client_ip_hash`). |
| `notification_outbox` | Transactional email outbox (`id` reused as Resend `Idempotency-Key`, `delivery_mode`, `test_recipient_id`, `recipient_email`, `provider = 'resend'`, `status`: `pending \| processing \| sent \| dead_letter \| cancelled`, retry & lease columns). Two 3-column composite FKs (`(site_id, submission_id, delivery_mode)` → `submissions` and `(site_id, test_recipient_id, recipient_email)` → `test_recipients`) enforce tenant, mode, and recipient-identity binding at the DB engine level; Step 2 enqueue & pre-send checks enforce non-revoked/non-expired recipient status. |

---

## API Endpoints (Step 2)

### Health Probes (Root Instance — Zero CORS)

| Method & Path | Auth | Behavior |
| --- | --- | --- |
| `GET /health` | Public | Liveness probe (`{ ok: true, status: "ok" }`, `Cache-Control: no-store`). Executes **zero** DB queries and bypasses CORS (mounted on the root Fastify instance) so uptime monitors and `Origin` headers never wake Neon or fail during DB outages. |
| `GET /health/ready` | `Authorization: Bearer <HEALTH_READY_TOKEN>` | Authenticated readiness probe (`{ ok: true, status: "ready", db: "ok" }`, rate-limited 30/min, `Cache-Control: no-store`). Verifies Postgres connectivity and confirms all 5 required tables exist via `to_regclass`. |

> Legacy `/healthz` and `/readyz` routes were intentionally removed and must not be re-added.

### Public Forms (`/v1/forms/*` — CORS Scoped Strictly to `site_origins`)

| Method & Path | Auth / Guards | Behavior |
| --- | --- | --- |
| `POST /v1/forms/:siteSlug/submissions` | Mandatory `Origin` (`site_origins`), `Idempotency-Key` (8–128 chars), Cloudflare Turnstile `turnstileToken`, per-IP rate limit, 32 KB JSON-only | Enforces `Origin` binding **before** `:siteSlug` lookup (blocks pre-Origin enumeration), validates schema & silent honeypot, checks `Idempotency-Key` **before** Turnstile (`200` replay / `409` conflict), verifies Turnstile (`hostname`, `TURNSTILE_EXPECTED_ACTION=form_submit`, freshness; fail-closed `503`), inserts `submissions` + `notification_outbox` in a single Postgres transaction, and wakes the zero-idle Resend outbox worker. |

### Minimal Admin API (`/v1/admin/*` — `Bearer ADMIN_API_KEY`, CORS `ADMIN_ALLOWED_ORIGINS` Only)

| Method & Path | Purpose |
| --- | --- |
| `GET /v1/admin/sites`, `POST /v1/admin/sites` | List sites (including `activeTestRecipientCount`) and create a site (`mode` defaults to `'demo'`; strict canonical IANA `timezone` validation). |
| `GET /v1/admin/sites/:slug`, `PATCH /v1/admin/sites/:slug` | Inspect or update site configuration (`name`, `timezone`, `notificationEmail`, `enabledModules`, `demoEmailDailyLimit`, `mode` `'demo'`/`'disabled'`). |
| `POST /v1/admin/sites/:slug/promote-live` | Explicit live promotion (sets `mode = 'live'` and `live_enabled_at` after verifying `notification_email` is configured). |
| `GET /v1/admin/sites/:slug/origins`, `POST /v1/admin/sites/:slug/origins` | List or register globally unique lowercase `https://` `site_origins` for a site (invalidates origin CORS cache). |
| `DELETE /v1/admin/sites/:slug/origins/:originId` | Remove a registered origin from a site. |
| `GET /v1/admin/outbox/dead-letter` | Inspect dead-lettered email deliveries. |
| `POST /v1/admin/outbox/:id/retry` | Re-queue a dead-lettered outbox row for delivery and wake the Resend worker. |

> `test_recipients` admin CRUD is intentionally deferred from Step 2; demo allowlist recipients are seeded via `DEMO_RECIPIENT_EMAIL` (`npm run db:seed` locally or `node dist/db/seed.js` via `heroku run`).

### Error Contract & Reference IDs
- Every `4xx`/`5xx` response returns:
  ```json
  { "ok": false, "message": "Human-readable error message." }
  ```
- Reference IDs are always bare (no leading `#`), e.g. `APX-2026-4K9M`.

---

## Local Development (Docker Compose Postgres 18)

```bash
cp .env.example .env
docker compose up -d
npm ci
npm run db:migrate
DEMO_RECIPIENT_EMAIL='<internal-demo-email>' npm run db:seed
npm run dev
```

- **Demo Seeding (`DEMO_RECIPIENT_EMAIL`):** `npm run db:seed` (`src/db/seed.ts`) idempotently seeds the 4 car-detailing demo sites (`apex`, `detail-doctor`, `dgn`, `gwerkz`), their `site_origins`, and 1 active `test_recipients` row per site using `DEMO_RECIPIENT_EMAIL`. Never commit or hardcode a real email address in the repository.
- **Local Postgres 18 Volume Note:** `docker-compose.yml` uses `postgres:18` (`backend_dev` on port `5433`) with the PG 18 volume mount `pgdata:/var/lib/postgresql`. If you previously ran an older Postgres 16 container in this repo, recreate the local volume first:
  ```bash
  docker compose down -v && docker compose up -d
  ```
- **Safety Warning — Never Target Remote Neon Locally:** Both `src/lib/env.ts` and `src/db/migrate.ts` load `.env.local` before `.env`. `src/db/migrate.ts` refuses to migrate non-local databases unless running under Heroku release (`DYNO`), `CI=true`, or an explicit `ALLOW_REMOTE_MIGRATIONS=true` opt-in, and refuses to run DDL over pooled (`-pooler`) Neon hostnames. Always run local migrations, seeds, and tests strictly against local Docker Compose Postgres 18 (`postgresql://postgres:postgres@localhost:5433/backend_dev` with `DATABASE_SSL=auto` or `disable`).

### Verification Commands
```bash
npm run typecheck
npm run lint
npm run format:check
npm run build
npm run test:unit   # DB-free unit tests
npm test            # full suite against local Postgres 18
```

---

## Deployment (Heroku + External Neon Postgres 18)

For the full staging-first cutover checklist, pre-deploy `TRUST_PROXY_HOPS` proxy path audit, mandatory Neon snapshot + tested restore procedure, demo frontend cutover plan, and release-failure rollback guide, see **[docs/deploy-runbook.md](docs/deploy-runbook.md)**.

- **Procfile:**
  - `release: npm run release` — runs `node dist/db/migrate.js` during Heroku's release phase before dynos swap in.
  - `web: npm start` — starts `node dist/server.js`.
- **Neon Connection URLs & TLS:**
  - `DATABASE_URL` — Neon **pooled** (`-pooler`) URI for Fastify runtime queries.
  - `DATABASE_URL_UNPOOLED` — Neon **direct** (non-pooled) URI for Drizzle migrations (`release` phase / `drizzle-kit`).
  - All non-local Postgres connections enforce verified TLS (`rejectUnauthorized: true`, `sslmode=verify-full`); `DATABASE_SSL=disable`/`no-verify` and insecure URL `sslmode` values are rejected on startup.
- **Required Staging/Production Config Vars (Must Be Set BEFORE Deploy):**
  - `ADMIN_API_KEY` — high-entropy Bearer key for `/v1/admin/*` (`>= 32` chars).
  - `HEALTH_READY_TOKEN` — dedicated Bearer token for `GET /health/ready` (`>= 32` chars).
  - `IP_HASH_SALT` — high-entropy salt for HMAC-SHA256 client IP hashing (`>= 16` chars).
  - `RESEND_API_KEY` — Resend transactional email API key (`>= 16` chars).
  - `RESEND_FROM_EMAIL` — single verified sender email address (optional `RESEND_FROM_NAME`, default `Site Notifications`).
  - `TURNSTILE_SECRET_KEY` — real Cloudflare Turnstile secret (`>= 16` chars; Cloudflare `1x`/`2x`/`3x` test secrets are rejected outside local dev/test).
  - `ALLOW_LIVE_DELIVERY` — keep `false` on `development`, `test`, and `staging` (strictly forbidden unless both `NODE_ENV=production` and `APP_ENV=production`).
  - Optional tuning vars: `TURNSTILE_EXPECTED_ACTION` (default `form_submit`), `DEMO_EMAIL_GLOBAL_DAILY_LIMIT` (default `25`, range `1..90`), `SUBMISSION_DEDUP_WINDOW_MS` (default `300000`), `TRUST_PROXY_HOPS` (audit via `docs/deploy-runbook.md`), `ADMIN_ALLOWED_ORIGINS` (default empty = CLI/`curl` only).
  - Published/placeholder dev secrets, Cloudflare test secrets, low-entropy secrets, pairwise reused secrets across `ADMIN_API_KEY`/`HEALTH_READY_TOKEN`/`IP_HASH_SALT`/`RESEND_API_KEY`/`TURNSTILE_SECRET_KEY`, and `EXTRA_ALLOWED_ORIGINS` are rejected at startup outside local `development` and `test`.
- **Seeding Demo Sites on Heroku:**
  ```bash
  heroku run -a <app> -- env DEMO_RECIPIENT_EMAIL='<internal-demo-email>' node dist/db/seed.js
  ```
- **PII-Safe Branching:** Create Neon non-production branches with `--schema-only` so production submissions are never cloned into staging or dev.
- **Upgrading from Legacy `archive/lead-capture-v1`:** Step 2 replaces the legacy initial migration (`0000_mixed_tusk`, 7 tables / 9 PG enums) with `0000_spotty_amphibian` (5 tables / 0 enums). Follow [docs/deploy-runbook.md](docs/deploy-runbook.md) (snapshot + tested restore → maintenance mode → drop legacy v1 objects → deploy → seed → smoke test).
