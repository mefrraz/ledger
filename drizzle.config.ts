import { existsSync } from "node:fs";
import { config as loadEnv } from "dotenv";
import { defineConfig } from "drizzle-kit";

// Carrega .env.local e .env (sem sobrepor variáveis já definidas no ambiente).
for (const file of [".env.local", ".env"]) {
  if (existsSync(file)) loadEnv({ path: file, override: false, quiet: true });
}

export default defineConfig({
  schema: "./src/lib/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  dbCredentials: {
    url:
      process.env.DATABASE_URL ||
      "postgresql://ledger:ledger@localhost:5432/ledger",
  },
  strict: true,
  verbose: true,
});
