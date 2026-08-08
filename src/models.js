import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "..", "data");
const MODELS_FILE = path.join(DATA_DIR, "models.json");
const STATE_FILE = path.join(DATA_DIR, "model.json");

// ---------------------------------------------------------------------------
// Dynamic catalog — loaded from data/models.json (no rebuild needed).
// ---------------------------------------------------------------------------
function loadCatalog() {
  try {
    return JSON.parse(fs.readFileSync(MODELS_FILE, "utf8"));
  } catch {
    return { defaultMode: "chat", modes: {}, modeAliases: {}, catalog: [] };
  }
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

// ---------------------------------------------------------------------------
// Public accessors — always re-read catalog for hot-reload support.
// ---------------------------------------------------------------------------

export function getCatalog() {
  return loadCatalog();
}

export function getModes() {
  return loadCatalog().modes || {};
}

export function getModeAliases() {
  return loadCatalog().modeAliases || {};
}

export function getModels() {
  return loadCatalog().catalog || [];
}

export function listModes() {
  return Object.values(getModes());
}

function resolveModeId(modeId) {
  if (!modeId) return loadCatalog().defaultMode || "chat";
  const modes = getModes();
  if (modes[modeId]) return modeId;
  const aliases = getModeAliases();
  if (aliases[modeId]) return aliases[modeId];
  return loadCatalog().defaultMode || "chat";
}

export function getMode(modeId) {
  const modes = getModes();
  const resolved = resolveModeId(modeId);
  return modes[resolved] || Object.values(modes)[0] || null;
}

export function defaultModel() {
  const catalog = getModels();
  return catalog.find((m) => m.default) || catalog[0] || null;
}

export function findModel(id) {
  if (!id) return null;
  const catalog = getModels();
  return catalog.find((m) => m.id === id) || null;
}

export function getCurrentMode() {
  const saved = loadState();
  return getMode(saved.mode);
}

export function getCurrentAgent() {
  return getCurrentMode()?.agent || "build";
}

export function getCurrentModel() {
  const saved = loadState();
  const mode = getCurrentMode();

  if (saved.id) {
    const m = findModel(saved.id);
    if (m) return m;
  }

  if (mode?.modelId) {
    const fromMode = findModel(mode.modelId);
    if (fromMode) return fromMode;
  }

  return defaultModel();
}

export function setCurrentModel(id) {
  const m = findModel(id);
  if (!m) throw new Error(`Unknown model: ${id}`);
  const saved = loadState();
  saveState({ ...saved, id: m.id, mode: m.mode || saved.mode, at: Date.now() });
  return m;
}

/** Infers best mode from a task description string. */
export function inferModeFromTask(description = "") {
  const d = String(description).toLowerCase();
  const modes = getModes();
  for (const [id, mode] of Object.entries(modes)) {
    if (!mode.inferKeywords) continue;
    const pattern = new RegExp(mode.inferKeywords.join("|"), "i");
    if (pattern.test(d)) return id;
  }
  return loadCatalog().defaultMode || "chat";
}

export function setModelMode(modeId, meta = {}) {
  let resolved = modeId;
  if (modeId === "auto") {
    resolved = inferModeFromTask(meta.task || meta.reason || "");
  }
  const mode = getMode(resolved);
  if (!mode) throw new Error(`Unknown mode: "${resolved}"`);
  const m = findModel(mode.modelId);
  if (!m) throw new Error(`Model for mode "${resolved}" not configured: ${mode.modelId}`);

  const saved = loadState();
  saveState({
    ...saved,
    mode: mode.id,
    id: m.id,
    lastSwitchReason: meta.reason || meta.task || null,
    at: Date.now(),
  });

  return {
    mode: mode.id,
    mode_label: mode.label,
    agent: mode.agent,
    model: m,
    inferred: modeId === "auto",
    task: meta.task || null,
  };
}

export function getModelStatus() {
  const saved = loadState();
  const mode = getCurrentMode();
  const model = getCurrentModel();
  return {
    mode: mode?.id,
    mode_label: mode?.label,
    mode_description: mode?.description,
    agent: mode?.agent,
    model_id: model?.id,
    model_name: model?.name,
    model_price: model?.price,
    last_switch_reason: saved.lastSwitchReason || null,
    switched_at: saved.at || null,
    available_modes: listModes().map((m) => ({
      id: m.id,
      label: m.label,
      description: m.description,
      agent: m.agent,
      model_id: m.modelId,
      model_name: findModel(m.modelId)?.name,
    })),
  };
}

// Kept for backward compat with webhook.js (models.getCurrentModel / models.getCurrentAgent)
export const MODELS = getModels();
export const MODES = getModes();
export const DEFAULT_MODE_ID = loadCatalog().defaultMode || "chat";

export default {
  getCatalog,
  getModes,
  getModels,
  listModes,
  getMode,
  findModel,
  defaultModel,
  inferModeFromTask,
  getCurrentMode,
  getCurrentAgent,
  getCurrentModel,
  setCurrentModel,
  setModelMode,
  getModelStatus,
};
