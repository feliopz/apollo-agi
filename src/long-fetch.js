import { Agent } from "undici";

/** Sem limite de body/headers — evita corte em ~300s do fetch padrão do Node. */
const agent = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

export function longFetch(url, init = {}) {
  return fetch(url, { ...init, dispatcher: agent });
}
