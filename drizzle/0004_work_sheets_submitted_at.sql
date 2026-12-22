ALTER TABLE "work_sheets" ADD COLUMN "submitted_at" timestamp with time zone;--> statement-breakpoint
-- v10.8: backfill de `submitted_at` nas folhas já submetidas/validadas, com a
-- última atualização (ou criação). O trigger de `updated_at` é suspenso para
-- não alterar `updated_at` das linhas existentes durante a migração.
ALTER TABLE "work_sheets" DISABLE TRIGGER "work_sheets_updated_at";--> statement-breakpoint
UPDATE "work_sheets"
  SET "submitted_at" = COALESCE("updated_at", "created_at")
  WHERE "status" IN ('submitted', 'reviewed') AND "submitted_at" IS NULL;--> statement-breakpoint
ALTER TABLE "work_sheets" ENABLE TRIGGER "work_sheets_updated_at";
