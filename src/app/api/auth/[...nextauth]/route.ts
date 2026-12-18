/**
 * Auth.js v5 route handler (Credentials + JWT).
 * GET/POST /api/auth/* (signin, signout, session, csrf, callback).
 */
import { handlers } from "@/lib/auth";

export const { GET, POST } = handlers;

// Auth.js usa bcrypt/argon2 e acesso à BD: runtime Node.js (não edge).
export const runtime = "nodejs";
