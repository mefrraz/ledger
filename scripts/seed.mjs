#!/usr/bin/env node
/**
 * Seed genérico de demonstração (opcional, idempotente, não destrutivo).
 * Não contém dados reais nem referências a EQX: usa nomes "Demonstração" e
 * emails @example.com. Cria 2 clientes, 3 obras, 3 trabalhadores e folhas
 * de exemplo para o trabalhador 1.
 *
 * Uso: npm run db:seed
 * Password dos trabalhadores criados: env SEED_PASSWORD (política v10.7: mín. 10,
 * pelo menos 3 de minúsculas/maiúsculas/números/símbolos) ou aleatória
 * (impressa uma única vez no output). Se o utilizador já existir, não altera
 * a password nem dados existentes.
 */
import crypto from "node:crypto";
import { loadEnv } from "./lib/env.mjs";
import { createPool } from "./lib/db.mjs";
import { hashPassword } from "./lib/argon2.mjs";

const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

function mondayOf(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay();
  const diff = (day + 6) % 7;
  d.setUTCDate(d.getUTCDate() - diff);
  return d;
}

function addDays(date, days) {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

async function main() {
  loadEnv();
  const now = new Date();
  const thisMonday = mondayOf(now);
  const lastMonday = addDays(thisMonday, -7);

  let seedPassword = process.env.SEED_PASSWORD;
  if (seedPassword) {
    const classes =
      (/[a-z]/.test(seedPassword) ? 1 : 0) +
      (/[A-Z]/.test(seedPassword) ? 1 : 0) +
      (/[0-9]/.test(seedPassword) ? 1 : 0) +
      (/[^A-Za-z0-9\s]/.test(seedPassword) ? 1 : 0);
    if (
      seedPassword.length < 10 ||
      seedPassword.length > 128 ||
      classes < 3
    ) {
      console.error(
        "[erro] SEED_PASSWORD deve ter 10 a 128 caracteres e incluir pelo menos 3 de: minúsculas, maiúsculas, números e símbolos."
      );
      process.exit(1);
    }
  }
  if (!seedPassword) seedPassword = `Ledger-${crypto.randomBytes(9).toString("base64url")}9!`;

  const pool = createPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // ── Clientes ──
    const clientIds = {};
    for (const name of ["Cliente Demonstração A", "Cliente Demonstração B"]) {
      const found = await client.query(`SELECT id FROM clients WHERE name = $1 ORDER BY created_at LIMIT 1`, [name]);
      if (found.rowCount > 0) clientIds[name] = found.rows[0].id;
      else {
        const inserted = await client.query(`INSERT INTO clients (name) VALUES ($1) RETURNING id`, [name]);
        clientIds[name] = inserted.rows[0].id;
      }
    }

    // ── Obras ──
    const projectDefs = [
      { name: "Obra Demonstração 1", number: "DEMO-001", client: "Cliente Demonstração A", location: "Local A" },
      { name: "Obra Demonstração 2", number: "DEMO-002", client: "Cliente Demonstração A", location: "Local B" },
      { name: "Obra Demonstração 3", number: "DEMO-003", client: "Cliente Demonstração B", location: "Local C" },
    ];
    const projectIds = {};
    for (const def of projectDefs) {
      const found = await client.query(`SELECT id FROM projects WHERE name = $1 ORDER BY created_at LIMIT 1`, [def.name]);
      if (found.rowCount > 0) projectIds[def.name] = found.rows[0].id;
      else {
        const inserted = await client.query(
          `INSERT INTO projects (name, number, client_id, location) VALUES ($1, $2, $3, $4) RETURNING id`,
          [def.name, def.number, clientIds[def.client], def.location]
        );
        projectIds[def.name] = inserted.rows[0].id;
      }
    }

    // ── Trabalhadores ──
    const workerDefs = [
      { email: "demo.trabalhador1@example.com", name: "Trabalhador Demonstração 1", project: "Obra Demonstração 1" },
      { email: "demo.trabalhador2@example.com", name: "Trabalhador Demonstração 2", project: "Obra Demonstração 1" },
      { email: "demo.trabalhador3@example.com", name: "Trabalhador Demonstração 3", project: "Obra Demonstração 3" },
    ];
    const workers = [];
    let createdWorkers = 0;
    for (const def of workerDefs) {
      const existing = await client.query(
        `SELECT u.id FROM users u WHERE lower(u.email) = lower($1)`,
        [def.email]
      );
      let id;
      if (existing.rowCount > 0) {
        id = existing.rows[0].id;
      } else {
        const hash = await hashPassword(seedPassword);
        const inserted = await client.query(
          `INSERT INTO users (email, password_hash, email_verified_at) VALUES ($1, $2, now()) RETURNING id`,
          [def.email, hash]
        );
        id = inserted.rows[0].id;
        await client.query(
          `INSERT INTO profiles (id, full_name, email, role, onboarded)
           VALUES ($1, $2, $3, 'worker', true)
           ON CONFLICT (id) DO NOTHING`,
          [id, def.name, def.email]
        );
        createdWorkers++;
      }
      workers.push({ ...def, id });

      // Atribuição aprovada à obra
      await client.query(
        `INSERT INTO worker_projects (worker_id, project_id, status)
         VALUES ($1, $2, 'approved')
         ON CONFLICT (worker_id, project_id) DO NOTHING`,
        [id, projectIds[def.project]]
      );
    }

    // ── Folhas de exemplo para o trabalhador 1 ──
    const worker = workers[0];
    const project = projectDefs[0];
    const sheetDefs = [
      { monday: lastMonday, status: "submitted", label: "Semana passada" },
      { monday: thisMonday, status: "draft", label: "Semana atual" },
    ];
    let createdSheets = 0;

    for (const def of sheetDefs) {
      const weekStart = isoDate(def.monday);
      const weekEnd = isoDate(addDays(def.monday, 5));
      // v10.13: folhas submetidas recebem data de submissao (sabado, 17:00 UTC
      // dessa semana); rascunhos ficam a null, alinhado com o backend/API.
      const submittedAt =
        def.status === "submitted"
          ? new Date(`${isoDate(addDays(def.monday, 5))}T17:00:00.000Z`)
          : null;
      const existing = await client.query(
        `SELECT id FROM work_sheets WHERE worker_id = $1 AND week_start = $2 AND project_id = $3`,
        [worker.id, weekStart, projectIds[project.name]]
      );
      let sheetId;
      if (existing.rowCount > 0) {
        sheetId = existing.rows[0].id;
      } else {
        const inserted = await client.query(
          `INSERT INTO work_sheets (worker_id, week_start, week_end, client, work_number, project_id, status, submitted_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [
            worker.id,
            weekStart,
            weekEnd,
            "Cliente Demonstração A",
            project.number,
            projectIds[project.name],
            def.status,
            submittedAt,
          ]
        );
        sheetId = inserted.rows[0].id;
        createdSheets++;
      }

      const entryCount = await client.query(`SELECT count(*)::int AS n FROM work_entries WHERE sheet_id = $1`, [sheetId]);
      if (entryCount.rows[0].n === 0) {
        const entries = [
          { day: "monday", shift: "morning", date: isoDate(def.monday), work_type: "new_installation", desc: "Trabalho de demonstração: montagem inicial", start: "08:00", end: "12:00" },
          { day: "monday", shift: "afternoon", date: isoDate(def.monday), work_type: "installation_continuation", desc: "Trabalho de demonstração: continuação", start: "13:00", end: "17:00" },
          { day: "tuesday", shift: "morning", date: isoDate(addDays(def.monday, 1)), work_type: "preventive_maintenance", desc: "Trabalho de demonstração: manutenção preventiva", start: "08:00", end: "12:00" },
          { day: "wednesday", shift: "morning", date: isoDate(addDays(def.monday, 2)), work_type: "corrective_maintenance", desc: "Trabalho de demonstração: manutenção corretiva", start: "08:30", end: "12:30" },
        ];
        for (const e of entries) {
          await client.query(
            `INSERT INTO work_entries (sheet_id, day, shift, work_description, work_type, date, evaluation, signature, observations, start_time, end_time)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [sheetId, e.day, e.shift, e.desc, e.work_type, e.date, "Bom", "TD", "", e.start, e.end]
          );
        }
      }
    }

    await client.query("COMMIT");

    console.log("[db:seed] Seed de demonstração concluído.");
    console.log(`  clientes: 2 | obras: ${projectDefs.length} | trabalhadores: ${workerDefs.length} (criados: ${createdWorkers}) | folhas novas: ${createdSheets}`);
    console.log(`  workers: ${workerDefs.map((w) => w.email).join(", ")}`);
    if (createdWorkers > 0) {
      console.log(`  password dos trabalhadores criados: ${seedPassword}`);
      console.log("  (guarda-a agora; não volta a ser mostrada. Podes defini-la com SEED_PASSWORD.)");
    }
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[db:seed] Falhou:", err?.message || err);
  process.exit(1);
});
