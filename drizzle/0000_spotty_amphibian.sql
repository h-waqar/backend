CREATE TABLE "notification_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"submission_id" uuid NOT NULL,
	"delivery_mode" text NOT NULL,
	"test_recipient_id" uuid,
	"recipient_email" text NOT NULL,
	"provider" text DEFAULT 'resend' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"leased_until" timestamp with time zone,
	"provider_message_id" text,
	"last_error" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notification_outbox_delivery_mode_chk" CHECK ("notification_outbox"."delivery_mode" IN ('demo', 'live')),
	CONSTRAINT "notification_outbox_recipient_email_chk" CHECK ("notification_outbox"."recipient_email" = lower(btrim("notification_outbox"."recipient_email")) AND char_length("notification_outbox"."recipient_email") <= 254 AND "notification_outbox"."recipient_email" !~ '\.\.' AND "notification_outbox"."recipient_email" ~ '^[^[:space:]@,]+@[^[:space:]@,]+\.[^[:space:]@,]+$'),
	CONSTRAINT "notification_outbox_provider_chk" CHECK ("notification_outbox"."provider" IN ('resend')),
	CONSTRAINT "notification_outbox_status_chk" CHECK ("notification_outbox"."status" IN ('pending', 'processing', 'sent', 'dead_letter', 'cancelled')),
	CONSTRAINT "notification_outbox_payload_obj_chk" CHECK (jsonb_typeof("notification_outbox"."payload") = 'object'),
	CONSTRAINT "notification_outbox_demo_recipient_chk" CHECK (("notification_outbox"."delivery_mode" = 'demo' AND "notification_outbox"."test_recipient_id" IS NOT NULL) OR ("notification_outbox"."delivery_mode" = 'live' AND "notification_outbox"."test_recipient_id" IS NULL)),
	CONSTRAINT "notification_outbox_attempts_chk" CHECK ("notification_outbox"."attempts" >= 0 AND "notification_outbox"."max_attempts" BETWEEN 1 AND 20 AND "notification_outbox"."attempts" <= "notification_outbox"."max_attempts"),
	CONSTRAINT "notification_outbox_lease_chk" CHECK ("notification_outbox"."status" <> 'processing' OR "notification_outbox"."leased_until" IS NOT NULL),
	CONSTRAINT "notification_outbox_sent_ts_chk" CHECK (("notification_outbox"."status" = 'sent') = ("notification_outbox"."sent_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "site_origins" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"origin" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "site_origins_https_origin_chk" CHECK ("site_origins"."origin" = lower(btrim("site_origins"."origin")) AND char_length("site_origins"."origin") <= 261 AND "site_origins"."origin" !~ '^https://[0-9]+(\.[0-9]+){3}$' AND "site_origins"."origin" ~ '^https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$')
);
--> statement-breakpoint
CREATE TABLE "sites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"mode" text DEFAULT 'demo' NOT NULL,
	"timezone" text NOT NULL,
	"reference_prefix" text NOT NULL,
	"notification_email" text,
	"enabled_modules" text[] DEFAULT ARRAY['forms']::text[] NOT NULL,
	"demo_email_daily_limit" integer DEFAULT 10 NOT NULL,
	"live_enabled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sites_slug_format_chk" CHECK ("sites"."slug" ~ '^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$'),
	CONSTRAINT "sites_name_nonempty_chk" CHECK ("sites"."name" !~ '^[[:space:]]*$' AND char_length("sites"."name") <= 160),
	CONSTRAINT "sites_mode_chk" CHECK ("sites"."mode" IN ('demo', 'live', 'disabled')),
	CONSTRAINT "sites_timezone_format_chk" CHECK ("sites"."timezone" = 'UTC' OR "sites"."timezone" ~ '^[A-Z][A-Za-z_]+(/[A-Za-z0-9_+.-]+){1,2}$'),
	CONSTRAINT "sites_ref_prefix_format_chk" CHECK ("sites"."reference_prefix" ~ '^[A-Z0-9]{2,6}$'),
	CONSTRAINT "sites_notification_email_chk" CHECK ("sites"."notification_email" IS NULL OR ("sites"."notification_email" = lower(btrim("sites"."notification_email")) AND char_length("sites"."notification_email") <= 254 AND "sites"."notification_email" !~ '\.\.' AND "sites"."notification_email" ~ '^[^[:space:]@,]+@[^[:space:]@,]+\.[^[:space:]@,]+$')),
	CONSTRAINT "sites_enabled_modules_chk" CHECK ("sites"."enabled_modules" <@ ARRAY['forms', 'calculators', 'bookings']::text[] AND cardinality("sites"."enabled_modules") >= 1),
	CONSTRAINT "sites_demo_email_daily_limit_chk" CHECK ("sites"."demo_email_daily_limit" BETWEEN 1 AND 100),
	CONSTRAINT "sites_live_requires_email_chk" CHECK ("sites"."mode" <> 'live' OR "sites"."notification_email" IS NOT NULL),
	CONSTRAINT "sites_live_requires_timestamp_chk" CHECK ("sites"."mode" <> 'live' OR "sites"."live_enabled_at" IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "submissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"form_type" text NOT NULL,
	"reference_id" text NOT NULL,
	"mode_at_capture" text NOT NULL,
	"customer_name" text NOT NULL,
	"customer_contact" text NOT NULL,
	"customer_email" text,
	"notes" text,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"source_origin" text,
	"source_url" text,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"payload_fingerprint" text,
	"client_ip_hash" text,
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "submissions_site_id_mode_uq" UNIQUE("site_id","id","mode_at_capture"),
	CONSTRAINT "submissions_form_type_chk" CHECK ("submissions"."form_type" ~ '^[a-z][a-z0-9_-]{1,49}$'),
	CONSTRAINT "submissions_ref_bare_chk" CHECK ("submissions"."reference_id" ~ '^[A-Z0-9]{2,6}-[0-9]{4}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{4,8}$'),
	CONSTRAINT "submissions_mode_at_capture_chk" CHECK ("submissions"."mode_at_capture" IN ('demo', 'live')),
	CONSTRAINT "submissions_customer_name_chk" CHECK ("submissions"."customer_name" !~ '^[[:space:]]*$' AND char_length("submissions"."customer_name") <= 160),
	CONSTRAINT "submissions_customer_contact_chk" CHECK ("submissions"."customer_contact" !~ '^[[:space:]]*$' AND char_length("submissions"."customer_contact") <= 160),
	CONSTRAINT "submissions_customer_email_chk" CHECK ("submissions"."customer_email" IS NULL OR ("submissions"."customer_email" = btrim("submissions"."customer_email") AND char_length("submissions"."customer_email") <= 254 AND "submissions"."customer_email" !~ '\.\.' AND "submissions"."customer_email" ~ '^[^[:space:]@,]+@[^[:space:]@,]+\.[^[:space:]@,]+$')),
	CONSTRAINT "submissions_payload_obj_chk" CHECK (jsonb_typeof("submissions"."payload") = 'object'),
	CONSTRAINT "submissions_idempotency_key_len_chk" CHECK (char_length("submissions"."idempotency_key") BETWEEN 8 AND 128),
	CONSTRAINT "submissions_request_hash_chk" CHECK ("submissions"."request_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "submissions_payload_fp_chk" CHECK ("submissions"."payload_fingerprint" IS NULL OR "submissions"."payload_fingerprint" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "test_recipients" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"site_id" uuid NOT NULL,
	"email" text NOT NULL,
	"label" text,
	"expires_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "test_recipients_site_id_email_uq" UNIQUE("site_id","id","email"),
	CONSTRAINT "test_recipients_email_chk" CHECK ("test_recipients"."email" = lower(btrim("test_recipients"."email")) AND char_length("test_recipients"."email") <= 254 AND "test_recipients"."email" !~ '\.\.' AND "test_recipients"."email" ~ '^[^[:space:]@,]+@[^[:space:]@,]+\.[^[:space:]@,]+$'),
	CONSTRAINT "test_recipients_label_len_chk" CHECK ("test_recipients"."label" IS NULL OR char_length("test_recipients"."label") <= 120)
);
--> statement-breakpoint
ALTER TABLE "notification_outbox" ADD CONSTRAINT "notification_outbox_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_outbox" ADD CONSTRAINT "notification_outbox_site_submission_mode_fk" FOREIGN KEY ("site_id","submission_id","delivery_mode") REFERENCES "public"."submissions"("site_id","id","mode_at_capture") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "notification_outbox" ADD CONSTRAINT "notification_outbox_site_test_recipient_fk" FOREIGN KEY ("site_id","test_recipient_id","recipient_email") REFERENCES "public"."test_recipients"("site_id","id","email") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "site_origins" ADD CONSTRAINT "site_origins_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "test_recipients" ADD CONSTRAINT "test_recipients_site_id_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."sites"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "notification_outbox_submission_recipient_uidx" ON "notification_outbox" USING btree ("submission_id","recipient_email");--> statement-breakpoint
CREATE INDEX "notification_outbox_pending_due_idx" ON "notification_outbox" USING btree ("next_attempt_at") WHERE "notification_outbox"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "notification_outbox_processing_lease_idx" ON "notification_outbox" USING btree ("leased_until") WHERE "notification_outbox"."status" = 'processing';--> statement-breakpoint
CREATE INDEX "notification_outbox_site_mode_created_idx" ON "notification_outbox" USING btree ("site_id","delivery_mode","created_at");--> statement-breakpoint
CREATE INDEX "notification_outbox_demo_created_idx" ON "notification_outbox" USING btree ("created_at") WHERE "notification_outbox"."delivery_mode" = 'demo';--> statement-breakpoint
CREATE INDEX "notification_outbox_dead_letter_idx" ON "notification_outbox" USING btree ("created_at") WHERE "notification_outbox"."status" = 'dead_letter';--> statement-breakpoint
CREATE UNIQUE INDEX "site_origins_origin_uidx" ON "site_origins" USING btree ("origin");--> statement-breakpoint
CREATE INDEX "site_origins_site_id_idx" ON "site_origins" USING btree ("site_id");--> statement-breakpoint
CREATE UNIQUE INDEX "sites_slug_uidx" ON "sites" USING btree ("slug");--> statement-breakpoint
CREATE UNIQUE INDEX "sites_reference_prefix_uidx" ON "sites" USING btree ("reference_prefix");--> statement-breakpoint
CREATE INDEX "sites_mode_idx" ON "sites" USING btree ("mode");--> statement-breakpoint
CREATE UNIQUE INDEX "submissions_reference_id_uidx" ON "submissions" USING btree ("reference_id");--> statement-breakpoint
CREATE UNIQUE INDEX "submissions_site_idempotency_uidx" ON "submissions" USING btree ("site_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "submissions_site_created_idx" ON "submissions" USING btree ("site_id","created_at");--> statement-breakpoint
CREATE INDEX "submissions_site_fp_created_idx" ON "submissions" USING btree ("site_id","form_type","payload_fingerprint","created_at") WHERE "submissions"."payload_fingerprint" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "test_recipients_site_email_uidx" ON "test_recipients" USING btree ("site_id","email");--> statement-breakpoint
CREATE INDEX "test_recipients_site_active_idx" ON "test_recipients" USING btree ("site_id") WHERE "test_recipients"."revoked_at" IS NULL;