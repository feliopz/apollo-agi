import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import config from "./config.js";
import { tools as uazTools } from "./uazapi.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "..", "data");
const BOOT_MARK = path.join(DATA_DIR, "boot-notify.json");

/**
 * Envia uma mensagem de status ao dono (sempre travado no destino do dono pela
 * camada uazapi). Tolerante a falha — nunca derruba o processo.
 * @param {string} text
 */
export async function notifyOwner(text) {
  if (!text) return { ok: false, error: "texto vazio" };
  try {
    await uazTools.sendText({ text });
    return { ok: true };
  } catch (e) {
    console.warn(`[status] falha ao notificar dono: ${e.message}`);
    return { ok: false, error: e.message };
  }
}

/**
 * Aviso de boot da Bridge. Idempotente por janela (dedupMin): evita spam quando
 * várias réplicas/restarts sobem em sequência.
 */
export async function notifyBoot() {
  if (!config.boot.notifyEnabled) return;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const now = Date.now();
    const windowMs = Math.max(0, config.boot.dedupMin) * 60 * 1000;
    let last = 0;
    try {
      last = JSON.parse(fs.readFileSync(BOOT_MARK, "utf8")).at || 0;
    } catch {
      /* sem marca anterior */
    }
    if (windowMs > 0 && now - last < windowMs) {
      console.log("[status] boot notify suprimido (janela de dedup)");
      return;
    }
    fs.writeFileSync(BOOT_MARK, JSON.stringify({ at: now }));
    const ver = process.env.BRIDGE_VERSION || process.env.GIT_COMMIT || "";
    const tail = ver ? ` (${String(ver).slice(0, 8)})` : "";
    await notifyOwner(`⚙️ Inicializando a bridge${tail}...`);
  } catch (e) {
    console.warn(`[status] notifyBoot erro: ${e.message}`);
  }
}

export default { notifyOwner, notifyBoot };
