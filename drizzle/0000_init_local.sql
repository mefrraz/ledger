CREATE TABLE "api_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"client_name" text NOT NULL,
	"key_hash" text NOT NULL,
	"role" text DEFAULT 'read' NOT NULL,
	"revoked" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now(),
	"last_used_at" timestamp with time zone,
	CONSTRAINT "api_keys_key_hash_unique" UNIQUE("key_hash"),
	CONSTRAINT "api_keys_role_check" CHECK ("api_keys"."role" IN ('read', 'admin'))
);
--> statement-breakpoint
CREATE TABLE "clients" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"logo_url" text,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "invite_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"full_name" text NOT NULL,
	"token" text NOT NULL,
	"created_by" uuid,
	"used_at" timestamp with time zone,
	"expires_at" timestamp with time zone DEFAULT now() + interval '7 days' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "invite_tokens_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "invites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL,
	"label" text,
	"expires_at" timestamp with time zone,
	"created_by" uuid,
	"used_by" uuid,
	"used_at" timestamp with time zone,
	"role" text DEFAULT 'worker' NOT NULL,
	"requires_approval" boolean DEFAULT false NOT NULL,
	"project_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "invites_code_unique" UNIQUE("code"),
	CONSTRAINT "invites_role_check" CHECK ("invites"."role" IN ('worker', 'admin'))
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" text DEFAULT 'sheet_submitted' NOT NULL,
	"message" text NOT NULL,
	"worker_id" uuid,
	"sheet_id" uuid,
	"read" boolean DEFAULT false,
	"emailed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "password_reset_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "password_reset_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "profiles" (
	"id" uuid PRIMARY KEY NOT NULL,
	"full_name" text NOT NULL,
	"email" text,
	"role" text DEFAULT 'worker' NOT NULL,
	"company" text,
	"external_ref" text,
	"onboarded" boolean DEFAULT false,
	"requires_approval" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "profiles_role_check" CHECK ("profiles"."role" IN ('worker', 'admin', 'hr'))
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"number" text,
	"client_id" uuid,
	"location" text,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE "rubricas" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bucket" text DEFAULT 'rubricas' NOT NULL,
	"path" text NOT NULL,
	"owner_id" uuid,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"is_public" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rubricas_bucket_path_unique" UNIQUE("bucket","path")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"password_hash" text NOT NULL,
	"disabled" boolean DEFAULT false NOT NULL,
	"token_version" integer DEFAULT 0 NOT NULL,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "weekly_email_log" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"worker_id" uuid,
	"week_start" date NOT NULL,
	"email_type" text NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "weekly_email_log_worker_week_type_unique" UNIQUE("worker_id","week_start","email_type"),
	CONSTRAINT "weekly_email_log_email_type_check" CHECK ("weekly_email_log"."email_type" IN ('reminder', 'stats', 'reminder_friday'))
);
--> statement-breakpoint
CREATE TABLE "work_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sheet_id" uuid NOT NULL,
	"day" text NOT NULL,
	"work_description" text DEFAULT '',
	"work_type" text DEFAULT '',
	"date" date,
	"evaluation" text DEFAULT '',
	"signature" text DEFAULT '',
	"signature_url" text,
	"observations" text DEFAULT '',
	"shift" text DEFAULT 'morning' NOT NULL,
	"start_time" time,
	"end_time" time,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "work_entries_day_check" CHECK ("work_entries"."day" IN ('monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday')),
	CONSTRAINT "work_entries_work_type_check" CHECK ("work_entries"."work_type" IN ('', 'new_installation', 'installation_continuation', 'preventive_maintenance', 'corrective_maintenance')),
	CONSTRAINT "work_entries_shift_check" CHECK ("work_entries"."shift" IN ('morning', 'afternoon'))
);
--> statement-breakpoint
CREATE TABLE "work_sheets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"worker_id" uuid NOT NULL,
	"week_start" date NOT NULL,
	"week_end" date NOT NULL,
	"client" text NOT NULL,
	"work_number" text DEFAULT '' NOT NULL,
	"project_id" uuid,
	"status" text DEFAULT 'draft',
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now(),
	"updated_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "work_sheets_worker_week_project_unique" UNIQUE("worker_id","week_start","project_id"),
	CONSTRAINT "work_sheets_status_check" CHECK ("work_sheets"."status" IN ('draft', 'submitted', 'reviewed'))
);
--> statement-breakpoint
CREATE TABLE "worker_projects" (
	"worker_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"status" text DEFAULT 'approved' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now(),
	CONSTRAINT "worker_projects_worker_id_project_id_pk" PRIMARY KEY("worker_id","project_id"),
	CONSTRAINT "worker_projects_status_check" CHECK ("worker_projects"."status" IN ('pending', 'approved'))
);
--> statement-breakpoint
ALTER TABLE "invite_tokens" ADD CONSTRAINT "invite_tokens_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invites" ADD CONSTRAINT "invites_created_by_profiles_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invites" ADD CONSTRAINT "invites_used_by_profiles_id_fk" FOREIGN KEY ("used_by") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_worker_id_profiles_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_sheet_id_work_sheets_id_fk" FOREIGN KEY ("sheet_id") REFERENCES "public"."work_sheets"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "password_reset_tokens" ADD CONSTRAINT "password_reset_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "profiles" ADD CONSTRAINT "profiles_id_users_id_fk" FOREIGN KEY ("id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_client_id_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."clients"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rubricas" ADD CONSTRAINT "rubricas_owner_id_profiles_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "weekly_email_log" ADD CONSTRAINT "weekly_email_log_worker_id_profiles_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_entries" ADD CONSTRAINT "work_entries_sheet_id_work_sheets_id_fk" FOREIGN KEY ("sheet_id") REFERENCES "public"."work_sheets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_sheets" ADD CONSTRAINT "work_sheets_worker_id_profiles_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_sheets" ADD CONSTRAINT "work_sheets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "worker_projects" ADD CONSTRAINT "worker_projects_worker_id_profiles_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "worker_projects" ADD CONSTRAINT "worker_projects_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_invite_tokens_email" ON "invite_tokens" USING btree ("email");--> statement-breakpoint
CREATE INDEX "idx_invites_expires" ON "invites" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "idx_notifications_read_created" ON "notifications" USING btree ("read","created_at");--> statement-breakpoint
CREATE INDEX "idx_notifications_emailed" ON "notifications" USING btree ("emailed_at");--> statement-breakpoint
CREATE INDEX "idx_password_reset_tokens_user" ON "password_reset_tokens" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_password_reset_tokens_expires" ON "password_reset_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "profiles_external_ref_unique" ON "profiles" USING btree ("external_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "profiles_email_lower_unique" ON "profiles" USING btree (lower("email"));--> statement-breakpoint
CREATE INDEX "idx_profiles_role" ON "profiles" USING btree ("role");--> statement-breakpoint
CREATE INDEX "idx_projects_client" ON "projects" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "idx_projects_name" ON "projects" USING btree ("name");--> statement-breakpoint
CREATE INDEX "idx_rubricas_owner" ON "rubricas" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "idx_weekly_email_log_worker" ON "weekly_email_log" USING btree ("worker_id","week_start");--> statement-breakpoint
CREATE INDEX "idx_work_entries_sheet" ON "work_entries" USING btree ("sheet_id");--> statement-breakpoint
CREATE INDEX "idx_work_entries_day_shift" ON "work_entries" USING btree ("sheet_id","day","shift");--> statement-breakpoint
CREATE INDEX "idx_work_sheets_worker" ON "work_sheets" USING btree ("worker_id","week_start");--> statement-breakpoint
CREATE INDEX "idx_work_sheets_status" ON "work_sheets" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_work_sheets_project" ON "work_sheets" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "idx_work_sheets_week_start" ON "work_sheets" USING btree ("week_start");--> statement-breakpoint
CREATE INDEX "idx_worker_projects_status" ON "worker_projects" USING btree ("status");--> statement-breakpoint
CREATE INDEX "idx_worker_projects_project" ON "worker_projects" USING btree ("project_id");