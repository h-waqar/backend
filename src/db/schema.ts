import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
});

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const tenantLifecycleEnum = pgEnum('tenant_lifecycle', [
  'demo',
  'prospect',
  'onboarding',
  'active',
  'paused',
  'archived',
]);

export const routingModeEnum = pgEnum('routing_mode', ['sandbox', 'live', 'disabled']);
export const domainKindEnum = pgEnum('domain_kind', ['platform_demo', 'custom']);
export const domainStatusEnum = pgEnum('domain_status', ['pending', 'verified', 'revoked']);
export const channelEnvironmentEnum = pgEnum('channel_environment', ['sandbox', 'live']);
export const channelProviderEnum = pgEnum('channel_provider', [
  'discord',
  'resend',
  'twilio',
  'slack',
]);
export const auditActorTypeEnum = pgEnum('audit_actor_type', [
  'platform_admin',
  'tenant_user',
  'api_key',
  'system',
]);

export const leadStatusEnum = pgEnum('lead_status', ['new', 'contacted', 'archived', 'spam']);
export const deliveryStatusEnum = pgEnum('delivery_status', [
  'pending',
  'sent',
  'failed',
  'suppressed_sandbox',
  'suppressed_env_killswitch',
]);

export type TenantLifecycle = (typeof tenantLifecycleEnum.enumValues)[number];
export type RoutingMode = (typeof routingModeEnum.enumValues)[number];
export type DomainKind = (typeof domainKindEnum.enumValues)[number];
export type DomainStatus = (typeof domainStatusEnum.enumValues)[number];
export type ChannelEnvironment = (typeof channelEnvironmentEnum.enumValues)[number];
export type ChannelProvider = (typeof channelProviderEnum.enumValues)[number];
export type AuditActorType = (typeof auditActorTypeEnum.enumValues)[number];
export type LeadStatus = (typeof leadStatusEnum.enumValues)[number];
export type DeliveryStatus = (typeof deliveryStatusEnum.enumValues)[number];

export interface TenantBusinessProfile {
  legalName?: string;
  phone?: string;
  email?: string;
  websiteUrl?: string;
  city?: string;
  state?: string;
  address?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Core Platform Table 1: niches
// ---------------------------------------------------------------------------

export const niches = pgTable(
  'niches',
  {
    slug: text('slug').primaryKey(),
    displayName: text('display_name').notNull(),
    defaultPayloadProfile: text('default_payload_profile').notNull(),
    isActive: boolean('is_active').notNull().default(true),
    config: jsonb('config')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('niches_slug_format_chk', sql`${table.slug} ~ '^[a-z0-9][a-z0-9-]{1,62}$'`),
    check('niches_config_object_chk', sql`jsonb_typeof(${table.config}) = 'object'`),
  ],
);

// ---------------------------------------------------------------------------
// Core Platform Table 2: tenants
// ---------------------------------------------------------------------------

export const tenants = pgTable(
  'tenants',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    slug: text('slug').notNull(),
    nicheSlug: text('niche_slug')
      .notNull()
      .references(() => niches.slug, { onUpdate: 'restrict', onDelete: 'restrict' }),
    displayName: text('display_name').notNull(),
    lifecycleStage: tenantLifecycleEnum('lifecycle_stage').notNull().default('demo'),
    routingMode: routingModeEnum('routing_mode').notNull().default('sandbox'),
    payloadProfile: text('payload_profile').notNull(),
    referencePrefix: text('reference_prefix').notNull(),
    clerkOrgId: text('clerk_org_id'),
    timezone: text('timezone').notNull().default('America/Chicago'),
    enabledModules: text('enabled_modules')
      .array()
      .notNull()
      .default(sql`ARRAY['leads']::text[]`),
    businessProfile: jsonb('business_profile')
      .$type<TenantBusinessProfile>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    metadata: jsonb('metadata')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    liveEnabledAt: timestamp('live_enabled_at', { withTimezone: true }),
    liveEnabledBy: text('live_enabled_by'),
    version: integer('version').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('tenants_slug_uidx').on(table.slug),
    uniqueIndex('tenants_clerk_org_uidx')
      .on(table.clerkOrgId)
      .where(sql`${table.clerkOrgId} IS NOT NULL`),
    index('tenants_niche_lifecycle_idx').on(table.nicheSlug, table.lifecycleStage),
    index('tenants_routing_mode_idx').on(table.routingMode),
    // Format checks
    check('tenants_slug_format_chk', sql`${table.slug} ~ '^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$'`),
    check('tenants_ref_prefix_format_chk', sql`${table.referencePrefix} ~ '^[A-Z0-9]{2,6}$'`),
    check(
      'tenants_clerk_org_format_chk',
      sql`${table.clerkOrgId} IS NULL OR ${table.clerkOrgId} ~ '^org_[A-Za-z0-9]+$'`,
    ),
    check(
      'tenants_business_profile_obj_chk',
      sql`jsonb_typeof(${table.businessProfile}) = 'object'`,
    ),
    check('tenants_metadata_obj_chk', sql`jsonb_typeof(${table.metadata}) = 'object'`),
    // Database-enforced pre-sale safety invariants
    check(
      'tenants_live_only_when_active_chk',
      sql`${table.routingMode} <> 'live' OR ${table.lifecycleStage} = 'active'`,
    ),
    check(
      'tenants_archived_must_disable_chk',
      sql`${table.lifecycleStage} <> 'archived' OR ${table.routingMode} = 'disabled'`,
    ),
    check(
      'tenants_live_is_attributed_chk',
      sql`${table.routingMode} <> 'live' OR (${table.liveEnabledAt} IS NOT NULL AND ${table.liveEnabledBy} IS NOT NULL)`,
    ),
    check(
      'tenants_org_only_post_sale_chk',
      sql`${table.clerkOrgId} IS NULL OR ${table.lifecycleStage} IN ('onboarding', 'active', 'paused', 'archived')`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Core Platform Table 3: tenant_domains (Verified HTTPS Origins & CORS)
// ---------------------------------------------------------------------------

export const tenantDomains = pgTable(
  'tenant_domains',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    hostname: text('hostname').notNull(),
    origin: text('origin').notNull(),
    kind: domainKindEnum('kind').notNull().default('platform_demo'),
    status: domainStatusEnum('status').notNull().default('pending'),
    isPrimary: boolean('is_primary').notNull().default(false),
    verificationTokenHash: text('verification_token_hash'),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('tenant_domains_active_origin_uidx')
      .on(table.origin)
      .where(sql`${table.status} <> 'revoked'`),
    uniqueIndex('tenant_domains_primary_uidx')
      .on(table.tenantId)
      .where(sql`${table.isPrimary} = true AND ${table.status} <> 'revoked'`),
    unique('tenant_domains_tenant_id_uq').on(table.tenantId, table.id),
    index('tenant_domains_tenant_status_idx').on(table.tenantId, table.status),
    check(
      'tenant_domains_hostname_chk',
      sql`${table.hostname} ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'`,
    ),
    check('tenant_domains_origin_chk', sql`${table.origin} = 'https://' || ${table.hostname}`),
    check(
      'tenant_domains_verified_ts_chk',
      sql`${table.status} <> 'verified' OR ${table.verifiedAt} IS NOT NULL`,
    ),
    check(
      'tenant_domains_platform_host_chk',
      sql`${table.kind} <> 'platform_demo' OR ${table.hostname} ~ '(^|\\.)hwaqar\\.(me|dev)$'`,
    ),
  ],
);

// ---------------------------------------------------------------------------
// Core Platform Table 4: tenant_channels (AES-256-GCM Encrypted Destinations)
// ---------------------------------------------------------------------------

export const tenantChannels = pgTable(
  'tenant_channels',
  {
    id: uuid('id').primaryKey(), // Generated in application before encrypting so ID is bound into AAD
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    environment: channelEnvironmentEnum('environment').notNull(),
    provider: channelProviderEnum('provider').notNull(),
    label: text('label').notNull(),
    destinationHint: text('destination_hint').notNull(),
    providerResourceId: text('provider_resource_id').notNull(),
    secretCiphertext: bytea('secret_ciphertext').notNull(),
    secretNonce: bytea('secret_nonce').notNull(),
    secretAuthTag: bytea('secret_auth_tag').notNull(),
    secretKeyVersion: smallint('secret_key_version').notNull().default(1),
    settings: jsonb('settings')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    isEnabled: boolean('is_enabled').notNull().default(true),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('tenant_channels_active_env_provider_uidx')
      .on(table.tenantId, table.environment, table.provider)
      .where(sql`${table.revokedAt} IS NULL`),
    uniqueIndex('tenant_channels_active_resource_uidx')
      .on(table.provider, table.providerResourceId)
      .where(sql`${table.revokedAt} IS NULL`),
    unique('tenant_channels_tenant_id_uq').on(table.tenantId, table.id),
    index('tenant_channels_tenant_env_idx').on(table.tenantId, table.environment),
    check('tenant_channels_nonce_len_chk', sql`octet_length(${table.secretNonce}) = 12`),
    check('tenant_channels_tag_len_chk', sql`octet_length(${table.secretAuthTag}) = 16`),
    check('tenant_channels_settings_obj_chk', sql`jsonb_typeof(${table.settings}) = 'object'`),
  ],
);

// ---------------------------------------------------------------------------
// Core Platform Table 5: audit_logs (Append-Only Accountability Trail)
// ---------------------------------------------------------------------------

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: bigint('id', { mode: 'bigint' }).generatedAlwaysAsIdentity().primaryKey(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    actorType: auditActorTypeEnum('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'restrict' }),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    changes: jsonb('changes')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    reason: text('reason'),
    requestId: text('request_id'),
    ipHash: text('ip_hash'),
  },
  (table) => [
    index('audit_logs_tenant_occurred_idx').on(table.tenantId, table.occurredAt),
    index('audit_logs_action_occurred_idx').on(table.action, table.occurredAt),
    check('audit_logs_action_format_chk', sql`${table.action} ~ '^[a-z_]+(\\.[a-z_]+)+$'`),
    check('audit_logs_changes_obj_chk', sql`jsonb_typeof(${table.changes}) = 'object'`),
  ],
);

// ---------------------------------------------------------------------------
// Feature Module Tables: leads & notification_deliveries
// ---------------------------------------------------------------------------

export const leads = pgTable(
  'leads',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    nicheSlug: text('niche_slug')
      .notNull()
      .references(() => niches.slug, { onUpdate: 'restrict', onDelete: 'restrict' }),
    siteSlug: text('site_slug').notNull(),
    referenceId: text('reference_id').notNull(),
    status: leadStatusEnum('status').notNull().default('new'),
    routingModeAtCapture: routingModeEnum('routing_mode_at_capture').notNull(),
    customerName: text('customer_name').notNull(),
    customerContact: text('customer_contact').notNull(),
    customerEmail: text('customer_email'),
    sourceUrl: text('source_url'),
    notes: text('notes'),
    submittedAt: timestamp('submitted_at', { withTimezone: true }).notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    details: jsonb('details').$type<Record<string, unknown>>().notNull(),
    rawPayload: jsonb('raw_payload').$type<Record<string, unknown>>().notNull(),
    clientIpHash: text('client_ip_hash'),
    userAgent: text('user_agent'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('leads_reference_id_uidx').on(table.referenceId),
    uniqueIndex('leads_tenant_idempotency_uidx').on(table.tenantId, table.idempotencyKey),
    unique('leads_tenant_id_uq').on(table.tenantId, table.id),
    index('leads_tenant_created_idx').on(table.tenantId, table.createdAt),
    index('leads_niche_created_idx').on(table.nicheSlug, table.createdAt),
    index('leads_status_idx').on(table.status),
  ],
);

export const notificationDeliveries = pgTable(
  'notification_deliveries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    leadId: uuid('lead_id').notNull(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    channelId: uuid('channel_id').references(() => tenantChannels.id, { onDelete: 'set null' }),
    channel: text('channel').notNull(),
    targetEnv: text('target_env').notNull(),
    destinationLabel: text('destination_label').notNull(),
    status: deliveryStatusEnum('status').notNull(),
    httpStatus: integer('http_status'),
    providerMessageId: text('provider_message_id'),
    errorMessage: text('error_message'),
    attemptCount: integer('attempt_count').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: 'notification_deliveries_tenant_lead_fk',
      columns: [table.tenantId, table.leadId],
      foreignColumns: [leads.tenantId, leads.id],
    }).onDelete('cascade'),
    index('notification_deliveries_lead_created_idx').on(table.leadId, table.createdAt),
    index('notification_deliveries_status_created_idx').on(table.status, table.createdAt),
  ],
);

export type NicheRow = typeof niches.$inferSelect;
export type NewNicheRow = typeof niches.$inferInsert;
export type TenantRow = typeof tenants.$inferSelect;
export type NewTenantRow = typeof tenants.$inferInsert;
export type TenantDomainRow = typeof tenantDomains.$inferSelect;
export type NewTenantDomainRow = typeof tenantDomains.$inferInsert;
export type TenantChannelRow = typeof tenantChannels.$inferSelect;
export type NewTenantChannelRow = typeof tenantChannels.$inferInsert;
export type AuditLogRow = typeof auditLogs.$inferSelect;
export type NewAuditLogRow = typeof auditLogs.$inferInsert;
export type LeadRow = typeof leads.$inferSelect;
export type NewLeadRow = typeof leads.$inferInsert;
export type NotificationDeliveryRow = typeof notificationDeliveries.$inferSelect;
export type NewNotificationDeliveryRow = typeof notificationDeliveries.$inferInsert;
