import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

export const routingModeEnum = pgEnum('routing_mode', ['sandbox', 'live', 'disabled']);
export const leadStatusEnum = pgEnum('lead_status', ['new', 'contacted', 'archived', 'spam']);
export const deliveryStatusEnum = pgEnum('delivery_status', [
  'pending',
  'sent',
  'failed',
  'suppressed_sandbox',
]);

export type RoutingMode = (typeof routingModeEnum.enumValues)[number];
export type LeadStatus = (typeof leadStatusEnum.enumValues)[number];
export type DeliveryStatus = (typeof deliveryStatusEnum.enumValues)[number];

export interface TenantNotificationConfig {
  discord?: {
    liveWebhookUrl?: string | null;
    sandboxWebhookUrl?: string | null;
  };
}

export const tenants = pgTable(
  'tenants',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    slug: text('slug').notNull(),
    niche: text('niche').notNull(),
    displayName: text('display_name').notNull(),
    payloadProfile: text('payload_profile').notNull(),
    referencePrefix: text('reference_prefix').notNull(),
    routingMode: routingModeEnum('routing_mode').notNull().default('sandbox'),
    allowedOrigins: text('allowed_origins')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    notificationConfig: jsonb('notification_config')
      .$type<TenantNotificationConfig>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex('tenants_slug_uidx').on(table.slug),
    index('tenants_niche_idx').on(table.niche),
    index('tenants_routing_mode_idx').on(table.routingMode),
  ],
);

export const leads = pgTable(
  'leads',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
    niche: text('niche').notNull(),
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
    index('leads_tenant_created_idx').on(table.tenantId, table.createdAt),
    index('leads_niche_created_idx').on(table.niche, table.createdAt),
    index('leads_status_idx').on(table.status),
  ],
);

export const notificationDeliveries = pgTable(
  'notification_deliveries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    leadId: uuid('lead_id')
      .notNull()
      .references(() => leads.id, { onDelete: 'cascade' }),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id, { onDelete: 'restrict' }),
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
    index('notification_deliveries_lead_created_idx').on(table.leadId, table.createdAt),
    index('notification_deliveries_status_created_idx').on(table.status, table.createdAt),
  ],
);

export type TenantRow = typeof tenants.$inferSelect;
export type NewTenantRow = typeof tenants.$inferInsert;
export type LeadRow = typeof leads.$inferSelect;
export type NewLeadRow = typeof leads.$inferInsert;
export type NotificationDeliveryRow = typeof notificationDeliveries.$inferSelect;
export type NewNotificationDeliveryRow = typeof notificationDeliveries.$inferInsert;
