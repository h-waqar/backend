# Deployment & Cutover Runbook — Step 2 (`archive/lead-capture-v1` → Multi-Site Forms Backend)

> **Scope:** Staging-first cutover of `h-waqar/backend` from archived legacy `v1` (`archive/lead-capture-v1`, Heroku release `v7`, commit `262f869a`) to Step 2 (5-table multi-site forms backend, zero-idle Resend outbox, Cloudflare Turnstile, minimal admin API).
> **Hygiene:** Contains zero secrets, zero personal email addresses, and zero local filesystem paths.
> **Hard Gate:** Complete and verify **Phase 1 (Staging) 100%** before making any change to Production.

---

## 1. Overview, Infrastructure Inventory & Pre-Flight Checklist

### Verified Infrastructure Inventory

| Layer | Staging | Production |
| --- | --- | --- |
| **Neon Project** | `spring-boat-33422817` (Postgres 18, DB `neondb`) | `spring-boat-33422817` (Postgres 18, DB `neondb`) |
| **Neon Branch** | `staging` (`br-wandering-waterfall-blik1abu`, currently `init_source: "parent-data"`) | `production` (`br-bold-sun-blr6slxd`) |
| **Neon Compute Endpoint** | `ep-soft-voice-blkkdnup` | `ep-ancient-breeze-bli3cbuu` |
| **Heroku Pipeline** | `hwaqar-backend` (`auto_deploy: false`, Review Apps disabled) | `hwaqar-backend` (`auto_deploy: false`, Review Apps disabled) |
| **Heroku App** | `hwaqar-api-staging` (currently release `v7`, commit `262f869a`) | `hwaqar-api-prod` (currently release `v7`, commit `262f869a`) |
| **Heroku Default Domain** | `hwaqar-api-staging-79a1b2ecbf4e.herokuapp.com` | `hwaqar-api-prod-785ac3fbd420.herokuapp.com` |
| **Custom Domain(s)** | `staging.hwaqar.dev` | `api.hwaqar.dev`, `hwaqar.dev` |

### Legacy `v1` Database State (Both Staging & Production)

Both `staging` and `production` currently hold the `v1` Lead Capture schema with **0 real client or lead rows**:

- **Applied Drizzle migration:** `0000_mixed_tusk` in `drizzle.__drizzle_migrations`
- **7 legacy `v1` tables:** `notification_deliveries`, `leads`, `audit_logs`, `tenant_channels`, `tenant_domains`, `tenants`, `niches`
- **9 legacy Postgres enums:** `audit_actor_type`, `channel_environment`, `channel_provider`, `delivery_status`, `domain_kind`, `domain_status`, `lead_status`, `routing_mode`, `tenant_lifecycle`
- **4 seeded `v1` demo fixtures:**
  - `apex` (`demo.v3.cardetailing.hwaqar.me`, prefix `APX`)
  - `detail-doctor` (`detail-doctor.v3.cardetailing.hwaqar.me`, prefix `DD`)
  - `dgn` (`dgn-garage.v3.cardetailing.hwaqar.me`, prefix `DGN`)
  - `gwerkz` (`g-werkz.v3.cardetailing.hwaqar.me`, prefix `GW`)

### Heroku Config Vars Audit Status (Both Staging & Production)

| Category | Config Vars | Status / Action |
| --- | --- | --- |
| **Already set & passing** | `NODE_ENV=production`, `APP_ENV` (`staging` / `production`), `ALLOW_LIVE_DELIVERY` (`false` on staging / `true` on prod), `DATABASE_SSL=require`, `LOG_LEVEL=info`, `TRUST_PROXY_HOPS=2`, `ADMIN_API_KEY`, `IP_HASH_SALT`, `DATABASE_URL` (`-pooler`), `DATABASE_URL_UNPOOLED` (direct) | Keep; audit `TRUST_PROXY_HOPS` in [Section 2](#2-pre-deploy-proxy-path-audit-trust_proxy_hops2-check) before deploying. |
| **Missing — MUST set BEFORE deploy** | `HEALTH_READY_TOKEN`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `TURNSTILE_SECRET_KEY` (plus optional `RESEND_FROM_NAME`, `TURNSTILE_EXPECTED_ACTION=form_submit`, `DEMO_EMAIL_GLOBAL_DAILY_LIMIT=25`) | Startup in `src/lib/env.ts` fails closed if missing, weak, placeholder, Cloudflare test key (`1x`/`2x`/`3x`), or reused across any of the 5 secret vars. |
| **Legacy `v1` keys — unset AFTER cutover verified** | `SECRETS_ENCRYPTION_KEY`, `SECRETS_ENCRYPTION_KEY_VERSION` | **Keep during the cutover/rollback window** so `v7` still boots if you roll back; unset only after Step 2 is verified healthy. |

### Pre-Flight Checklist

- [ ] Step 2 branch/PR passes `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm run build`, and `npm test` against local/CI Postgres 18.
- [ ] Resend sending domain is verified (SPF + DKIM) and distinct staging/production `RESEND_API_KEY` credentials are ready.
- [ ] Cloudflare Turnstile widgets are configured for the registered demo hostnames (`*.v3.cardetailing.hwaqar.me`) with real `TURNSTILE_SECRET_KEY` values (never Cloudflare's `1x`/`2x`/`3x` testing secrets).
- [ ] `neon` CLI (`neon auth`) and `heroku` CLI (`heroku auth:whoami`) are authenticated, and `psql` is installed locally.
- [ ] **Neon plan & snapshot capacity verified:** Neon Free allows at most **1 manual snapshot** per project (and restricts manual snapshots to root branches, plus 3 root branches max). **Recommended:** upgrade Neon Free → **Launch** (`$0` base, pay-as-you-go) before Phase 1 so both `staging` and `production` can hold manual snapshots without hitting Free limits. If remaining on Neon Free during cutover, back up child branch `staging` via direct `pg_dump --format=custom` + verified `pg_restore` into a temporary branch (Step 1.2) and reserve the single Free manual snapshot for root branch `production` (Step 2.2).
- [ ] Read-only zero-data check (below) confirms **0 real client/lead rows** in the target Neon branch before dropping any legacy `v1` object.
- [ ] Proxy path audit ([Section 2](#2-pre-deploy-proxy-path-audit-trust_proxy_hops2-check)) is complete for both staging and production.
- [ ] Demo frontend cutover plan ([Section 3](#3-plan-for-the-4-v3-car-detailing-demos-preventing-breakage)) is selected and ready before starting Phase 2 (Production).

### Read-Only Zero-Data Verification Query (Run Before Dropping Legacy `v1` Objects)

Run this read-only SQL query against the target branch (`staging` in Phase 1; `production` in Phase 2) and abort immediately if any unexpected rows exist:

```sql
SELECT 'leads' AS table_name, count(*) AS row_count FROM public.leads
UNION ALL
SELECT 'notification_deliveries', count(*) FROM public.notification_deliveries
UNION ALL
SELECT 'tenant_channels', count(*) FROM public.tenant_channels
UNION ALL
SELECT 'audit_logs', count(*) FROM public.audit_logs
UNION ALL
SELECT 'tenants', count(*) FROM public.tenants
UNION ALL
SELECT 'tenant_domains', count(*) FROM public.tenant_domains
UNION ALL
SELECT 'niches', count(*) FROM public.niches;

-- Confirm tenants contains ONLY the 4 seeded v1 demo fixtures:
SELECT * FROM public.tenants ORDER BY slug;
```

Expected counts before drop: `leads = 0`, `notification_deliveries = 0`, `tenant_channels = 0`, and `tenants` lists only `apex`, `detail-doctor`, `dgn`, and `gwerkz`.

---

## 2. Pre-Deploy Proxy Path Audit (`TRUST_PROXY_HOPS=2` Check)

Both Heroku apps currently have `TRUST_PROXY_HOPS=2`. Fastify's `trustProxy` trusts `hop < TRUST_PROXY_HOPS` (`src/app.ts`). Setting `TRUST_PROXY_HOPS` higher than the actual number of trusted reverse proxies lets callers forge `X-Forwarded-For` and bypass per-IP rate limiting (`@fastify/rate-limit`) and corrupt `client_ip_hash`.

### Step 2A: Run Read-Only Proxy Diagnostics

Run these read-only commands against staging, production, and direct `*.herokuapp.com` endpoints:

```bash
# 1. Inspect DNS routing (Cloudflare proxy IPs vs Heroku *.herokudns.com CNAME)
dig +short CNAME staging.hwaqar.dev
dig +short A staging.hwaqar.dev
dig +short CNAME api.hwaqar.dev
dig +short A api.hwaqar.dev
dig +short CNAME hwaqar.dev
dig +short A hwaqar.dev

# 2. Inspect HTTP response headers (look for `cf-ray:` and `server: cloudflare`)
curl -sI https://staging.hwaqar.dev/health | grep -iE '^(http/|server:|cf-ray:|cf-cache-status:|via:)'
curl -sI https://api.hwaqar.dev/health | grep -iE '^(http/|server:|cf-ray:|cf-cache-status:|via:)'
curl -sI https://hwaqar-api-staging-79a1b2ecbf4e.herokuapp.com/health | grep -iE '^(http/|server:|cf-ray:|via:)'
curl -sI https://hwaqar-api-prod-785ac3fbd420.herokuapp.com/health | grep -iE '^(http/|server:|cf-ray:|via:)'

# 3. Probe X-Forwarded-For hop count in Heroku Router logs (`fwd="..."`)
# Send one request with a sentinel X-Forwarded-For IP (TEST-NET-3) and inspect Heroku Router logs:
curl -s -o /dev/null -w '%{http_code}\n' \
  -H 'X-Forwarded-For: 203.0.113.10' \
  https://staging.hwaqar.dev/health
heroku logs -a hwaqar-api-staging --source heroku --dyno router -n 20 | grep 'path="/health"'

curl -s -o /dev/null -w '%{http_code}\n' \
  -H 'X-Forwarded-For: 203.0.113.10' \
  https://api.hwaqar.dev/health
heroku logs -a hwaqar-api-prod --source heroku --dyno router -n 20 | grep 'path="/health"'

# 4. Also inspect Fastify's web dyno Pino logs for that same request and confirm the resolved client IP
#    matches your real public IP — NEVER the forged sentinel `203.0.113.10` and NEVER a Cloudflare edge IP:
heroku logs -a hwaqar-api-staging --dyno web -n 20
heroku logs -a hwaqar-api-prod --dyno web -n 20
```

### Step 2B: Interpret `fwd="..."` & Apply Decision Matrix

Inspect the `fwd="..."` field logged by Heroku's router for the sentinel request (`203.0.113.10`):

| Observed Signals | Actual Proxy Path | Required `TRUST_PROXY_HOPS` | Action Required |
| --- | --- | --- | --- |
| `cf-ray` header present, `server: cloudflare`, and Heroku router logs `fwd="203.0.113.10,<your-public-ip>,<cloudflare-edge-ip>"` (2 real hops appended after sentinel) | **Cloudflare Orange-Cloud Proxy → Heroku Router → Fastify** (2 hops) | `TRUST_PROXY_HOPS=2` | Keep `TRUST_PROXY_HOPS=2`, **AND mitigate the direct `*.herokuapp.com` bypass below!** |
| No `cf-ray` header, DNS points directly to `*.herokudns.com`, and Heroku router logs `fwd="203.0.113.10,<your-public-ip>"` (only 1 real hop appended after sentinel) | **DNS-Only (Grey Cloud) → Heroku Router → Fastify** (1 hop) | `TRUST_PROXY_HOPS=1` | **MUST run before deploy:**<br>`heroku config:set TRUST_PROXY_HOPS=1 -a <app>`<br>Leaving `TRUST_PROXY_HOPS=2` allows trivial `X-Forwarded-For` spoofing! |

> **Security Warning — Direct `*.herokuapp.com` Bypass Under `TRUST_PROXY_HOPS=2`:**
> Even when `staging.hwaqar.dev` and `api.hwaqar.dev` sit behind Cloudflare orange-cloud proxy (2 hops), Heroku Common Runtime keeps `https://hwaqar-api-staging-79a1b2ecbf4e.herokuapp.com` and `https://hwaqar-api-prod-785ac3fbd420.herokuapp.com` directly reachable on the public internet with only **1** proxy hop (Heroku Router).
> With `TRUST_PROXY_HOPS=2`, a caller hitting `*.herokuapp.com` directly can supply an arbitrary `X-Forwarded-For` header and forge hop 2, bypassing per-IP rate limits (`429`) and polluting `client_ip_hash`.
>
> **Remediation (choose one before onboarding paying clients):**
> 1. **Lock origin traffic to Cloudflare** (preferred if keeping Cloudflare orange-cloud proxy): inject a Cloudflare Transform Rule shared origin header (or use Heroku Private Spaces / mTLS origin lockdown) and reject requests on the app that do not arrive via Cloudflare with the expected custom `Host` (`api.hwaqar.dev` / `staging.hwaqar.dev`), **or**
> 2. **Switch API custom domains to Cloudflare DNS-Only (grey cloud) + `TRUST_PROXY_HOPS=1`**: eliminates the hop-count asymmetry between `api.hwaqar.dev` and `*.herokuapp.com` completely (both traverse exactly 1 trusted hop: Heroku Router → Fastify), with Heroku ACM handling TLS directly.

---

## 3. Plan for the 4 `v3` Car-Detailing Demos (Preventing Breakage)

### Affected Demo Sites

| Site Slug | Registered Origin (`site_origins`) | Reference Prefix | Mode |
| --- | --- | --- | --- |
| `apex` | `https://demo.v3.cardetailing.hwaqar.me` | `APX` | `demo` |
| `detail-doctor` | `https://detail-doctor.v3.cardetailing.hwaqar.me` | `DD` | `demo` |
| `dgn` | `https://dgn-garage.v3.cardetailing.hwaqar.me` | `DGN` | `demo` |
| `gwerkz` | `https://g-werkz.v3.cardetailing.hwaqar.me` | `GW` | `demo` |

### Exact Breaking Changes (`v1` → Step 2)

1. **Route replaced:** Legacy `POST /v1/:niche/leads` (e.g. `/v1/car-detailing/leads`) is removed and returns `404`. Step 2 exposes `POST /v1/forms/:siteSlug/submissions` (e.g. `POST /v1/forms/apex/submissions`).
2. **Mandatory `Origin` bound to `site_origins`:** Browser writes must come from the exact registered `https://` origin mapped to `:siteSlug`. Missing, unregistered, or cross-site origins return an indistinguishable `403 { "ok": false, "message": "..." }` before slug lookup.
3. **Mandatory `Idempotency-Key` header (`8..128` chars):** Frontends must generate a unique `Idempotency-Key` per submission attempt (reused across retries of the same payload; regenerated on new edits/submits). `Idempotency-Key` is checked **before** Turnstile so retries return `200` with the original bare `referenceId` without re-redeeming a single-use Turnstile token (`409` on payload mismatch).
4. **Cloudflare Turnstile required:** Frontends must render a Cloudflare Turnstile widget configured with `data-action="form_submit"` (matching `TURNSTILE_EXPECTED_ACTION=form_submit`) and include `turnstileToken` in the JSON body. The backend verifies `hostname` against the verified `Origin`, checks `action`, checks challenge freshness, and fails closed (`503`) on upstream Turnstile outages.
5. **JSON payload mapping (`application/json`, `<= 32 KB`):** Map legacy car-detailing fields into the Step 2 generic submission payload (`formType`, `customerName`, `customerContact`, optional `customerEmail`, optional `notes`, domain-specific vehicle/service details inside `payload`, optional `sourceUrl`, `turnstileToken`, and leaving any honeypot field empty; confirm exact field validation against `src/modules/forms/` schemas before shipping frontend PRs).
6. **Bare `referenceId` & Resend demo email:** Responses return a bare reference ID without a leading `#` (e.g. `APX-2026-4K9M`). Legacy Discord delivery is removed; demo submissions email **only** the seeded internal `DEMO_RECIPIENT_EMAIL` (`test_recipients`), subject to per-site (`10`/24h default) and global (`25`/24h default) demo caps.

### Safe Cutover Paths (Choose Path A or Path B Before Phase 2)

#### Path A (Recommended — Zero Broken Demo Forms)
1. Complete **Phase 1 (Staging)** so `https://staging.hwaqar.dev` is live on Step 2 and seeded with all 4 demo sites.
2. Update the 4 `v3` demo frontends on a staging branch to submit to `https://staging.hwaqar.dev/v1/forms/:siteSlug/submissions` with Cloudflare Turnstile (`data-action="form_submit"`), `Idempotency-Key`, the Step 2 JSON payload, and direct fallback contact CTAs on error.
3. Verify end-to-end against `hwaqar-api-staging` from each demo build (confirming bare `referenceId`, replay idempotency, and demo email landing **only** at `<internal-demo-email>`).
4. Execute **Phase 2 (Production)** on `hwaqar-api-prod` and immediately publish the updated `v3` frontend production builds pointed at `https://api.hwaqar.dev/v1/forms/:siteSlug/submissions`.

#### Path B (Temporary Browser-Only Demo Fallback)
1. **Before** cutting over `hwaqar-api-prod`, switch the 4 `v3` demo frontends to a temporary browser-only demo confirmation mode (showing a clear demo banner and local preview confirmation without calling `POST /v1/:niche/leads`).
2. Execute **Phase 2 (Production)** cleanly on `hwaqar-api-prod` with zero visitor-facing `404`/`500` form failures.
3. Re-enable live backend submission to `https://api.hwaqar.dev/v1/forms/:siteSlug/submissions` once the Turnstile + `Idempotency-Key` frontend PRs merge.

---

## 4. Expected Downtime & Maintenance Window

- **Why downtime is expected:** Release `v7` (`262f869a`) is actively running against the 7 legacy `v1` tables. Dropping those tables while `v7` dynos serve live requests causes immediate `500` errors on legacy endpoints.
- **Expected window:** **~3–5 minutes per environment**.
- **Exact sequence inside the window:**
  1. `heroku maintenance:on` (Heroku Router shields dynos and returns `503` maintenance responses).
  2. Re-verify zero real client/lead rows in Neon.
  3. Drop the 7 legacy tables, 9 enums, and `drizzle.__drizzle_migrations` in a single transaction.
  4. Deploy Step 2 (`release: npm run release` applies `drizzle/0000_spotty_amphibian.sql` over `DATABASE_URL_UNPOOLED`; `web` boots `node dist/server.js`).
  5. Confirm release output, dyno `up` state, and all 5 Step 2 tables before reopening traffic.
  6. Seed the 4 demo sites and single `DEMO_RECIPIENT_EMAIL` via `heroku run`.
  7. `heroku maintenance:off`, then immediately execute external `/health`, `/health/ready`, admin, CORS, and end-to-end smoke tests.

> **Note:** While `heroku maintenance:on` is enabled, external `curl` requests to `staging.hwaqar.dev` / `api.hwaqar.dev` receive Heroku's `503` maintenance page. Confirm release & boot health via `heroku releases:output`, `heroku ps`, `heroku logs`, and direct `psql` checks before running `heroku maintenance:off`, then run HTTP smoke tests immediately after.

---

## 5. Phase 1 — Staging Cutover (`hwaqar-api-staging` / Neon `br-wandering-waterfall-blik1abu`)

> Do **not** touch `hwaqar-api-prod` or `br-bold-sun-blr6slxd` during Phase 1.

### Step 1.1: Set `HEALTH_READY_TOKEN` and ALL Missing Step 2 Config Vars BEFORE Deploy

`src/lib/env.ts` validates all secrets on startup and refuses to boot if any required secret is missing, uses a placeholder/dev/Cloudflare-test string, has low entropy (`< 10` distinct chars), or duplicates another secret (`ADMIN_API_KEY`, `HEALTH_READY_TOKEN`, `IP_HASH_SALT`, `RESEND_API_KEY`, `TURNSTILE_SECRET_KEY` must all be pairwise distinct).

Generate a fresh staging `HEALTH_READY_TOKEN` (`>= 32` chars):

```bash
openssl rand -base64 36
```

Set all required (and recommended optional) Step 2 config vars on `hwaqar-api-staging` **before** deploying (keep `ALLOW_LIVE_DELIVERY=false` and apply the verified `TRUST_PROXY_HOPS` from [Section 2](#2-pre-deploy-proxy-path-audit-trust_proxy_hops2-check)):

```bash
heroku config:set -a hwaqar-api-staging \
  HEALTH_READY_TOKEN='<generated-staging-health-ready-token>' \
  RESEND_API_KEY='<staging-resend-api-key>' \
  RESEND_FROM_EMAIL='notifications@<verified-resend-domain>' \
  RESEND_FROM_NAME='Site Notifications' \
  TURNSTILE_SECRET_KEY='<staging-turnstile-secret-key>' \
  TURNSTILE_EXPECTED_ACTION='form_submit' \
  DEMO_EMAIL_GLOBAL_DAILY_LIMIT='25' \
  ALLOW_LIVE_DELIVERY='false' \
  TRUST_PROXY_HOPS='<1-or-2-from-section-2>'
```

Verify key presence and non-secret values without printing secrets to terminal logs (`heroku config:get` accepts only one key per call, so filter the key list instead):

```bash
heroku config -a hwaqar-api-staging | awk -F: '{print $1}' | sort
heroku config -a hwaqar-api-staging | grep -E '^(NODE_ENV|APP_ENV|ALLOW_LIVE_DELIVERY|DATABASE_SSL|TRUST_PROXY_HOPS|RESEND_FROM_EMAIL|RESEND_FROM_NAME|TURNSTILE_EXPECTED_ACTION|DEMO_EMAIL_GLOBAL_DAILY_LIMIT):'
```

Confirm:
- `NODE_ENV=production`, `APP_ENV=staging`, `ALLOW_LIVE_DELIVERY=false`, `DATABASE_SSL=require`.
- `HEALTH_READY_TOKEN`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL`, `TURNSTILE_SECRET_KEY`, `ADMIN_API_KEY`, `IP_HASH_SALT`, `DATABASE_URL`, and `DATABASE_URL_UNPOOLED` are all present.
- `EXTRA_ALLOWED_ORIGINS` is **unset** (forbidden outside local dev/test).
- Keep `SECRETS_ENCRYPTION_KEY` and `SECRETS_ENCRYPTION_KEY_VERSION` set until Step 1.7 passes.

### Step 1.2: Mandatory Pre-Drop Staging Backup / Snapshot + Tested Restore Verification

> **Neon Free Plan Note (`staging` is a child branch):** `staging` (`br-wandering-waterfall-blik1abu`) is currently a child branch (`init_source: "parent-data"`). Neon Free caps projects at **1 manual snapshot total** and restricts manual snapshots to **root branches** unless child-branch snapshots are enabled.
> - **If on Neon Launch (with child-branch snapshots enabled):** use **Method A (Neon Snapshot)** below and delete the staging snapshot before Phase 2 if quota-constrained.
> - **If on Neon Free (or if `neon snapshots create` rejects child branch `staging`):** use **Method B (`pg_dump --format=custom` + verified `pg_restore` into a temporary branch)** below.

#### Method A — Neon Snapshot (Recommended on Neon Launch)

1. Create the snapshot and capture its exact `snap-...` ID:

   ```bash
   neon snapshots create \
     --project-id spring-boat-33422817 \
     --branch br-wandering-waterfall-blik1abu \
     --name pre-step2-staging-v1

   # Confirm the exact snapshot ID (`snap-...`) printed above or via:
   neon snapshots list --project-id spring-boat-33422817
   ```

2. **Mandatory Tested Restore (complete BEFORE running `DROP`):** restore using the exact `snap-...` ID into a temporary verification branch (un-finalized; leaves `staging` untouched):

   ```bash
   neon snapshots restore <staging-snap-id> \
     --project-id spring-boat-33422817 \
     --name restore-verify-staging-v1
   ```

3. Verify the restored branch contains all 7 legacy tables, `drizzle.__drizzle_migrations` (stores the SHA-256 `hash` `0f143ca8...` of `0000_mixed_tusk.sql`), and the 4 demo tenant rows:

   ```bash
   psql "$(neon connection-string restore-verify-staging-v1 \
     --project-id spring-boat-33422817 \
     --database-name neondb \
     --ssl verify-full)" \
     -v ON_ERROR_STOP=1 \
     -c "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;" \
     -c "SELECT id, hash, created_at FROM drizzle.__drizzle_migrations;" \
     -c "SELECT slug FROM public.tenants ORDER BY slug;"
   ```

   Confirm output shows all 7 legacy tables (`audit_logs`, `leads`, `niches`, `notification_deliveries`, `tenant_channels`, `tenant_domains`, `tenants`), 1 migration row (`hash` prefix `0f143ca8...`), and the 4 demo tenants (`apex`, `detail-doctor`, `dgn`, `gwerkz`).

4. Delete the temporary verification branch:

   ```bash
   neon branches delete restore-verify-staging-v1 \
     --project-id spring-boat-33422817
   ```

#### Method B — Tested `pg_dump` / `pg_restore` Fallback (For Child Branch `staging` on Neon Free)

1. Take a custom-format backup over the **direct** (unpooled) `staging` connection (note: `staging` has 0 real client/lead data; delete the local dump file after cutover completes):

   ```bash
   pg_dump --format=custom --no-owner --no-acl \
     "$(neon connection-string br-wandering-waterfall-blik1abu \
       --project-id spring-boat-33422817 \
       --database-name neondb \
       --ssl verify-full)" \
     -f pre-step2-staging-v1.dump
   ```

2. **Mandatory Tested Restore (complete BEFORE running `DROP`):** create a temporary schema-only Neon branch, drop the empty schema objects if copied, restore the dump into it, verify all 7 tables + `drizzle.__drizzle_migrations` + 4 demo tenants, then delete the temporary branch:

   ```bash
   neon branches create --project-id spring-boat-33422817 --name restore-verify-staging-v1 --parent br-wandering-waterfall-blik1abu --schema-only
   VERIFY_URI="$(neon connection-string restore-verify-staging-v1 --project-id spring-boat-33422817 --database-name neondb --ssl verify-full)"
   pg_restore --clean --if-exists --no-owner --no-acl --dbname "$VERIFY_URI" pre-step2-staging-v1.dump
   psql "$VERIFY_URI" -v ON_ERROR_STOP=1 \
     -c "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;" \
     -c "SELECT id, hash, created_at FROM drizzle.__drizzle_migrations;" \
     -c "SELECT slug FROM public.tenants ORDER BY slug;"
   neon branches delete restore-verify-staging-v1 --project-id spring-boat-33422817
   ```

### Step 1.3: Enable Maintenance Mode & Confirm Zero Real Data

```bash
heroku maintenance:on -a hwaqar-api-staging
```

Run the read-only zero-data check directly against `staging` (`br-wandering-waterfall-blik1abu`):

```bash
psql "$(neon connection-string br-wandering-waterfall-blik1abu \
  --project-id spring-boat-33422817 \
  --database-name neondb \
  --ssl verify-full)" \
  -v ON_ERROR_STOP=1 \
  -c "SELECT 'leads' AS tbl, count(*) FROM public.leads
      UNION ALL SELECT 'notification_deliveries', count(*) FROM public.notification_deliveries
      UNION ALL SELECT 'tenant_channels', count(*) FROM public.tenant_channels
      UNION ALL SELECT 'tenants', count(*) FROM public.tenants;" \
  -c "SELECT slug FROM public.tenants ORDER BY slug;"
```

Confirm `leads = 0`, `notification_deliveries = 0`, `tenant_channels = 0`, and only the 4 demo tenants exist. **Abort** and run `heroku maintenance:off -a hwaqar-api-staging` if any unexpected client or lead data appears.

### Step 1.4: Drop Legacy `v1` Schema Objects Cleanly

Execute this idempotent transaction over the **direct** (unpooled) `staging` connection. It drops only the 7 legacy tables, 9 legacy enums, and `drizzle.__drizzle_migrations`, leaving the `public` schema, ownership, and grants intact:

```bash
psql "$(neon connection-string br-wandering-waterfall-blik1abu \
  --project-id spring-boat-33422817 \
  --database-name neondb \
  --ssl verify-full)" \
  -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;

DROP TABLE IF EXISTS public.notification_deliveries;
DROP TABLE IF EXISTS public.leads;
DROP TABLE IF EXISTS public.audit_logs;
DROP TABLE IF EXISTS public.tenant_channels;
DROP TABLE IF EXISTS public.tenant_domains;
DROP TABLE IF EXISTS public.tenants;
DROP TABLE IF EXISTS public.niches;

DROP TYPE IF EXISTS public.audit_actor_type;
DROP TYPE IF EXISTS public.channel_environment;
DROP TYPE IF EXISTS public.channel_provider;
DROP TYPE IF EXISTS public.delivery_status;
DROP TYPE IF EXISTS public.domain_kind;
DROP TYPE IF EXISTS public.domain_status;
DROP TYPE IF EXISTS public.lead_status;
DROP TYPE IF EXISTS public.routing_mode;
DROP TYPE IF EXISTS public.tenant_lifecycle;

DROP TABLE IF EXISTS drizzle.__drizzle_migrations;

COMMIT;
SQL
```

Verify zero legacy tables or enums remain:

```bash
psql "$(neon connection-string br-wandering-waterfall-blik1abu \
  --project-id spring-boat-33422817 \
  --database-name neondb \
  --ssl verify-full)" \
  -v ON_ERROR_STOP=1 \
  -c "SELECT tablename FROM pg_tables WHERE schemaname = 'public';" \
  -c "SELECT typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' AND t.typtype = 'e';"
```

Both queries must return `0 rows`.

### Step 1.5: Deploy Step 2 to Staging & Verify Release Phase

`hwaqar-backend` has `auto_deploy: false`. Trigger a manual deploy of the Step 2 commit to `hwaqar-api-staging` (via Heroku Dashboard → `hwaqar-api-staging` → **Deploy** → **Manual deploy**, or `git push heroku-staging <branch>:main`).

Heroku runs `release: npm run release` (`node dist/db/migrate.js`), which applies `drizzle/0000_spotty_amphibian.sql` over `DATABASE_URL_UNPOOLED`, then swaps in `web: npm start`.

If the release phase fails, **stop immediately** and follow [Section 7 (Failure Recovery)](#7-failure-recovery-what-if-the-release-phase-fails-after-tables-are-dropped).

Verify release, dyno state, and schema:

```bash
heroku releases -a hwaqar-api-staging -n 5
heroku releases:output -a hwaqar-api-staging
heroku ps -a hwaqar-api-staging
heroku logs -a hwaqar-api-staging -n 50
```

Confirm:
- Release output logs `[db:migrate] Migrations applied successfully`.
- `web.1` is `up` and logs `Multi-site backend listening` (no env validation or TLS errors).
- All 5 Step 2 tables exist (`notification_outbox`, `site_origins`, `sites`, `submissions`, `test_recipients`) and zero Postgres enums exist:

```bash
psql "$(neon connection-string br-wandering-waterfall-blik1abu \
  --project-id spring-boat-33422817 \
  --database-name neondb \
  --ssl verify-full)" \
  -v ON_ERROR_STOP=1 \
  -c "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;" \
  -c "SELECT count(*) AS applied_migrations FROM drizzle.__drizzle_migrations;"
```

### Step 1.6: Seed Demo Sites & Single Demo Recipient (`DEMO_RECIPIENT_EMAIL`)

Run the idempotent Step 2 seed script via a one-off dyno, passing `DEMO_RECIPIENT_EMAIL` via `-e` in the one-off dyno's environment (rather than the dyno command string) so no personal email address is ever committed to git, stored permanently in config vars, or recorded in Heroku runtime logs (which log only `node dist/db/seed.js`):

```bash
heroku run -a hwaqar-api-staging \
  -e "DEMO_RECIPIENT_EMAIL=<internal-demo-email>" -- node dist/db/seed.js
```

*(Tip: set `read -r DEMO_EMAIL` in your shell or prefix with a space when `HISTCONTROL=ignorespace` is enabled to keep the address out of local shell history.)*

This seeds the 4 demo sites (`apex`, `detail-doctor`, `dgn`, `gwerkz` in `mode = 'demo'`), their 4 `https://*.v3.cardetailing.hwaqar.me` `site_origins`, and 1 active `test_recipients` allowlist row per site pointing to `<internal-demo-email>`.

### Step 1.7: Disable Maintenance Mode, Run Staging Smoke Tests & Clean Up Legacy Keys

Reopen staging traffic:

```bash
heroku maintenance:off -a hwaqar-api-staging
```

Run end-to-end verification against `https://staging.hwaqar.dev`:

1. **Liveness (`GET /health` — 0 DB, 0 CORS, `Cache-Control: no-store`):**
   ```bash
   curl -i -H 'Origin: https://demo.v3.cardetailing.hwaqar.me' \
     https://staging.hwaqar.dev/health
   ```
   Expect: `200`, `Cache-Control: no-store`, **no** `Access-Control-Allow-Origin` header, body `{"ok":true,"status":"ok"}`.

2. **Readiness (`GET /health/ready` — Bearer `HEALTH_READY_TOKEN`):**
   ```bash
   # Unauthenticated -> 401
   curl -s -w '\nHTTP %{http_code}\n' https://staging.hwaqar.dev/health/ready

   # Authenticated -> 200
   curl -i -H "Authorization: Bearer ${STAGING_HEALTH_READY_TOKEN}" \
     https://staging.hwaqar.dev/health/ready
   ```
   Expect: `401 {"ok":false,"message":"..."}` without token; `200`, `Cache-Control: no-store`, `{"ok":true,"status":"ready","db":"ok"}` with token.

3. **Minimal Admin (`GET /v1/admin/sites` — verify seeded demo sites & recipient count):**
   ```bash
   curl -s -H "Authorization: Bearer ${STAGING_ADMIN_API_KEY}" \
     https://staging.hwaqar.dev/v1/admin/sites
   ```
   Expect: `200` with `apex`, `detail-doctor`, `dgn`, `gwerkz` all in `mode: "demo"` and `activeTestRecipientCount: 1`.

4. **CORS & Origin Binding Isolation:**
   ```bash
   # Registered demo origin on /v1/forms/* -> ACAO allowed
   curl -i -X OPTIONS \
     -H 'Origin: https://demo.v3.cardetailing.hwaqar.me' \
     -H 'Access-Control-Request-Method: POST' \
     -H 'Access-Control-Request-Headers: Content-Type, Idempotency-Key' \
     https://staging.hwaqar.dev/v1/forms/apex/submissions

   # Unregistered origin on /v1/forms/* -> NO Access-Control-Allow-Origin
   curl -i -X OPTIONS \
     -H 'Origin: https://unregistered.example' \
     -H 'Access-Control-Request-Method: POST' \
     https://staging.hwaqar.dev/v1/forms/apex/submissions

   # Missing Origin or cross-site Origin mismatch -> 403 { ok: false, message }
   curl -s -w '\nHTTP %{http_code}\n' -X POST \
     -H 'Content-Type: application/json' \
     -H 'Origin: https://detail-doctor.v3.cardetailing.hwaqar.me' \
     -H 'Idempotency-Key: smoke-mismatch-0001' \
     -d '{}' \
     https://staging.hwaqar.dev/v1/forms/apex/submissions

   # Site origin on /v1/admin/* -> NO Access-Control-Allow-Origin (route-split CORS)
   curl -i -X OPTIONS \
     -H 'Origin: https://demo.v3.cardetailing.hwaqar.me' \
     -H 'Access-Control-Request-Method: GET' \
     https://staging.hwaqar.dev/v1/admin/sites
   ```

5. **End-to-End Demo Form Submission, Turnstile & Resend Containment:**
   - Submit a real test form from a staging `v3` demo frontend (with a genuine Cloudflare Turnstile token for `action="form_submit"` and an `Idempotency-Key` of 8–128 chars) to `https://staging.hwaqar.dev/v1/forms/apex/submissions`.
   - Confirm:
     - Response returns bare `referenceId` (`APX-YYYY-XXXX`, no leading `#`).
     - Replaying the identical `Idempotency-Key` + payload returns `200` with the same `referenceId` without re-verifying Turnstile or sending a second email.
     - Resend delivers the demo notification **only** to `<internal-demo-email>` (never any external address).
     - `GET https://staging.hwaqar.dev/v1/admin/outbox/dead-letter` (with `Bearer ${STAGING_ADMIN_API_KEY}`) reports `0` dead-letter rows.
     - `heroku config:get ALLOW_LIVE_DELIVERY -a hwaqar-api-staging` is still `false`.
     - `heroku logs -a hwaqar-api-staging -n 100` shows zero unhandled errors and zero secret leaks.

6. **Unset Retired Legacy `v1` Config Vars (Only After All Staging Checks Pass):**
   Check `heroku config -a hwaqar-api-staging | awk -F: '{print $1}' | sort` and unset `SECRETS_ENCRYPTION_KEY`, `SECRETS_ENCRYPTION_KEY_VERSION`, and any other legacy `v1` vars if present (`SECRETS_ENCRYPTION_PREVIOUS_KEYS`, `DISCORD_SANDBOX_WEBHOOK_URL`, `DISCORD_INTERNAL_AUDIT_WEBHOOK_URL`, `RATE_LIMIT_LEADS_MAX`):
   ```bash
   heroku config:unset SECRETS_ENCRYPTION_KEY SECRETS_ENCRYPTION_KEY_VERSION -a hwaqar-api-staging
   ```
   *(If still on Neon Free and you created a staging snapshot in Step 1.2, delete `<staging-snap-id>` via `neon snapshots delete <staging-snap-id> --project-id spring-boat-33422817` before Phase 2 so Neon Free's 1-snapshot slot is free for `production`.)*

---

## 6. Phase 2 — Production Cutover (`hwaqar-api-prod` / Neon `br-bold-sun-blr6slxd`)

### Hard Gate — Do Not Proceed Until ALL Are Checked

- [ ] **Phase 1 (Staging)** passed 100% of Step 1.1–1.7 checks with zero dead-letter rows and confirmed Resend delivery to `<internal-demo-email>`.
- [ ] **Section 2 proxy audit** is verified for `api.hwaqar.dev` (and `hwaqar.dev`) and the direct `hwaqar-api-prod-785ac3fbd420.herokuapp.com` bypass risk is addressed.
- [ ] **Section 3 demo cutover plan** is ready (Path A frontend builds verified on staging and ready to release, or Path B temporary browser-only demo mode already live on all 4 `v3` sites).

### Step 2.1: Set Production Step 2 Heroku Config Vars BEFORE Deploy

Generate a **brand-new production-unique** `HEALTH_READY_TOKEN` (never reuse staging secrets in production):

```bash
openssl rand -base64 36
```

Set all required production config vars **before** deploying (`ALLOW_LIVE_DELIVERY=true` is allowed **only** on `hwaqar-api-prod` where `NODE_ENV=production` and `APP_ENV=production`):

```bash
heroku config:set -a hwaqar-api-prod \
  HEALTH_READY_TOKEN='<generated-prod-health-ready-token>' \
  RESEND_API_KEY='<prod-resend-api-key>' \
  RESEND_FROM_EMAIL='notifications@<verified-resend-domain>' \
  RESEND_FROM_NAME='Site Notifications' \
  TURNSTILE_SECRET_KEY='<prod-turnstile-secret-key>' \
  TURNSTILE_EXPECTED_ACTION='form_submit' \
  DEMO_EMAIL_GLOBAL_DAILY_LIMIT='25' \
  ALLOW_LIVE_DELIVERY='true' \
  TRUST_PROXY_HOPS='<1-or-2-from-section-2>'
```

Verify key presence and non-secret values without printing secrets (`heroku config:get` accepts only one key per call):

```bash
heroku config -a hwaqar-api-prod | awk -F: '{print $1}' | sort
heroku config -a hwaqar-api-prod | grep -E '^(NODE_ENV|APP_ENV|ALLOW_LIVE_DELIVERY|DATABASE_SSL|TRUST_PROXY_HOPS|RESEND_FROM_EMAIL|RESEND_FROM_NAME|TURNSTILE_EXPECTED_ACTION|DEMO_EMAIL_GLOBAL_DAILY_LIMIT):'
```

Confirm `NODE_ENV=production`, `APP_ENV=production`, `ALLOW_LIVE_DELIVERY=true`, `DATABASE_SSL=require`, `EXTRA_ALLOWED_ORIGINS` is unset, and `SECRETS_ENCRYPTION_KEY` / `SECRETS_ENCRYPTION_KEY_VERSION` remain set until Step 2.7 passes.

### Step 2.2: Mandatory Pre-Drop Production Neon Snapshot + Tested Restore Verification

Create a snapshot of root branch `production` (`br-bold-sun-blr6slxd`) and record its exact `snap-...` ID (note: on Neon Free, confirm 0 other snapshots exist and fewer than 3 root branches exist before restoring):

```bash
neon snapshots create \
  --project-id spring-boat-33422817 \
  --branch br-bold-sun-blr6slxd \
  --name pre-step2-prod-v1

# Record the exact snapshot ID (`snap-...`) printed above or via:
neon snapshots list --project-id spring-boat-33422817
```

**Mandatory Tested Restore (complete BEFORE running `DROP`):**

1. Restore the snapshot using its exact `snap-...` ID into a temporary verification branch (un-finalized; leaves `production` untouched):

   ```bash
   neon snapshots restore <prod-snap-id> \
     --project-id spring-boat-33422817 \
     --name restore-verify-prod-v1
   ```

2. Verify the restored snapshot contains all 7 legacy tables, `drizzle.__drizzle_migrations` (`hash` prefix `0f143ca8...`), and the 4 demo tenants:

   ```bash
   psql "$(neon connection-string restore-verify-prod-v1 \
     --project-id spring-boat-33422817 \
     --database-name neondb \
     --ssl verify-full)" \
     -v ON_ERROR_STOP=1 \
     -c "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;" \
     -c "SELECT id, hash, created_at FROM drizzle.__drizzle_migrations;" \
     -c "SELECT slug FROM public.tenants ORDER BY slug;"
   ```

3. Delete the temporary verification branch:

   ```bash
   neon branches delete restore-verify-prod-v1 \
     --project-id spring-boat-33422817
   ```

### Step 2.3: Enable Maintenance Mode & Final Zero-Data Re-Check

```bash
heroku maintenance:on -a hwaqar-api-prod
```

Re-run the read-only zero-data check directly against `production` (`br-bold-sun-blr6slxd`):

```bash
psql "$(neon connection-string br-bold-sun-blr6slxd \
  --project-id spring-boat-33422817 \
  --database-name neondb \
  --ssl verify-full)" \
  -v ON_ERROR_STOP=1 \
  -c "SELECT 'leads' AS tbl, count(*) FROM public.leads
      UNION ALL SELECT 'notification_deliveries', count(*) FROM public.notification_deliveries
      UNION ALL SELECT 'tenant_channels', count(*) FROM public.tenant_channels
      UNION ALL SELECT 'tenants', count(*) FROM public.tenants;" \
  -c "SELECT slug FROM public.tenants ORDER BY slug;"
```

Abort and run `heroku maintenance:off -a hwaqar-api-prod` immediately if any unexpected client or lead row exists.

### Step 2.4: Drop Legacy `v1` Schema Objects on Production

Run the exact idempotent drop transaction over the **direct** `production` connection:

```bash
psql "$(neon connection-string br-bold-sun-blr6slxd \
  --project-id spring-boat-33422817 \
  --database-name neondb \
  --ssl verify-full)" \
  -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;

DROP TABLE IF EXISTS public.notification_deliveries;
DROP TABLE IF EXISTS public.leads;
DROP TABLE IF EXISTS public.audit_logs;
DROP TABLE IF EXISTS public.tenant_channels;
DROP TABLE IF EXISTS public.tenant_domains;
DROP TABLE IF EXISTS public.tenants;
DROP TABLE IF EXISTS public.niches;

DROP TYPE IF EXISTS public.audit_actor_type;
DROP TYPE IF EXISTS public.channel_environment;
DROP TYPE IF EXISTS public.channel_provider;
DROP TYPE IF EXISTS public.delivery_status;
DROP TYPE IF EXISTS public.domain_kind;
DROP TYPE IF EXISTS public.domain_status;
DROP TYPE IF EXISTS public.lead_status;
DROP TYPE IF EXISTS public.routing_mode;
DROP TYPE IF EXISTS public.tenant_lifecycle;

DROP TABLE IF EXISTS drizzle.__drizzle_migrations;

COMMIT;
SQL
```

Verify zero legacy tables or enums remain (`0 rows` for both queries).

### Step 2.5: Promote / Deploy Step 2 to Production & Verify Release Phase

Promote the exact staging-verified slug through the `hwaqar-backend` pipeline (preferred — runs production's `release: npm run release` against production's `DATABASE_URL_UNPOOLED` using production config vars):

```bash
heroku pipelines:promote -a hwaqar-api-staging
```

*(Alternatively, trigger a manual deploy of the verified commit to `hwaqar-api-prod` via the Heroku Dashboard.)*

If the release phase fails, **stop immediately** and follow [Section 7 (Failure Recovery)](#7-failure-recovery-what-if-the-release-phase-fails-after-tables-are-dropped).

Verify release, dyno state, and schema:

```bash
heroku releases -a hwaqar-api-prod -n 5
heroku releases:output -a hwaqar-api-prod
heroku ps -a hwaqar-api-prod
heroku logs -a hwaqar-api-prod -n 50
```

Confirm `[db:migrate] Migrations applied successfully`, `web.1: up`, `Multi-site backend listening`, and all 5 Step 2 tables present on `br-bold-sun-blr6slxd`.

### Step 2.6: Seed Production Demo Sites & Single Demo Recipient

```bash
heroku run -a hwaqar-api-prod \
  -e "DEMO_RECIPIENT_EMAIL=<internal-demo-email>" -- node dist/db/seed.js
```

### Step 2.7: Disable Maintenance Mode, Verify Production & Unset Legacy Keys

Reopen production traffic:

```bash
heroku maintenance:off -a hwaqar-api-prod
```

Immediately verify production endpoints:

```bash
# 1. Public liveness (200, Cache-Control: no-store, 0 CORS)
curl -i -H 'Origin: https://demo.v3.cardetailing.hwaqar.me' \
  https://api.hwaqar.dev/health

# 2. Authenticated readiness (200 { ok: true, status: "ready", db: "ok" })
curl -i -H "Authorization: Bearer ${PROD_HEALTH_READY_TOKEN}" \
  https://api.hwaqar.dev/health/ready

# 3. Admin sites listing (4 demo sites, mode: "demo", activeTestRecipientCount: 1)
curl -s -H "Authorization: Bearer ${PROD_ADMIN_API_KEY}" \
  https://api.hwaqar.dev/v1/admin/sites

# 4. Dead-letter outbox empty
curl -s -H "Authorization: Bearer ${PROD_ADMIN_API_KEY}" \
  https://api.hwaqar.dev/v1/admin/outbox/dead-letter
```

Then:
1. If using **Path A** ([Section 3](#3-plan-for-the-4-v3-car-detailing-demos-preventing-breakage)), release the 4 updated `v3` frontend production builds pointing to `https://api.hwaqar.dev/v1/forms/:siteSlug/submissions` and execute one live demo form test confirming bare `referenceId`, replay idempotency, and demo email delivery **only** to `<internal-demo-email>`.
2. Check `heroku logs -a hwaqar-api-prod -n 100` for zero errors and zero secret leaks.
3. Once production is verified healthy and the rollback window is closed, unset retired legacy `v1` config vars (also check for `SECRETS_ENCRYPTION_PREVIOUS_KEYS`, `DISCORD_SANDBOX_WEBHOOK_URL`, `DISCORD_INTERNAL_AUDIT_WEBHOOK_URL`, and `RATE_LIMIT_LEADS_MAX` if present):

```bash
heroku config:unset SECRETS_ENCRYPTION_KEY SECRETS_ENCRYPTION_KEY_VERSION -a hwaqar-api-prod
```

---

## 7. Failure Recovery: What If the Release Phase Fails After Tables Are Dropped?

### What Actually Happens on Heroku

When `release: npm run release` (`node dist/db/migrate.js`) exits non-zero, **Heroku aborts the release and leaves the previous `v7` slug active.** Meanwhile, the legacy `v1` tables have already been dropped from the Neon branch.

> **CRITICAL:** Keep `heroku maintenance:on -a <app>` enabled throughout triage and recovery. Do **not** turn maintenance mode off until either Option 1 or Option 2 completes and is verified.

### Immediate Triage (First 60 Seconds)

```bash
# Confirm maintenance mode is still ON
heroku maintenance -a <app>

# Inspect release status and exact failure output
heroku releases -a <app> -n 5
heroku releases:output -a <app>
heroku logs -a <app> --dyno release -n 100
```

### Option 1 — Forward Fix (Preferred for Config or Transient Failures)

Use Option 1 when the failure is an obvious, fast-to-fix issue (for example: `DATABASE_URL_UNPOOLED` accidentally pointed at `-pooler`, a transient Neon cold-start timeout, or a missing/weak Step 2 secret crashing `web` startup):

> **CRITICAL TRAP — `heroku config:set` While `v1` Slug Is Active Resurrects Legacy Tables!**
> Archived `v1` (`262f869a`) has `Procfile` `release: npm run release` → `node dist/db/migrate.js && node dist/db/seed.js` (`0000_mixed_tusk.sql`). When Step 2's `release` phase fails, Heroku keeps the **`v1` slug active**. Running `heroku config:set` while `v1` is still active immediately triggers a new Heroku release on the `v1` slug — **re-creating all 7 legacy tables, 9 legacy PG enums, `0000_mixed_tusk`, and `v1` seed rows!** Deploying Step 2 without re-dropping them would apply `0000_spotty_amphibian` *on top* of the resurrected `v1` schema (leaving 12 tables and 9 orphaned enums).

1. Fix the root cause (e.g. correct `DATABASE_URL_UNPOOLED` or missing/invalid config var via `heroku config:set -a <app> ...`).
2. **If you ran `heroku config:set` while the `v1` slug was still active, MUST re-run the idempotent `DROP` transaction from Step 1.4 (staging) or Step 2.4 (production)** and verify `0 rows` for both tables and enums in `public` before re-deploying Step 2!
3. Re-trigger the Step 2 deploy (or `heroku pipelines:promote` for production) so `release: npm run release` runs Step 2's `node dist/db/migrate.js` cleanly onto the empty database.
4. Confirm `heroku releases:output -a <app>` prints `[db:migrate] Migrations applied successfully`, all 5 `REQUIRED_TABLES` exist in Neon (with 0 legacy tables/enums), and `heroku ps -a <app>` shows `web.1: up`.
5. Run the demo seed (`heroku run -a <app> -e "DEMO_RECIPIENT_EMAIL=<internal-demo-email>" -- node dist/db/seed.js`), turn `heroku maintenance:off -a <app>`, and run the full smoke tests.

### Option 2 — Full Rollback to Legacy `v1` via Pre-Drop Snapshot

Use Option 2 if the Step 2 migration or runtime has a blocking defect and you need to restore `v1` immediately.

Target identifiers:
- **Staging:** `<app>=hwaqar-api-staging`, `<branch-id>=br-wandering-waterfall-blik1abu`, `<snap-id>=<staging-snap-id>` (or `pre-step2-staging-v1.dump` if Method B was used), `<env>=staging`
- **Production:** `<app>=hwaqar-api-prod`, `<branch-id>=br-bold-sun-blr6slxd`, `<snap-id>=<prod-snap-id>`, `<env>=prod`

1. Confirm `heroku maintenance:on -a <app>` is still active.
2. Restore the verified pre-drop snapshot onto a preview branch targeting the original branch using its exact `snap-...` ID, and record the **restored branch ID (`br-...`)** printed by the CLI:

   ```bash
   neon snapshots restore <snap-id> \
     --project-id spring-boat-33422817 \
     --target-branch <branch-id> \
     --name <env>-rollback-preview
   ```

   *(If staging used Method B `pg_dump`, instead run `pg_restore --clean --if-exists --no-owner --no-acl --dbname "$(neon connection-string br-wandering-waterfall-blik1abu --project-id spring-boat-33422817 --database-name neondb --ssl verify-full)" pre-step2-staging-v1.dump` and jump to Step 5.)*

3. Verify the preview branch contains all 7 legacy `v1` tables, `drizzle.__drizzle_migrations` (`hash` prefix `0f143ca8...`), and the 4 demo tenants:

   ```bash
   psql "$(neon connection-string <restored-branch-id> \
     --project-id spring-boat-33422817 \
     --database-name neondb \
     --ssl verify-full)" \
     -v ON_ERROR_STOP=1 \
     -c "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename;" \
     -c "SELECT id, hash FROM drizzle.__drizzle_migrations;" \
     -c "SELECT slug FROM public.tenants ORDER BY slug;"
   ```

4. Finalize the snapshot restore by passing the exact **`<restored-branch-id>` (`br-...`)** printed in Step 2 — Neon moves the original branch's compute endpoint (`ep-soft-voice-blkkdnup` or `ep-ancient-breeze-bli3cbuu`) onto the restored branch so Heroku's existing `DATABASE_URL` and `DATABASE_URL_UNPOOLED` work immediately without rotating connection strings:

   ```bash
   neon snapshots finalize <restored-branch-id> \
     --project-id spring-boat-33422817 \
     --name <env>-failed-step2
   ```

5. Inspect Heroku's release history (`heroku releases -a <app> -n 10`):
   - Note that Step 1.1 / Step 2.1 `heroku config:set` created a new release (`v8`, or higher if `TRUST_PROXY_HOPS` was changed) still running the `v1` (`262f869a`) slug.
   - If Step 2's `release` phase failed, that pre-deploy `v1` release (`v8` / `v7`) is already active.
   - If Step 2's `release` phase succeeded and a newer Step 2 release became active (e.g. `web` boot failed post-migration), explicitly roll back to the **last healthy pre-Step-2 `v1` release** shown in `heroku releases` (note: `heroku rollback` restores **both** slug and config vars from that release, so rolling back to `v8` preserves your Step 2 config vars while rolling back to `v7` also reverts config vars to pre-cutover state):

     ```bash
     heroku rollback <last-healthy-v1-release> -a <app>
     ```

   *(Because `SECRETS_ENCRYPTION_KEY` and `SECRETS_ENCRYPTION_KEY_VERSION` were preserved during the cutover window, `v1` starts cleanly.)*

6. Confirm `heroku ps -a <app>` shows `web.1: up`, disable maintenance mode (`heroku maintenance:off -a <app>`), and verify legacy `GET /health` returns `200`.
7. Once root-cause investigation is complete, delete the preserved `<env>-failed-step2` branch via `neon branches delete <env>-failed-step2 --project-id spring-boat-33422817`.

---

## 8. Post-Cutover Neon & Ops Hygiene (Mandatory Before Client #1)

Complete these items before onboarding the first live paying client:

1. **Recreate `staging` as `--schema-only` from `production`:**
   - `staging` (`br-wandering-waterfall-blik1abu`) currently has `init_source: "parent-data"`. Before any real client submissions exist in `production`, replace it with a schema-only branch so production PII is never cloned into staging:
     ```bash
     # 1. Create a fresh schema-only branch from production
     neon branches create \
       --project-id spring-boat-33422817 \
       --name staging-schema-only \
       --parent production \
       --schema-only

     # 2. Fetch the new pooled & direct connection strings (--ssl verify-full) and update hwaqar-api-staging:
     #    DATABASE_URL          = neon connection-string staging-schema-only --project-id spring-boat-33422817 --database-name neondb --pooled --ssl verify-full
     #    DATABASE_URL_UNPOOLED = neon connection-string staging-schema-only --project-id spring-boat-33422817 --database-name neondb --ssl verify-full
     # 3. Seed demo fixtures on staging, verify GET https://staging.hwaqar.dev/health/ready
     # 4. Delete old staging branch (`br-wandering-waterfall-blik1abu`) and rename `staging-schema-only` -> `staging`
     ```
2. **Upgrade Neon to Launch & Enable `protected: true` on `production`:**
   - Upgrade Neon Free → **Launch** (`$0` base, pay-as-you-go) to remove the Free plan's 100 CU-hr/mo hard compute suspension cliff.
   - Enable branch protection (`protected: true`) on `production` (`br-bold-sun-blr6slxd`) so production cannot be accidentally deleted or reset.
3. **Update UptimeRobot to `GET /health` ONLY:**
   - Point UptimeRobot monitors strictly at `GET https://api.hwaqar.dev/health` (0 DB queries, 0 Neon compute wakes, 0 CORS).
   - Reserve authenticated `GET https://api.hwaqar.dev/health/ready` (`Bearer <HEALTH_READY_TOKEN>`) for deploy checks and infrequent ops probes (never 1–5 minute intervals that defeat Neon scale-to-zero).
4. **Snapshot & Dump Cleanup / Pre-Client #1 Operations Gate:**
   - After Step 2 runs cleanly in both staging and production for a 7-day bake period, delete any temporary `pre-step2-*-v1` snapshots (by `snap-...` ID) and securely remove any local `pre-step2-staging-v1.dump` file created under Method B.
   - Complete the remaining gates in [docs/architecture-plan.md](architecture-plan.md): Sentry `5xx`/pool alerting, PII-free dead-letter alerts, scheduled daily `age`-encrypted `pg_dump` over `DATABASE_URL_UNPOOLED` with a tested PG 18 restore, and direct `tel:`/`mailto:`/`wa.me` fallback CTAs on all client forms.
