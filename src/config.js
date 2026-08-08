import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "node:url";
import { buildSystemPrompt } from "./prompt.js";

const BRIDGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
dotenv.config({ path: path.join(BRIDGE_ROOT, ".env") });

function bool(value, fallback = false) {
  if (value === undefined || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

function list(value) {
  if (!value) return [];
  return value
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);
}

function int(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

const opencodePort = int(process.env.OPENCODE_PORT, 4096);

const config = {
  server: {
    port: int(process.env.PORT, 8787),
    host: process.env.HOST || "0.0.0.0",
  },
  security: {
    bridgeApiToken: process.env.BRIDGE_API_TOKEN || "",
    uazapiWebhookToken: process.env.UAZAPI_WEBHOOK_TOKEN || "",
  },
  owner: {
    allowedSenders: list(process.env.ALLOWED_SENDERS),
    number: process.env.OWNER_NUMBER || "",
    name: process.env.OWNER_NAME || "Owner",
  },
  agent: {
    name: process.env.AGENT_NAME || "Bridge",
  },
  uazapi: {
    baseUrl: (process.env.UAZAPI_BASE_URL || "").replace(/\/+$/, ""),
    token: process.env.UAZAPI_TOKEN || "",
  },
  webhook: {
    publicUrl: (process.env.WEBHOOK_PUBLIC_URL || "").replace(/\/+$/, ""),
  },
  groq: {
    apiKey: process.env.GROQ_API_KEY || "",
    transcribeModel: process.env.GROQ_TRANSCRIBE_MODEL || "whisper-large-v3-turbo",
    titleModel: process.env.GROQ_TITLE_MODEL || "llama-3.3-70b-versatile",
  },
  opencode: {
    baseUrl: (
      process.env.OPENCODE_BASE_URL ||
      `http://127.0.0.1:${opencodePort}`
    ).replace(/\/+$/, ""),
    username: process.env.OPENCODE_USERNAME || process.env.OPENCODE_SERVER_USERNAME || "opencode",
    password: process.env.OPENCODE_PASSWORD || process.env.OPENCODE_SERVER_PASSWORD || "",
    agent: process.env.OPENCODE_AGENT || undefined,
    model: process.env.OPENCODE_MODEL || undefined,
    fallbackModel: process.env.OPENCODE_FALLBACK_MODEL || "",
    fallbackModelLabel: process.env.OPENCODE_FALLBACK_MODEL_LABEL || "",
    requestTimeoutMs: int(process.env.OPENCODE_TIMEOUT_MS, 0),
  },
  behavior: {
    sendTyping: bool(process.env.SEND_TYPING, true),
    markRead: bool(process.env.MARK_READ, true),
    toolStatusCooldownMs: int(process.env.TOOL_STATUS_COOLDOWN_MS, 60000),
  },
  debounce: {
    ms: int(process.env.DEBOUNCE_MS, 10000),
    maxMs: int(process.env.DEBOUNCE_MAX_MS, 60000),
  },
  thinking: {
    enabled: bool(process.env.THINKING_ENABLED, true),
    afterMs: int(process.env.THINKING_AFTER_MS, 12000),
    get text() {
      const name = process.env.AGENT_NAME || "Bridge";
      return process.env.THINKING_TEXT || `> _${name} is thinking..._ 🤔`;
    },
  },
  permissions: {
    pollMs: int(process.env.PERM_POLL_MS, 1500),
    userTimeoutMs: int(process.env.PERM_USER_TIMEOUT_MS, 0),
  },
  heartbeat: {
    enabled: bool(process.env.HEARTBEAT_ENABLED, true),
    intervalMs: int(process.env.HEARTBEAT_INTERVAL_MS, 15 * 60 * 1000),
    text: process.env.HEARTBEAT_TEXT || "",
  },
  sessionWatch: {
    pollMs: int(process.env.SESSION_WATCH_POLL_MS, 3000),
  },
  split: {
    enabled: bool(process.env.SPLIT_ENABLED, true),
    separator: process.env.SPLIT_SEPARATOR || "<br>",
    delayMs: int(process.env.SPLIT_DELAY_MS, 1200),
  },
  stream: {
    enabled: bool(process.env.STREAM_NOTIFY_ENABLED, true),
  },
  boot: {
    notifyEnabled: bool(process.env.BOOT_NOTIFY_ENABLED, true),
    dedupMin: int(process.env.BOOT_NOTIFY_DEDUP_MIN, 10),
  },
  vault: {
    path: process.env.VAULT_PATH || path.join(BRIDGE_ROOT, "vault"),
    gitEnabled: bool(process.env.VAULT_GIT_ENABLED, false),
    gitBranch: process.env.VAULT_GIT_BRANCH || "main",
    syncLog: process.env.VAULT_SYNC_LOG || "/var/log/bridge-vault-sync.log",
    skillsRoot: process.env.SKILLS_ROOT || "",
  },
  // System prompt composed dynamically from bridge/prompts/*.md + registries.
  // Override entirely with WHATSAPP_SYSTEM_PROMPT env var.
  systemPrompt: {
    enabled: bool(process.env.WHATSAPP_SYSTEM_ENABLED, true),
    get text() {
      return buildSystemPrompt();
    },
  },
};

export function validateConfig() {
  const problems = [];
  if (!config.security.bridgeApiToken || config.security.bridgeApiToken === "change-this-token") {
    problems.push("BRIDGE_API_TOKEN not configured.");
  }
  if (!config.uazapi.baseUrl) problems.push("UAZAPI_BASE_URL missing.");
  if (!config.uazapi.token) problems.push("UAZAPI_TOKEN missing.");
  if (config.owner.allowedSenders.length === 0) problems.push("ALLOWED_SENDERS is empty.");
  if (!config.owner.number) problems.push("OWNER_NUMBER missing.");
  if (!config.vault.path) problems.push("VAULT_PATH missing.");
  if (config.vault.gitEnabled && !process.env.GITHUB_TOKEN) {
    problems.push("VAULT_GIT_ENABLED=true but GITHUB_TOKEN is not set.");
  }
  return problems;
}

export default config;
