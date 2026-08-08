import config from "./config.js";

/**
 * Regex para tags <br> (variantes comuns, com espaços). Separador de balões.
 * Captura também <<br>, <br>< e <br> com espaços ao redor de "br".
 */
const BR_TAG_RE = /\s*<*\s*<\s*br\s*\/?\s*>\s*<*\s*/gi;

/**
 * Remove fragmentos de <br> incompletos / sobrando após o split.
 */
function sanitizeBalloon(text) {
  return String(text ?? "")
    .trim()
    // tag completa (com espaços) que escapou do split
    .replace(/<\s*br\s*\/?\s*>/gi, "")
    // fragmentos parciais nas pontas
    .replace(/<\s*br\s*\/?\s*$/i, "") // "...<br" no fim
    .replace(/^\s*br\s*\/?\s*>/i, "") // "br>..." no início
    .replace(/^[<>]+\s*/g, "") // "<" ou ">" órfãos no início
    .replace(/\s*[<>]+$/g, "") // "<" ou ">" órfãos no fim
    .trim();
}

/**
 * Divide a resposta do agente em "balões" do WhatsApp.
 *
 * Regras:
 *  - Split por <br> (e variantes <br/>, <br />), case-insensitive.
 *  - Quebras de linha normais (\n) são PRESERVADAS dentro de cada balão.
 *  - Fragmentos de tag incompletos (<, br>, etc.) são removidos de cada balão.
 *  - Balões vazios são descartados.
 *
 * @param {string} text resposta do agente
 * @returns {string[]} lista de balões (1+)
 */
export function splitIntoBalloons(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return [];

  if (!config.split.enabled) return [sanitizeBalloon(raw)].filter(Boolean);

  const sep = (config.split.separator || "<br>").trim();
  let parts;

  // Separador padrão ou equivalente a <br>: regex dedicada (mais robusta).
  if (/^<br\s*\/?>$/i.test(sep)) {
    parts = raw.split(BR_TAG_RE);
  } else {
    const escaped = sep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`\\s*${escaped}\\s*`, "gi");
    parts = raw.split(re);
  }

  return parts.map(sanitizeBalloon).filter(Boolean);
}

/**
 * Pequeno utilitário de sleep.
 */
export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export default { splitIntoBalloons, sleep };
