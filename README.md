<img src="assets/icon.svg" width="64" height="64" alt="">

# `h-waqar/backend` — Multi-Tenant Lead Capture API

Production multi-tenant Lead Capture API built with **Fastify v5**, **TypeScript (Node 24 LTS)**, **Drizzle ORM**, **Zod v4**, and **External Neon Postgres**, deployed on **Heroku** (`Basic` always-on prod dyno + `Eco` staging pool).

Organized by **niches and tenants** (`src/niches/<niche>/tenants/<tenant>.ts`) to power live Astro `v3` car detailing sites today and onboard future freelance verticals without duplicating platform code.

---

## Verified Tenants (`car-detailing` Niche)

| `siteSlug` | Business | Allowed Origin | Reference Prefix | Default Mode |
| --- | --- | --- | --- | --- |
| `apex` | Apex Ceramic Studio | `https://demo.v3.cardetailing.hwaqar.me` | `APX-YYYY-XXXX` | `sandbox` |
| `gwerkz` | G-WERKZ DETAIL | `https://g-werkz.v3.cardetailing.hwaqar.me` | `GW-YYYY-XXXX` | `sandbox` |
| `detail-doctor` | Detail Doctor | `https://detail-doctor.v3.cardetailing.hwaqar.me` | `DD-YYYY-XXXX` | `sandbox` |
| `dgn` | DGN Garage | `https://dgn-garage.v3.cardetailing.hwaqar.me` | `DGN-YYYY-XXXX` | `sandbox` |

---

## Local Development

### Option 1: Neon Branch-First Dev Flow (Recommended)
```bash
npm install
neon checkout dev --create      # creates an isolated 7-day TTL Neon branch & pulls .env.local
npm run db:migrate
npm run db:seed
npm run dev
```

### Option 2: Local Docker Compose Postgres
```bash
cp .env.example .env
docker compose up -d
npm install
npm run db:migrate
npm run db:seed
npm run dev
```

---

## API Endpoints

### Public & Health
- `GET /healthz` — Liveness probe (no DB call)
- `GET /readyz` — Readiness probe (`SELECT 1` against Postgres)
- `POST /v1/leads` — Universal lead capture endpoint (enforces niche boundary when called via niche host like `cardetailing-api.hwaqar.dev`)
- `POST /v1/:niche/leads` — Explicit niche-scoped lead capture endpoint (e.g., `/v1/car-detailing/leads`)

**Response Contract:**
- Success (`201 Created`, or `200 OK` on 5-minute idempotent replay / silent honeypot drop):
  ```json
  { "ok": true, "referenceId": "GW-2026-7K4M" }
  ```
- Error (`4xx` / `5xx`):
  ```json
  { "ok": false, "message": "Human-readable message" }
  ```

### Core Database Schema (5 Platform Tables + Leads Module)
- **`niches`** (`slug` PK) — vertical catalog with code-synced metadata + ops `is_active` kill-switch
- **`tenants`** (`id` PK, unique `slug`, FK `niche_slug`) — lifecycle (`demo | prospect | onboarding | active | paused | archived`), routing (`sandbox | live | disabled`), DB `CHECK` invariants, `clerk_org_id` (1:1 Clerk Org link), `enabled_modules`, `business_profile`
- **`tenant_domains`** — verified HTTPS origins per tenant (feeds route-split CORS & Origin-to-tenant binding)
- **`tenant_channels`** — write-only per-environment AES-256-GCM encrypted notification destinations (different `SECRETS_ENCRYPTION_KEY` in Prod vs. Staging + `ALLOW_LIVE_DELIVERY` kill switch so Neon branch clones can never alert live clients)
- **`audit_logs`** — append-only mutation trail (`tenant.created`, `tenant.promoted_live`, `domain.verified`, `channel.created`, etc.)

### Admin REST API (`Authorization: Bearer <ADMIN_API_KEY>`)
- `GET /v1/admin/niches` & `PATCH /v1/admin/niches/:slug` — Inspect niches & toggle `isActive` / `config`
- `GET /v1/admin/tenants` & `GET /v1/admin/tenants/:slug` — List or inspect tenant (`domains`, masked `channels`, `leadCount`)
- `POST /v1/admin/tenants` — Create tenant dynamically (always starts in `demo`/`prospect` + `sandbox`)
- `PATCH /v1/admin/tenants/:slug` — Update lifecycle, Clerk org link, profile, modules, or `sandbox`/`disabled` routing
- `POST /v1/admin/tenants/:slug/promote-live` — Explicit live promotion requiring `{ reason }` + verified live channel
- `DELETE /v1/admin/tenants/:slug` — Soft-archive tenant (`archived` + `disabled`, revokes live channels)
- `POST /v1/admin/tenants/:slug/domains` & `PATCH .../domains/:domainId` — Register, verify, set primary, or revoke HTTPS origins
- `POST /v1/admin/tenants/:slug/channels` & `PATCH .../channels/:channelId` — Register encrypted Discord webhooks, verify, toggle, or revoke
- `GET /v1/admin/audit-logs` — Inspect mutation audit trail (`?siteSlug=&action=&limit=`)
- `GET /v1/admin/leads`, `GET /v1/admin/leads/:idOrRef`, `PATCH /v1/admin/leads/:idOrRef`, `POST /v1/admin/leads/:idOrRef/replay-notifications` — Lead inspection, triage, and capture-mode-safe replay

---

## Heroku Pipeline Deployment (Option A: `Basic` Prod + `Eco` Staging + Neon Free)

- **Production (`hwaqar-api-prod`):** Heroku `Basic` dyno ($7/mo, always-on) + Neon `production` branch ($0) → `https://api.hwaqar.dev` (plus optional `https://cardetailing-api.hwaqar.dev`).
- **Staging (`hwaqar-api-staging`):** Heroku `Eco` dyno pool ($5/mo, sleeps after 30m) + Neon `staging` branch ($0) → `https://staging-api.hwaqar.dev`.
- **Total:** **$12 / $13** GitHub Student Developer Pack Heroku credit ($0 out of pocket).

### Pipeline Flow
1. Merge PR to `main` → GitHub Actions `CI/verify` runs and passes.
2. Heroku auto-deploys `main` to **Staging** (`release:` runs `dist/db/migrate.js && dist/db/seed.js` over `DATABASE_URL_UNPOOLED`).
3. Smoke-test Staging in `sandbox` mode, then promote the exact tested slug to **Production** (`heroku pipelines:promote -a hwaqar-api-staging` or Heroku Dashboard).

### Remote Shell Access (From Any Laptop)
Heroku dynos are ephemeral containers (no static SSH IP). Use the Heroku CLI with Heroku Exec enabled:
```bash
heroku ps:exec -a hwaqar-api-prod      # Interactive shell inside the running dyno
heroku run bash -a hwaqar-api-prod     # One-off dyno with prod Config Vars
heroku logs --tail -a hwaqar-api-prod  # Live Pino JSON logs
```

### DNS & TLS (Cloudflare DNS-Only Gray Cloud + Heroku ACM)
Attach custom domains (`heroku domains:add api.hwaqar.dev -a hwaqar-api-prod`, `heroku domains:add staging-api.hwaqar.dev -a hwaqar-api-staging`), enable ACM (`heroku certs:auto:enable`), add the CNAME targets in Cloudflare as **DNS-only (Gray Cloud)**, and keep `TRUST_PROXY_HOPS=1`.
