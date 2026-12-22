/**
 * Carrega @node-rs/argon2 (módulo nativo .node).
 * O pacote está em `experimental.serverComponentsExternalPackages` no
 * next.config.js, pelo que o webpack não tenta empacotar o binário nativo.
 */
import * as argon2 from "@node-rs/argon2";

type Argon2Api = typeof argon2;

export function getArgon2(): Argon2Api {
  return argon2;
}
