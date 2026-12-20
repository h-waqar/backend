CREATE TYPE "public"."audit_actor_type" AS ENUM('platform_admin', 'tenant_user', 'api_key', 'system');--> statement-breakpoint
CREATE TYPE "public"."channel_environment" AS ENUM('sandbox', 'live');--> statement-breakpoint
CREATE TYPE "public"."channel_provider" AS ENUM('discord', 'resend', 'twilio', 'slack');--> statement-breakpoint
CREATE TYPE "public"."delivery_status" AS ENUM('pending', 'sent', 'failed', 'suppressed_sandbox', 'suppressed_env_killswitch');--> statement-breakpoint
CREATE TYPE "public"."domain_kind" AS ENUM('platform_demo', 'custom');--> statement-breakpoint
CREATE TYPE "public"."domain_status" AS ENUM('pending', 'verified', 'revoked');--> statement-breakpoint
CREATE TYPE "public"."lead_status" AS ENUM('new', 'contacted', 'archived', 'spam');--> statement-breakpoint
CREATE TYPE "public"."routing_mode" AS ENUM('sandbox', 'live', 'disabled');--> statement-breakpoint
CREATE TYPE "public"."tenant_lifecycle" AS ENUM('demo', 'prospect', 'onboarding', 'active', 'paused', 'archived');--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "audit_logs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_type" "audit_actor_type" NOT NULL,
	"actor_id" text NOT NULL,
	"tenant_id" uuid,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text NOT NULL,
	"changes" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"reason" text,
	"request_id" text,
	"ip_hash" text,
	CONSTRAINT "audit_logs_action_format_chk" CHECK ("audit_logs"."action" ~ '^[a-z_]+(\.[a-z_]+)+$'),
	CONSTRAINT "audit_logs_changes_obj_chk" CHECK (jsonb_typeof("audit_logs"."changes") = 'object')
);
--> statement-breakpoint
CREATE TABLE "leads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"niche_slug" text NOT NULL,
	"site_slug" text NOT NULL,
	"reference_id" text NOT NULL,
	"status" "lead_status" DEFAULT 'new' NOT NULL,
	"routing_mode_at_capture" "routing_mode" NOT NULL,
	"customer_name" text NOT NULL,
	"customer_contact" text NOT NULL,
	"customer_email" text,
	"source_url" text,
	"notes" text,
	"submitted_at" timestamp with time zone NOT NULL,
	"idempotency_key" text NOT NULL,
	"details" jsonb NOT NULL,
	"raw_payload" jsonb NOT NULL,
	"client_ip_hash" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "leads_tenant_id_uq" UNIQUE("tenant_id","id")
);
--> statement-breakpoint
CREATE TABLE "niches" (
	"slug" text PRIMARY KEY NOT NULL,
	"display_name" text NOT NULL,
	"default_payload_profile" text NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "niches_slug_format_chk" CHECK ("niches"."slug" ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
	CONSTRAINT "niches_config_object_chk" CHECK (jsonb_typeof("niches"."config") = 'object')
);
--> statement-breakpoint
CREATE TABLE "notification_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
	"channel_id" uuid,
	"channel" text NOT NULL,
	"target_env" text NOT NULL,
	"destination_label" text NOT NULL,
	"status" "delivery_status" NOT NULL,
	"http_status" integer,
	"provider_message_id" text,
	"error_message" text,
	"attempt_count" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "tenant_channels" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"environment" "channel_environment" NOT NULL,
	"provider" "channel_provider" NOT NULL,
	"label" text NOT NULL,
	"destination_hint" text NOT NULL,
	"provider_resource_id" text NOT NULL,
	"secret_ciphertext" "bytea" NOT NULL,
	"secret_nonce" "bytea" NOT NULL,
	"secret_auth_tag" "bytea" NOT NULL,
	"secret_key_version" smallint DEFAULT 1 NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"is_enabled" boolean DEFAULT true NOT NULL,
	"verified_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_channels_tenant_id_uq" UNIQUE("tenant_id","id"),
	CONSTRAINT "tenant_channels_nonce_len_chk" CHECK (octet_length("tenant_channels"."secret_nonce") = 12),
	CONSTRAINT "tenant_channels_tag_len_chk" CHECK (octet_length("tenant_channels"."secret_auth_tag") = 16),
	CONSTRAINT "tenant_channels_settings_obj_chk" CHECK (jsonb_typeof("tenant_channels"."settings") = 'object')
);
--> statement-breakpoint
CREATE TABLE "tenant_domains" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"hostname" text NOT NULL,
	"origin" text NOT NULL,
	"kind" "domain_kind" DEFAULT 'platform_demo' NOT NULL,
	"status" "domain_status" DEFAULT 'pending' NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"verification_token_hash" text,
	"verified_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenant_domains_tenant_id_uq" UNIQUE("tenant_id","id"),
	CONSTRAINT "tenant_domains_hostname_chk" CHECK ("tenant_domains"."hostname" ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'),
	CONSTRAINT "tenant_domains_origin_chk" CHECK ("tenant_domains"."origin" = 'https://' || "tenant_domains"."hostname"),
	CONSTRAINT "tenant_domains_verified_ts_chk" CHECK ("tenant_domains"."status" <> 'verified' OR "tenant_domains"."verified_at" IS NOT NULL),
	CONSTRAINT "tenant_domains_platform_host_chk" CHECK ("tenant_domains"."kind" <> 'platform_demo' OR "tenant_domains"."hostname" ~ '(^|\.)hwaqar\.(me|dev)$')
);
--> statement-breakpoint
CREATE TABLE "tenants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"niche_slug" text NOT NULL,
	"display_name" text NOT NULL,
	"lifecycle_stage" "tenant_lifecycle" DEFAULT 'demo' NOT NULL,
	"routing_mode" "routing_mode" DEFAULT 'sandbox' NOT NULL,
	"payload_profile" text NOT NULL,
	"reference_prefix" text NOT NULL,
	"clerk_org_id" text,
	"timezone" text DEFAULT 'America/Chicago' NOT NULL,
	"enabled_modules" text[] DEFAULT ARRAY['leads']::text[] NOT NULL,
	"business_profile" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"live_enabled_at" timestamp with time zone,
	"live_enabled_by" text,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tenants_slug_format_chk" CHECK ("tenants"."slug" ~ '^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$'),
	CONSTRAINT "tenants_ref_prefix_format_chk" CHECK ("tenants"."reference_prefix" ~ '^[A-Z0-9]{2,6}$'),
	CONSTRAINT "tenants_clerk_org_format_chk" CHECK ("tenants"."clerk_org_id" IS NULL OR "tenants"."clerk_org_id" ~ '^org_[A-Za-z0-9]+$'),
	CONSTRAINT "tenants_business_profile_obj_chk" CHECK (jsonb_typeof("tenants"."business_profile") = 'object'),
	CONSTRAINT "tenants_metadata_obj_chk" CHECK (jsonb_typeof("tenants"."metadata") = 'object'),
	CONSTRAINT "tenants_live_only_when_active_chk" CHECK ("tenants"."routing_mode" <> 'live' OR "tenants"."lifecycle_stage" = 'active'),
	CONSTRAINT "tenants_archived_must_disable_chk" CHECK ("tenants"."lifecycle_stage" <> 'archived' OR "tenants"."routing_mode" = 'disabled'),
	CONSTRAINT "tenants_live_is_attributed_chk" CHECK ("tenants"."routing_mode" <> 'live' OR ("tenants"."live_enabled_at" IS NOT NULL AND "tenants"."live_enabled_by" IS NOT NULL)),
	CONSTRAINT "tenants_org_only_post_sale_chk" CHECK ("tenants"."clerk_org_id" IS NULL OR "tenants"."lifecycle_stage" IN ('onboarding', 'active', 'paused', 'archived'))
);
--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leads" ADD CONSTRAINT "leads_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leads" ADD CONSTRAINT "leads_niche_slug_niches_slug_fk" FOREIGN KEY ("niche_slug") REFERENCES "public"."niches"("slug") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_channel_id_tenant_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."tenant_channels"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_tenant_lead_fk" FOREIGN KEY ("tenant_id","lead_id") REFERENCES "public"."leads"("tenant_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_channels" ADD CONSTRAINT "tenant_channels_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenant_domains" ADD CONSTRAINT "tenant_domains_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_niche_slug_niches_slug_fk" FOREIGN KEY ("niche_slug") REFERENCES "public"."niches"("slug") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "audit_logs_tenant_occurred_idx" ON "audit_logs" USING btree ("tenant_id","occurred_at");--> statement-breakpoint
CREATE INDEX "audit_logs_action_occurred_idx" ON "audit_logs" USING btree ("action","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "leads_reference_id_uidx" ON "leads" USING btree ("reference_id");--> statement-breakpoint
CREATE UNIQUE INDEX "leads_tenant_idempotency_uidx" ON "leads" USING btree ("tenant_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "leads_tenant_created_idx" ON "leads" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "leads_niche_created_idx" ON "leads" USING btree ("niche_slug","created_at");--> statement-breakpoint
CREATE INDEX "leads_status_idx" ON "leads" USING btree ("status");--> statement-breakpoint
CREATE INDEX "notification_deliveries_lead_created_idx" ON "notification_deliveries" USING btree ("lead_id","created_at");--> statement-breakpoint
CREATE INDEX "notification_deliveries_status_created_idx" ON "notification_deliveries" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_channels_active_env_provider_uidx" ON "tenant_channels" USING btree ("tenant_id","environment","provider") WHERE "tenant_channels"."revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_channels_active_resource_uidx" ON "tenant_channels" USING btree ("provider","provider_resource_id") WHERE "tenant_channels"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tenant_channels_tenant_env_idx" ON "tenant_channels" USING btree ("tenant_id","environment");--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_domains_active_origin_uidx" ON "tenant_domains" USING btree ("origin") WHERE "tenant_domains"."status" <> 'revoked';--> statement-breakpoint
CREATE UNIQUE INDEX "tenant_domains_primary_uidx" ON "tenant_domains" USING btree ("tenant_id") WHERE "tenant_domains"."is_primary" = true AND "tenant_domains"."status" <> 'revoked';--> statement-breakpoint
CREATE INDEX "tenant_domains_tenant_status_idx" ON "tenant_domains" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "tenants_slug_uidx" ON "tenants" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "tenants_clerk_org_uidx" ON "tenants" USING btree ("clerk_org_id") WHERE "tenants"."clerk_org_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tenants_niche_lifecycle_idx" ON "tenants" USING btree ("niche_slug","lifecycle_stage");--> statement-breakpoint
CREATE INDEX "tenants_routing_mode_idx" ON "tenants" USING btree ("routing_mode");