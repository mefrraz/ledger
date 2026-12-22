#!/usr/bin/env node
// Healthcheck da app Ledger.
// Usa /api/health (200 = OK; 503 = BD em baixo). Se a rota nao existir (404),
// tenta /auth/login e / como alternativa.

const base = `http://127.0.0.1:${process.env.PORT || 3000}`;
const paths = ["/api/health", "/auth/login", "/"];

for (const path of paths) {
  try {
    const res = await fetch(base + path, {
      redirect: "manual",
      signal: AbortSignal.timeout(3000),
    });
    if (res.status >= 200 && res.status < 400) {
      process.exit(0);
    }
    if (res.status !== 404) {
      process.exit(1);
    }
  } catch {
    // tenta o caminho seguinte
  }
}

process.exit(1);
