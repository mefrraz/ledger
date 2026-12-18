-- ============================================================
-- Triggers locais equivalentes aos do Supabase (v10.5)
-- - updated_at automático em users/profiles/clients/projects/work_sheets/work_entries
-- - notificações de submissão de folha (insert e update -> submitted)
-- Nota: o Supabase usa pg_net para email em tempo real; no modo local o envio
-- é feito por polling ao endpoint /api/cron/notify-emails (ver CONTRACT.md).
-- ============================================================

CREATE OR REPLACE FUNCTION "set_updated_at"()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "users_updated_at" ON "users";
CREATE TRIGGER "users_updated_at"
  BEFORE UPDATE ON "users"
  FOR EACH ROW EXECUTE FUNCTION "set_updated_at"();

DROP TRIGGER IF EXISTS "profiles_updated_at" ON "profiles";
CREATE TRIGGER "profiles_updated_at"
  BEFORE UPDATE ON "profiles"
  FOR EACH ROW EXECUTE FUNCTION "set_updated_at"();

DROP TRIGGER IF EXISTS "clients_updated_at" ON "clients";
CREATE TRIGGER "clients_updated_at"
  BEFORE UPDATE ON "clients"
  FOR EACH ROW EXECUTE FUNCTION "set_updated_at"();

DROP TRIGGER IF EXISTS "projects_updated_at" ON "projects";
CREATE TRIGGER "projects_updated_at"
  BEFORE UPDATE ON "projects"
  FOR EACH ROW EXECUTE FUNCTION "set_updated_at"();

DROP TRIGGER IF EXISTS "work_sheets_updated_at" ON "work_sheets";
CREATE TRIGGER "work_sheets_updated_at"
  BEFORE UPDATE ON "work_sheets"
  FOR EACH ROW EXECUTE FUNCTION "set_updated_at"();

DROP TRIGGER IF EXISTS "work_entries_updated_at" ON "work_entries";
CREATE TRIGGER "work_entries_updated_at"
  BEFORE UPDATE ON "work_entries"
  FOR EACH ROW EXECUTE FUNCTION "set_updated_at"();

-- Notificação quando uma folha passa a 'submitted' por UPDATE.
CREATE OR REPLACE FUNCTION "notify_sheet_submitted"()
RETURNS TRIGGER
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  worker_name TEXT;
BEGIN
  IF OLD.status IS DISTINCT FROM NEW.status AND NEW.status = 'submitted' THEN
    SELECT full_name INTO worker_name FROM profiles WHERE id = NEW.worker_id;
    INSERT INTO notifications (type, message, worker_id, sheet_id)
    VALUES ('sheet_submitted', COALESCE(worker_name, 'Trabalhador') || ' submeteu a folha da semana ' || NEW.week_start, NEW.worker_id, NEW.id);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "on_sheet_submitted" ON "work_sheets";
CREATE TRIGGER "on_sheet_submitted"
  AFTER UPDATE ON "work_sheets"
  FOR EACH ROW EXECUTE FUNCTION "notify_sheet_submitted"();

-- Notificação quando uma folha é criada já como 'submitted'.
CREATE OR REPLACE FUNCTION "notify_sheet_inserted"()
RETURNS TRIGGER
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  worker_name TEXT;
BEGIN
  IF NEW.status = 'submitted' THEN
    SELECT full_name INTO worker_name FROM profiles WHERE id = NEW.worker_id;
    INSERT INTO notifications (type, message, worker_id, sheet_id)
    VALUES ('sheet_submitted', COALESCE(worker_name, 'Trabalhador') || ' submeteu a folha da semana ' || NEW.week_start, NEW.worker_id, NEW.id);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "on_sheet_inserted" ON "work_sheets";
CREATE TRIGGER "on_sheet_inserted"
  AFTER INSERT ON "work_sheets"
  FOR EACH ROW EXECUTE FUNCTION "notify_sheet_inserted"();
