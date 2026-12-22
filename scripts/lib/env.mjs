/**
 * Carrega variáveis de ambiente para os scripts (Node 20+).
 * Ordem: variáveis já definidas no processo > .env.local > .env.
 * Em Docker/compose as variáveis vêm do ambiente e não é preciso ficheiro.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import dotenv from "dotenv";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export function loadEnv() {
  for (const file of [".env.local", ".env"]) {
    const full = path.join(REPO_ROOT, file);
    if (existsSync(full)) {
      dotenv.config({ path: full, override: false, quiet: true });
    }
  }
  return process.env;
}

export function requireEnv(name, hint = "") {
  const value = process.env[name];
  if (!value || !value.trim()) {
    console.error(`[erro] ${name} não está definido.${hint ? " " + hint : ""}`);
    process.exit(1);
  }
  return value.trim();
}
