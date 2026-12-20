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
- `POST /v1/leads` — Universal lead capture endpoint (enforces niche boundary when called via niche host like `api.cardetailing.hwaqar.me`)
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

## Heroku Deployment (Option A Bundle: `Basic` Prod + `Eco` Staging + Neon Free)

1. Create the Heroku app and configure a `Basic` ($7/mo) always-on web dyno:
   ```bash
   heroku create <prod-app-name> --region us
   heroku ps:type web=basic -a <prod-app-name>
   ```
2. Set production Config Vars (using Neon `production` branch pooled + direct URLs):
   ```bash
   heroku config:set -a <prod-app-name> \
     NODE_ENV=production \
     DATABASE_URL="<neon-pooled-uri>" \
     DATABASE_URL_UNPOOLED="<neon-direct-uri>" \
     DATABASE_SSL=require \
     ADMIN_API_KEY="$(openssl rand -hex 32)" \
     IP_HASH_SALT="$(openssl rand -hex 24)" \
     TRUST_PROXY_HOPS=1 \
     DISCORD_SANDBOX_WEBHOOK_URL="<your-internal-dev-discord-webhook>"
   ```
   *(If Cloudflare proxy orange-cloud is enabled in front of Heroku, set `TRUST_PROXY_HOPS=2`.)*
3. Attach custom domains and enable free Heroku ACM TLS:
   ```bash
   heroku domains:add api.hwaqar.me -a <prod-app-name>
   heroku domains:add api.cardetailing.hwaqar.me -a <prod-app-name>
   heroku certs:auto:enable -a <prod-app-name>
   ```
4. Deploy `main` (via Heroku GitHub integration or `git push heroku main`). The `Procfile` `release:` phase automatically runs `dist/db/migrate.js` (over `DATABASE_URL_UNPOOLED`) and idempotent `dist/db/seed.js` before traffic switches.
