<img src="assets/icon.svg" width="64" height="64" alt="">

# `h-waqar/backend` — Multi-Site Client & Demo Backend

Small multi-site backend built with **Fastify v5**, **TypeScript ESM (Node 24 LTS)**, **Drizzle ORM**, **Zod v4**, and **Neon Postgres 18**, deployed on **Heroku**.

Designed to power client and demo websites (**forms** first; **calculators** and **bookings** later only when backend state is required). Not a lead-capture or sales CRM.

- **Current Status — Step 1 (Foundation) Complete:** 5-table `text` + `CHECK` schema, initial PG 18 migration, TLS-hardened DB client, strict secret/env validation, `/health` & `/health/ready`, Docker Compose Postgres 18, and GitHub Actions CI.
- **Next — Step 2:** `src/modules/forms/`, zero-idle Resend transactional outbox worker, Cloudflare Turnstile verification, and minimal admin routes (see [docs/architecture-plan.md](docs/architecture-plan.md) and [docs/step-2-test-checklist.md](docs/step-2-test-checklist.md)).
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

## API Endpoints (Step 1)

| Method & Path | Auth | Behavior |
| --- | --- | --- |
| `GET /health` | Public | Liveness probe (`{ ok: true, status: "ok" }`, `Cache-Control: no-store`). Executes **zero** DB queries and bypasses CORS (mounted on the root Fastify instance) so uptime monitors and `Origin` headers never wake Neon or fail during DB outages. |
| `GET /health/ready` | `Authorization: Bearer <HEALTH_READY_TOKEN>` | Authenticated readiness probe (`{ ok: true, status: "ready", db: "ok" }`, rate-limited 30/min, `Cache-Control: no-store`). Verifies Postgres connectivity and confirms all 5 required tables exist via `to_regclass`. |

> Legacy `/healthz` and `/readyz` routes were intentionally removed and must not be re-added.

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
npm run dev
```

- **Local Postgres 18 Volume Note:** `docker-compose.yml` uses `postgres:18` (`backend_dev` on port `5433`) with the PG 18 volume mount `pgdata:/var/lib/postgresql`. If you previously ran an older Postgres 16 container in this repo, recreate the local volume first:
  ```bash
  docker compose down -v && docker compose up -d
  ```
- **Safety Warning — Never Target Remote Neon Locally:** Both `src/lib/env.ts` and `src/db/migrate.ts` load `.env.local` before `.env`. `src/db/migrate.ts` refuses to migrate non-local databases unless running under Heroku release (`DYNO`), `CI=true`, or an explicit `ALLOW_REMOTE_MIGRATIONS=true` opt-in, and refuses to run DDL over pooled (`-pooler`) Neon hostnames. Always run local migrations and tests strictly against local Docker Compose Postgres 18 (`postgresql://postgres:postgres@localhost:5433/backend_dev` with `DATABASE_SSL=auto` or `disable`).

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

- **Procfile:**
  - `release: npm run release` — runs `node dist/db/migrate.js` during Heroku's release phase before dynos swap in.
  - `web: npm start` — starts `node dist/server.js`.
- **Neon Connection URLs & TLS:**
  - `DATABASE_URL` — Neon **pooled** (`-pooler`) URI for Fastify runtime queries.
  - `DATABASE_URL_UNPOOLED` — Neon **direct** (non-pooled) URI for Drizzle migrations (`release` phase / `drizzle-kit`).
  - All non-local Postgres connections enforce verified TLS (`rejectUnauthorized: true`, `sslmode=verify-full`); `DATABASE_SSL=disable`/`no-verify` and insecure URL `sslmode` values are rejected on startup.
- **Required Production/Staging Secrets & Flags:**
  - `ADMIN_API_KEY` — high-entropy Bearer key for admin endpoints (`>= 32` chars).
  - `HEALTH_READY_TOKEN` — dedicated Bearer token for `GET /health/ready` (`>= 32` chars, distinct from `ADMIN_API_KEY`).
  - `IP_HASH_SALT` — high-entropy salt for HMAC-SHA256 client IP hashing (`>= 16` chars).
  - `ALLOW_LIVE_DELIVERY` — keep `false` on `development`, `test`, and `staging` (strictly forbidden unless both `NODE_ENV=production` and `APP_ENV=production`).
  - Published/placeholder dev secrets, low-entropy secrets, reused secrets across `ADMIN_API_KEY`/`HEALTH_READY_TOKEN`/`IP_HASH_SALT`, and `EXTRA_ALLOWED_ORIGINS` are rejected at startup outside local `development` and `test`.
- **PII-Safe Branching:** Create Neon non-production branches with `--schema-only` so production submissions are never cloned into staging or dev.
- **Upgrading from Legacy `archive/lead-capture-v1`:** Step 1 replaces the legacy initial migration (`0000_mixed_tusk`, 7 tables / 9 PG enums) with `0000_spotty_amphibian` (5 tables / 0 enums). Deploy Step 1 against a fresh or reset Neon branch (recommended while there are zero paying clients), or explicitly drop the legacy v1 tables/enums after confirming no needed data remains; running `npm run release` against a database that already ran `0000_mixed_tusk` creates the new 5 tables alongside the orphaned legacy tables.
