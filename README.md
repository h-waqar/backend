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

### Admin REST API (`Authorization: Bearer <ADMIN_API_KEY>`)
- `GET /v1/admin/niches` — List registered niches, hosts, and payload profiles
- `GET /v1/admin/tenants` — List tenants (`?niche=&routingMode=`)
- `GET /v1/admin/tenants/:slug` — Inspect tenant (webhook tokens masked) & lead count
- `POST /v1/admin/tenants` — Create tenant dynamically (defaults to `sandbox`)
- `PATCH /v1/admin/tenants/:slug` — Update origins, webhooks, or switch `sandbox` ↔ `live` ↔ `disabled`
- `DELETE /v1/admin/tenants/:slug` — Soft-disable tenant (`routingMode = 'disabled'`)
- `GET /v1/admin/leads` — Paginated leads (`?niche=&siteSlug=&status=&q=&from=&to=&limit=&cursor=`)
- `GET /v1/admin/leads/:idOrRef` — Single lead + `rawPayload` + `notificationDeliveries` audit log
- `POST /v1/admin/leads/:idOrRef/replay-notifications` — Replay notifications under active routing safety guards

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
