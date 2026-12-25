import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// ---------------------------------------------------------------------------
// Domain Unions & Table Registry (text + CHECK constraints only; no pgEnum)
// ---------------------------------------------------------------------------

export const SITE_MODES = ['demo', 'live', 'disabled'] as const;
export type SiteMode = (typeof SITE_MODES)[number];

export const DELIVERY_MODES = ['demo', 'live'] as const;
export type DeliveryMode = (typeof DELIVERY_MODES)[number];

export const OUTBOX_STATUSES = [
  'pending',
  'processing',
  'sent',
  'dead_letter',
  'cancelled',
] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

export const ENABLED_MODULES = ['forms', 'calculators', 'bookings'] as const;
export type EnabledModule = (typeof ENABLED_MODULES)[number];

export const REQUIRED_TABLES = [
  'sites',
  'site_origins',
  'test_recipients',
  'submissions',
  'notification_outbox',
] as const;

// ---------------------------------------------------------------------------
// Table 1: sites
// ---------------------------------------------------------------------------

export const sites = pgTable(
  'sites',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    mode: text('mode').$type<SiteMode>().notNull().default('demo'),
    timezone: text('timezone').notNull(),
    referencePrefix: text('reference_prefix').notNull(),
    notificationEmail: text('notification_email'),
    enabledModules: text('enabled_modules')
      .array()
      .notNull()
      .default(sql`ARRAY['forms']::text[]`),
    demoEmailDailyLimit: integer('demo_email_daily_limit').notNull().default(10),
    liveEnabledAt: timestamp('live_enabled_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('sites_slug_uidx').on(table.slug),
    uniqueIndex('sites_reference_prefix_uidx').on(table.referencePrefix),
    index('sites_mode_idx').on(table.mode),
    check('sites_slug_format_chk', sql`${table.slug} ~ '^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$'`),
    check(
      'sites_name_nonempty_chk',
      sql`${table.name} !~ '^[[:space:]]*$' AND char_length(${table.name}) <= 160`,
    ),
    check('sites_mode_chk', sql`${table.mode} IN ('demo', 'live', 'disabled')`),
    check(
      'sites_timezone_format_chk',
      sql`${table.timezone} = 'UTC' OR ${table.timezone} ~ '^[A-Z][A-Za-z_]+(/[A-Za-z0-9_+.-]+){1,2}$'`,
    ),
    check('sites_ref_prefix_format_chk', sql`${table.referencePrefix} ~ '^[A-Z0-9]{2,6}$'`),
    check(
      'sites_notification_email_chk',
      sql`${table.notificationEmail} IS NULL OR (${table.notificationEmail} = lower(btrim(${table.notificationEmail})) AND char_length(${table.notificationEmail}) <= 254 AND ${table.notificationEmail} !~ '\\.\\.' AND ${table.notificationEmail} ~ '^[^[:space:]@,]+@[^[:space:]@,]+\\.[^[:space:]@,]+$')`,
    ),
    check(
      'sites_enabled_modules_chk',
      sql`${table.enabledModules} <@ ARRAY['forms', 'calculators', 'bookings']::text[] AND cardinality(${table.enabledModules}) >= 1`,
    ),
    check('sites_demo_email_daily_limit_chk', sql`${table.demoEmailDailyLimit} BETWEEN 1 AND 100`),
    check(
      'sites_live_requires_email_chk',
      sql`${table.mode} <> 'live' OR ${table.notificationEmail} IS NOT NULL`,
    ),
    check(
      'sites_live_requires_timestamp_chk',
      sql`${table.mode} <> 'live' OR ${table.liveEnabledAt} IS NOT NULL`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Table 2: site_origins (1:1 globally unique HTTPS origin -> site binding)
// ---------------------------------------------------------------------------

export const siteOrigins = pgTable(
  'site_origins',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'restrict' }),
    origin: text('origin').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('site_origins_origin_uidx').on(table.origin),
    index('site_origins_site_id_idx').on(table.siteId),
    check(
      'site_origins_https_origin_chk',
      sql`${table.origin} = lower(btrim(${table.origin})) AND char_length(${table.origin}) <= 261 AND ${table.origin} !~ '^https://[0-9]+(\\.[0-9]+){3}$' AND ${table.origin} ~ '^https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Table 3: test_recipients (allowlisted demo delivery targets per site)
// ---------------------------------------------------------------------------

export const testRecipients = pgTable(
  'test_recipients',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'restrict' }),
    email: text('email').notNull(),
    label: text('label'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('test_recipients_site_email_uidx').on(table.siteId, table.email),
    unique('test_recipients_site_id_email_uq').on(table.siteId, table.id, table.email),
    index('test_recipients_site_active_idx')
      .on(table.siteId)
      .where(sql`${table.revokedAt} IS NULL`),
    check(
      'test_recipients_email_chk',
      sql`${table.email} = lower(btrim(${table.email})) AND char_length(${table.email}) <= 254 AND ${table.email} !~ '\\.\\.' AND ${table.email} ~ '^[^[:space:]@,]+@[^[:space:]@,]+\\.[^[:space:]@,]+$'`,
    ),
    check(
      'test_recipients_label_len_chk',
      sql`${table.label} IS NULL OR char_length(${table.label}) <= 120`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Table 4: submissions
// ---------------------------------------------------------------------------

export const submissions = pgTable(
  'submissions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'restrict' }),
    formType: text('form_type').notNull(),
    referenceId: text('reference_id').notNull(),
    modeAtCapture: text('mode_at_capture').$type<DeliveryMode>().notNull(),
    customerName: text('customer_name').notNull(),
    customerContact: text('customer_contact').notNull(),
    customerEmail: text('customer_email'),
    notes: text('notes'),
    payload: jsonb('payload')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    sourceOrigin: text('source_origin'),
    sourceUrl: text('source_url'),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    payloadFingerprint: text('payload_fingerprint'),
    clientIpHash: text('client_ip_hash'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('submissions_reference_id_uidx').on(table.referenceId),
    uniqueIndex('submissions_site_idempotency_uidx').on(table.siteId, table.idempotencyKey),
    unique('submissions_site_id_mode_uq').on(table.siteId, table.id, table.modeAtCapture),
    index('submissions_site_created_idx').on(table.siteId, table.createdAt),
    index('submissions_site_fp_created_idx')
      .on(table.siteId, table.formType, table.payloadFingerprint, table.createdAt)
      .where(sql`${table.payloadFingerprint} IS NOT NULL`),
    check('submissions_form_type_chk', sql`${table.formType} ~ '^[a-z][a-z0-9_-]{1,49}$'`),
    check(
      'submissions_ref_bare_chk',
      sql`${table.referenceId} ~ '^[A-Z0-9]{2,6}-[0-9]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4,8}$'`,
    ),
    check('submissions_mode_at_capture_chk', sql`${table.modeAtCapture} IN ('demo', 'live')`),
    check(
      'submissions_customer_name_chk',
      sql`${table.customerName} !~ '^[[:space:]]*$' AND char_length(${table.customerName}) <= 160`,
    ),
    check(
      'submissions_customer_contact_chk',
      sql`${table.customerContact} !~ '^[[:space:]]*$' AND char_length(${table.customerContact}) <= 160`,
    ),
    check(
      'submissions_customer_email_chk',
      sql`${table.customerEmail} IS NULL OR (${table.customerEmail} = btrim(${table.customerEmail}) AND char_length(${table.customerEmail}) <= 254 AND ${table.customerEmail} !~ '\\.\\.' AND ${table.customerEmail} ~ '^[^[:space:]@,]+@[^[:space:]@,]+\\.[^[:space:]@,]+$')`,
    ),
    check('submissions_payload_obj_chk', sql`jsonb_typeof(${table.payload}) = 'object'`),
    check(
      'submissions_idempotency_key_len_chk',
      sql`char_length(${table.idempotencyKey}) BETWEEN 8 AND 128`,
    ),
    check('submissions_request_hash_chk', sql`${table.requestHash} ~ '^[0-9a-f]{64}$'`),
    check(
      'submissions_payload_fp_chk',
      sql`${table.payloadFingerprint} IS NULL OR ${table.payloadFingerprint} ~ '^[0-9a-f]{64}$'`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Table 5: notification_outbox (transactional email outbox w/ DB containment)
// ---------------------------------------------------------------------------

export const notificationOutbox = pgTable(
  'notification_outbox',
  {
    id: uuid('id').defaultRandom().primaryKey(), // Reused directly as Resend Idempotency-Key
    siteId: uuid('site_id')
      .notNull()
      .references(() => sites.id, { onDelete: 'restrict' }),
    submissionId: uuid('submission_id').notNull(),
    deliveryMode: text('delivery_mode').$type<DeliveryMode>().notNull(),
    testRecipientId: uuid('test_recipient_id'),
    recipientEmail: text('recipient_email').notNull(),
    provider: text('provider').notNull().default('resend'),
    status: text('status').$type<OutboxStatus>().notNull().default('pending'),
    payload: jsonb('payload')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    leasedUntil: timestamp('leased_until', { withTimezone: true }),
    providerMessageId: text('provider_message_id'),
    lastError: text('last_error'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: 'notification_outbox_site_submission_mode_fk',
      columns: [table.siteId, table.submissionId, table.deliveryMode],
      foreignColumns: [submissions.siteId, submissions.id, submissions.modeAtCapture],
    })
      .onDelete('restrict')
      .onUpdate('restrict'),
    foreignKey({
      name: 'notification_outbox_site_test_recipient_fk',
      columns: [table.siteId, table.testRecipientId, table.recipientEmail],
      foreignColumns: [testRecipients.siteId, testRecipients.id, testRecipients.email],
    })
      .onDelete('restrict')
      .onUpdate('restrict'),
    uniqueIndex('notification_outbox_submission_recipient_uidx').on(
      table.submissionId,
      table.recipientEmail,
    ),
    index('notification_outbox_pending_due_idx')
      .on(table.nextAttemptAt)
      .where(sql`${table.status} = 'pending'`),
    index('notification_outbox_processing_lease_idx')
      .on(table.leasedUntil)
      .where(sql`${table.status} = 'processing'`),
    index('notification_outbox_site_mode_created_idx').on(
      table.siteId,
      table.deliveryMode,
      table.createdAt,
    ),
    index('notification_outbox_demo_created_idx')
      .on(table.createdAt)
      .where(sql`${table.deliveryMode} = 'demo'`),
    index('notification_outbox_dead_letter_idx')
      .on(table.createdAt)
      .where(sql`${table.status} = 'dead_letter'`),
    check('notification_outbox_delivery_mode_chk', sql`${table.deliveryMode} IN ('demo', 'live')`),
    check(
      'notification_outbox_recipient_email_chk',
      sql`${table.recipientEmail} = lower(btrim(${table.recipientEmail})) AND char_length(${table.recipientEmail}) <= 254 AND ${table.recipientEmail} !~ '\\.\\.' AND ${table.recipientEmail} ~ '^[^[:space:]@,]+@[^[:space:]@,]+\\.[^[:space:]@,]+$'`,
    ),
    check('notification_outbox_provider_chk', sql`${table.provider} IN ('resend')`),
    check(
      'notification_outbox_status_chk',
      sql`${table.status} IN ('pending', 'processing', 'sent', 'dead_letter', 'cancelled')`,
    ),
    check('notification_outbox_payload_obj_chk', sql`jsonb_typeof(${table.payload}) = 'object'`),
    check(
      'notification_outbox_demo_recipient_chk',
      sql`(${table.deliveryMode} = 'demo' AND ${table.testRecipientId} IS NOT NULL) OR (${table.deliveryMode} = 'live' AND ${table.testRecipientId} IS NULL)`,
    ),
    check(
      'notification_outbox_attempts_chk',
      sql`${table.attempts} >= 0 AND ${table.maxAttempts} BETWEEN 1 AND 20 AND ${table.attempts} <= ${table.maxAttempts}`,
    ),
    check(
      'notification_outbox_lease_chk',
      sql`${table.status} <> 'processing' OR ${table.leasedUntil} IS NOT NULL`,
    ),
    check(
      'notification_outbox_sent_ts_chk',
      sql`(${table.status} = 'sent') = (${table.sentAt} IS NOT NULL)`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Drizzle Inferred Row Types
// ---------------------------------------------------------------------------

export type SiteRow = typeof sites.$inferSelect;
export type NewSiteRow = typeof sites.$inferInsert;
export type SiteOriginRow = typeof siteOrigins.$inferSelect;
export type NewSiteOriginRow = typeof siteOrigins.$inferInsert;
export type TestRecipientRow = typeof testRecipients.$inferSelect;
export type NewTestRecipientRow = typeof testRecipients.$inferInsert;
export type SubmissionRow = typeof submissions.$inferSelect;
export type NewSubmissionRow = typeof submissions.$inferInsert;
export type NotificationOutboxRow = typeof notificationOutbox.$inferSelect;
export type NewNotificationOutboxRow = typeof notificationOutbox.$inferInsert;
