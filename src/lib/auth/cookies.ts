/** Decide se os cookies de sessão usam prefixo/flag Secure (edge-safe). */
export function secureCookiesFromEnv(env: Record<string, string | undefined> = process.env): boolean | undefined {
  const url = env.APP_URL || env.NEXT_PUBLIC_APP_URL;
  if (url) return url.startsWith("https://");
  if (env.NODE_ENV === "production") return true;
  return undefined;
}
