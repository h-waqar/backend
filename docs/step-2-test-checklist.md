# Step 2 Security & Reliability Test Checklist

Captured from the archived legacy test suite (`archive/lead-capture-v1`: `tests/integration/{security,leads,admin}.test.ts` and `tests/niches/car-detailing/{crypto,discord,payloads}.test.ts`) **before deletion**, adapted for Step 2 (`src/modules/forms/`, Resend email, and the 5-table schema).

## 1. Origin Binding & Route-Split CORS
- [x] **Mandatory `Origin` on public form writes:** Missing or empty `Origin` returns `403 { ok: false, message }` (closes legacy `cors.ts:53,80` bypass).
- [x] **Cross-site Origin spoofing blocked:** Verified `Origin` belonging to Site A submitting for Site B's `siteSlug` returns `403` (never accepts or inserts).
- [x] **Unregistered Origin blocked:** Preflight (`OPTIONS`) and `POST` from an unknown origin do NOT receive `Access-Control-Allow-Origin` and are rejected.
- [x] **Route-split CORS:** Registered `site_origins` are allowed on `/v1/forms/*` (`credentials: false`), **never** on `/v1/admin/*`; `/v1/admin/*` allows only explicit `ADMIN_ALLOWED_ORIGINS` (`credentials: false`, Bearer header auth only — no cookies).
- [x] **Health route isolation preserved:** `GET`/`OPTIONS /health` and `/health/ready` never invoke CORS or touch Postgres on `Origin` headers.
- [x] **CORS preserved on errors:** `400`, `403`, `413`, and `429` responses on valid `site_origins` preserve `Access-Control-Allow-Origin` so browser UIs can read `json.message`.
- [x] **Pre-`Origin` enumeration blocked:** Authorize the mandatory `Origin` against `site_origins` **before** matching `:siteSlug` or revealing site existence/mode; unknown slugs and Origin/slug mismatches return an indistinguishable `403 { ok: false, message }`.
- [x] **`EXTRA_ALLOWED_ORIGINS` restricted:** Honored ONLY in local `development`/`test` (never bypasses `site_origins` in staging/production).

## 2. Anti-Bot: Honeypot, Turnstile & Rate Limiting
- [x] **Silent honeypot drop:** Non-empty honeypot field returns `200 { ok: true, referenceId }` (plausible bare ID), writes **0** `submissions` rows, writes **0** `notification_outbox` rows, and sends **0** emails.
- [x] **Turnstile verification (fail-closed):** Invalid/missing Turnstile token returns `400`/`403`; `siteverify` timeout/5xx fails closed with `503 { ok: false, message }`. Verify `res.hostname === verifiedOrigin.hostname`, `res.action`, and bounded `challenge_ts`.
- [x] **Per-IP rate limiting (`429`):** Exceeding the per-window cap returns `429 { ok: false, message }` and respects `TRUST_PROXY_HOPS`.
- [x] **Payload & content-type guards:** Malformed JSON (`400`), non-JSON `Content-Type` (`415`), and payloads `> 32 KB` (`413`) all return `{ ok: false, message }`.

## 3. Duplicate Submissions & Idempotency
- [x] **Idempotency key replay (`200 OK`):** Retrying with the same `(site_id, idempotency_key)` and identical `request_hash` returns `200` with the **original** `referenceId`, inserts **0** extra rows, and enqueues **0** extra outbox notifications.
- [x] **Idempotency key conflict (`409`):** Reusing `(site_id, idempotency_key)` with a different `request_hash` returns `409 { ok: false, message }`.
- [x] **Idempotency BEFORE Turnstile:** Replaying an already-accepted `Idempotency-Key` succeeds (`200`) without re-redeeming a single-use Turnstile token (rate-limited first; replay body contains zero PII).
- [x] **Concurrent duplicate race:** Simultaneous identical submits hit `UNIQUE (site_id, idempotency_key)` (`23505`) and resolve cleanly to the single original `referenceId`.
- [x] **Optional sliding-window fallback (if enabled):** Keys on `(site_id, form_type, payload_fingerprint, created_at >= now - window)` where `payload_fingerprint` hashes `customer_name`, `customer_contact`, `customer_email`, `notes`, `source_url`, and `payload` (so two different people are never merged even when `customer_email` and `notes` are empty, and unlike legacy 5-min fixed buckets it never drops edits or duplicates across `:00/:05` boundaries).

## 4. Demo Containment, Live Guards & Abuse Protection
- [x] **DB CHECK blocks invalid live promotion:** Raw SQL `UPDATE sites SET mode = 'live'` without `notification_email` or `live_enabled_at` fails with PG `23514`.
- [x] **DB composite FKs enforce demo containment:** A `demo` submission (`mode_at_capture = 'demo'`) CANNOT create a `delivery_mode = 'live'` outbox row (`23503`/`23514`), and a `demo` outbox row CANNOT reference another site's `test_recipient_id` or a mismatched `recipient_email`.
- [x] **Demo routes ONLY to approved, non-revoked, non-expired `test_recipients`:** Never emails `sites.notification_email`; if 0 active `test_recipients` exist, persists submission and enqueues 0 outbox rows (zero Resend usage).
- [x] **Demo daily email caps enforced atomically:** Per-site (`sites.demo_email_daily_limit`) and global 24h demo caps prevent demo traffic from starving live Resend quota.
- [x] **Historical mode immutability:** Promoting a site from `demo` -> `live` NEVER causes a previously captured `demo` submission to replay/email `sites.notification_email`.
- [x] **Disabled sites blocked:** `mode = 'disabled'` rejects public submissions with `403 { ok: false, message }`.
- [x] **Environment kill-switch (`ALLOW_LIVE_DELIVERY=false`):** On staging/dev, live-mode captures/deliveries are suppressed (never call Resend for real client addresses).

## 5. Transactional Outbox, Retries & Resend Delivery
- [x] **Single-TX atomicity:** Submission insert and outbox insert commit or roll back together.
- [x] **Upstream 5xx / 429 / timeout retries:** Transient Resend failures transition `processing -> pending` with backoff and increment `attempts`; permanent non-429 4xx or `attempts >= max_attempts` transitions to `dead_letter`.
- [x] **Crash lease reclaim:** Stale `processing` row with `leased_until <= now()` is reclaimed on boot sweep or next drain without duplicate live sends (Reuses `outbox.id` as Resend `Idempotency-Key` header).
- [x] **Pre-send re-check:** Worker cancels pending/claimed row (`status = 'cancelled'`) if site was disabled or `test_recipient` was revoked/expired while queued.
- [x] **Graceful `SIGTERM` drain:** Stops HTTP intake, drains in-flight sends cleanly within shutdown timeout, closes DB pool.
- [x] **Email hygiene:** Blank `customer_email` `""` normalizes to `null`; invalid or CRLF-containing `customer_email` is never placed in `Reply-To`; bare `referenceId` has no leading `#`.

## 6. Admin Auth & Error Contract
- [x] **Bearer auth (`401`):** Missing or wrong `ADMIN_API_KEY` returns `401 { ok: false, message }` via timing-safe comparison.
- [x] **Zero secret leaks in logs & responses:** Pino redaction scrubs `authorization`, `cookie`, API keys, and DB URLs; error responses never leak stack traces or SQL errors.
- [x] **Strict IANA timezone validation:** Creating/updating a site rejects missing or invalid timezone strings (validated against `Intl.supportedValuesOf('timeZone')`).
