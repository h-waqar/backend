CREATE TYPE "public"."delivery_status" AS ENUM('pending', 'sent', 'failed', 'suppressed_sandbox');--> statement-breakpoint
CREATE TYPE "public"."lead_status" AS ENUM('new', 'contacted', 'archived', 'spam');--> statement-breakpoint
CREATE TYPE "public"."routing_mode" AS ENUM('sandbox', 'live', 'disabled');--> statement-breakpoint
CREATE TABLE "leads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"niche" text NOT NULL,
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
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notification_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lead_id" uuid NOT NULL,
	"tenant_id" uuid NOT NULL,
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
CREATE TABLE "tenants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"niche" text NOT NULL,
	"display_name" text NOT NULL,
	"payload_profile" text NOT NULL,
	"reference_prefix" text NOT NULL,
	"routing_mode" "routing_mode" DEFAULT 'sandbox' NOT NULL,
	"allowed_origins" text[] DEFAULT '{}'::text[] NOT NULL,
	"notification_config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "leads" ADD CONSTRAINT "leads_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_lead_id_leads_id_fk" FOREIGN KEY ("lead_id") REFERENCES "public"."leads"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "leads_reference_id_uidx" ON "leads" USING btree ("reference_id");--> statement-breakpoint
CREATE UNIQUE INDEX "leads_tenant_idempotency_uidx" ON "leads" USING btree ("tenant_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "leads_tenant_created_idx" ON "leads" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "leads_niche_created_idx" ON "leads" USING btree ("niche","created_at");--> statement-breakpoint
CREATE INDEX "leads_status_idx" ON "leads" USING btree ("status");--> statement-breakpoint
CREATE INDEX "notification_deliveries_lead_created_idx" ON "notification_deliveries" USING btree ("lead_id","created_at");--> statement-breakpoint
CREATE INDEX "notification_deliveries_status_created_idx" ON "notification_deliveries" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "tenants_slug_uidx" ON "tenants" USING btree ("slug");--> statement-breakpoint
CREATE INDEX "tenants_niche_idx" ON "tenants" USING btree ("niche");--> statement-breakpoint
CREATE INDEX "tenants_routing_mode_idx" ON "tenants" USING btree ("routing_mode");