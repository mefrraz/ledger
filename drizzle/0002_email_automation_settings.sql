CREATE TABLE "email_automation_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"cron_schedule" text DEFAULT '0 9 * * *' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	"last_run_at" timestamp with time zone,
	"last_run_status" text,
	"last_run_detail" text,
	"last_run_mode" text,
	"last_scheduled_slot" text,
	CONSTRAINT "email_automation_settings_singleton_check" CHECK ("email_automation_settings"."id" = 1),
	CONSTRAINT "email_automation_settings_cron_schedule_length_check" CHECK (char_length("email_automation_settings"."cron_schedule") BETWEEN 1 AND 100),
	CONSTRAINT "email_automation_settings_last_run_status_check" CHECK ("email_automation_settings"."last_run_status" IS NULL OR "email_automation_settings"."last_run_status" IN ('running', 'success', 'partial', 'error', 'skipped')),
	CONSTRAINT "email_automation_settings_last_run_mode_check" CHECK ("email_automation_settings"."last_run_mode" IS NULL OR "email_automation_settings"."last_run_mode" IN ('scheduled', 'manual')),
	CONSTRAINT "email_automation_settings_last_scheduled_slot_length_check" CHECK ("email_automation_settings"."last_scheduled_slot" IS NULL OR char_length("email_automation_settings"."last_scheduled_slot") <= 20)
);
--> statement-breakpoint
ALTER TABLE "email_automation_settings" ADD CONSTRAINT "email_automation_settings_updated_by_profiles_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;