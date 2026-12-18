import NextAuth from "next-auth";
import { authConfig } from "./config";

/** Instância Auth.js v5 (handlers para a rota /api/auth/[...nextauth]). */
export const { handlers, auth, signIn, signOut } = NextAuth(authConfig);
