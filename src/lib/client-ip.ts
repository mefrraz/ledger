/**
 * Resolução do IP do cliente atrás do reverse proxy (NPM/nginx).
 *
 * O `X-Forwarded-For` pode ser manipulado pelo cliente: o primeiro valor é
 * controlado por quem faz o pedido. O valor confiável é o do salto mais
 * próximo do proxy (o último) ou, preferencialmente, o `X-Real-IP` definido
 * pelo NPM (`proxy_set_header X-Real-IP $remote_addr`). Nunca se usa o
 * primeiro valor do `X-Forwarded-For`.
 *
 * A app deve estar atrás do proxy (porta pública fechada/loopback); expor a
 * porta da app diretamente permite falsificar qualquer destes cabeçalhos.
 */

const IPV4_RE =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/** Valida/normaliza um candidato a IP (IPv4/IPv6, com porta opcional). */
export function normalizeIpCandidate(raw: string): string | null {
  let value = raw.trim();
  if (!value || value.length > 100) return null;
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1).trim();
  if (!value) return null;

  // [IPv6]:porto ou [IPv6]
  const bracketed = /^\[([0-9a-fA-F:.]+)\](?::\d{1,5})?$/.exec(value);
  if (bracketed) {
    value = bracketed[1];
  } else if (/^(?:\d{1,3}\.){3}\d{1,3}:\d{1,5}$/.test(value)) {
    // IPv4:porto (ex.: 10.0.0.1:54321)
    value = value.replace(/:\d{1,5}$/, "");
  }

  if (IPV4_RE.test(value)) return value;
  if (value.includes(":")) {
    const addr = value.split("%")[0];
    if (addr.length > 45 || !/^[0-9a-fA-F:.]+$/.test(addr)) return null;
    try {
      new URL(`http://[${addr}]/`);
      return addr.toLowerCase();
    } catch {
      return null;
    }
  }
  return null;
}

function lastValidIp(headerValue: string | null): string | null {
  if (!headerValue) return null;
  const parts = headerValue.split(",");
  for (let index = parts.length - 1; index >= 0; index--) {
    const ip = normalizeIpCandidate(parts[index]);
    if (ip) return ip;
  }
  return null;
}

/**
 * IP do cliente: `X-Real-IP` (definido pelo NPM) ou o último salto válido de
 * `X-Forwarded-For`. Nunca o primeiro valor de `X-Forwarded-For`. Devolve
 * `"unknown"` quando não há nenhum valor válido.
 */
export function getClientIpFromHeaders(headers: Headers): string {
  const realIp = lastValidIp(headers.get("x-real-ip"));
  if (realIp) return realIp;
  const forwarded = lastValidIp(headers.get("x-forwarded-for"));
  if (forwarded) return forwarded;
  return "unknown";
}

