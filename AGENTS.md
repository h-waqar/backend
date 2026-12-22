# Repository Guidelines (`h-waqar/backend`)

## Architecture & Directory Conventions
This service is a **multi-tenant Lead Capture API** (Fastify v5, TypeScript ESM, Drizzle ORM, External Neon Postgres, Heroku) organized around **niches and tenants**:

- `src/niches/<niche>/` — vertical-specific config (`index.ts`), Zod schemas (`schema.ts`), Discord embed formatters (`discord.ts`), and `tenants/<slug>.ts` definitions.
- `src/niches/_template/` — blueprint to copy when adding a new vertical (e.g., roofing, dental, HVAC).
- `src/niches/registry.ts` — single source of truth linking niches, host-to-niche mappings, payload profiles, and seed tenants.
- `src/routes/`, `src/services/`, `src/db/`, `src/lib/` — shared HTTP, ingestion, notification, database, and security plumbing.

## Non-Negotiable Safety Rules
1. **Pre-Sale Sandbox Invariant (DB + Code):** All newly seeded or created tenants MUST start in `lifecycle_stage IN ('demo', 'prospect')` and `routing_mode = 'sandbox'`. Postgres `CHECK` constraints enforce `routing_mode = 'live'` only when `lifecycle_stage = 'active'` and attributed, and `notification-dispatcher.ts` requires `lead.routingModeAtCapture === 'live'`, `tenant.routingMode === 'live'`, `tenant.lifecycleStage === 'active'`, AND `ALLOW_LIVE_DELIVERY === true`.
2. **Encrypted Write-Only Channel Secrets:** Store webhook/destination credentials ONLY in `tenant_channels` encrypted with per-environment AES-256-GCM (`SECRETS_ENCRYPTION_KEY` differs between `production` and `staging`/`dev` so Neon branch clones cannot decrypt live prod webhooks). Never return ciphertext or raw tokens from Admin APIs.
3. **Error Contract (`apex` compatibility):** Every `4xx`/`5xx` response MUST return `{ "ok": false, "message": "<human-readable string>" }`. Never expose raw stack traces or Fastify default error bodies without `ok: false` and `message`.
4. **Bare Reference IDs:** Always return reference IDs without a leading `#` (e.g., `GW-2026-4K9M`).
5. **No Secrets in Git or Logs:** Never commit `.env`, `.env.local`, `.neon`, encryption keys, or raw Discord webhook tokens.
6. **Neon Pooled vs. Direct URLs:** Use `DATABASE_URL` (`-pooler`) for runtime queries and `DATABASE_URL_UNPOOLED` (direct) for Drizzle migrations (`src/db/migrate.ts` / `drizzle-kit`).

## Onboarding New Clients or Niches
- **New tenant in an existing niche:** Add `src/niches/<niche>/tenants/<slug>.ts` and register it in `src/niches/<niche>/index.ts` (or create it dynamically via `POST /v1/admin/tenants` using `<niche>.generic`).
- **New niche:** Copy `src/niches/_template/` to `src/niches/<niche>/` and register it in `src/niches/registry.ts`.

## Verification Commands
```bash
npm run typecheck
npm run lint
npm run format:check
npm run build
npm run db:migrate && npm run db:seed
npm test
```

## Git Workflow
Never commit feature changes directly to `main`. Use semantic branches (`feat/*`, `fix/*`, `chore/*`), Conventional Commits, and squash-merge PRs.
