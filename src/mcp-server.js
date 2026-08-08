#!/usr/bin/env node
/**
 * MCP server (stdio) do Apollo — expõe as tools do WhatsApp como tools NATIVAS
 * do OpenCode. O OpenCode spawna este processo e fala MCP por stdin/stdout.
 *
 * TUDO é gerado dinamicamente a partir de bridge/tools/registry.json (fonte
 * única de verdade). Cada tool faz POST/GET para a Bridge (/tools/*), que tem
 * a trava de destino (só envia para o dono). Logs vão SEMPRE para stderr
 * (stdout é reservado para o protocolo MCP).
 *
 * Config (env):
 *   APOLLO_TOOLS_BASE_URL  (default http://127.0.0.1:8787)
 *   APOLLO_TOOLS_TOKEN     (header x-bridge-token)
 *   OWNER_CONTACT_KEY      (injeta contact_key nas tools com ownerKey:true)
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REGISTRY_PATH = path.join(__dirname, "..", "tools", "registry.json");

const BASE_URL = (process.env.APOLLO_TOOLS_BASE_URL || "http://127.0.0.1:8787").replace(
  /\/+$/,
  "",
);
const TOKEN = process.env.APOLLO_TOOLS_TOKEN || "";

const OWNER_CONTACT_KEY =
  process.env.OWNER_CONTACT_KEY ||
  (process.env.OWNER_NUMBER ? `${process.env.OWNER_NUMBER}@s.whatsapp.net` : "");

function log(...args) {
  process.stderr.write(`[apollo-mcp] ${args.join(" ")}\n`);
}

async function callBridge(p, body, method) {
  const isGet = (method || (body === null ? "GET" : "POST")) === "GET";
  const res = await fetch(`${BASE_URL}${p}`, {
    method: isGet ? "GET" : "POST",
    headers: {
      ...(isGet ? {} : { "Content-Type": "application/json" }),
      "x-bridge-token": TOKEN,
    },
    ...(isGet ? {} : { body: JSON.stringify(body || {}) }),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok || (data && data.ok === false)) {
    const msg = (data && data.error) || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".zip": "application/zip",
};

/**
 * Resolve o campo `file` das tools de mídia (URL/dataURL/base64/caminho local).
 */
async function resolveFile(file, fallbackMime) {
  const v = String(file || "").trim();
  if (!v) throw new Error("'file' é obrigatório (URL, caminho local ou base64).");
  if (/^https?:\/\//i.test(v) || v.startsWith("data:")) return v;

  const looksLikePath =
    v.startsWith("/") || v.startsWith("./") || v.startsWith("~") || /^[\w./-]+\.[a-z0-9]{2,4}$/i.test(v);

  if (looksLikePath) {
    let p = v.startsWith("~") ? path.join(process.env.HOME || "/root", v.slice(1)) : v;
    p = path.resolve(p);
    try {
      const buf = await fs.readFile(p);
      const ext = path.extname(p).toLowerCase();
      const mime = MIME_BY_EXT[ext] || fallbackMime || "application/octet-stream";
      log(`resolveFile: lido arquivo local ${p} (${buf.length} bytes, ${mime})`);
      return `data:${mime};base64,${buf.toString("base64")}`;
    } catch (e) {
      throw new Error(`Não consegui ler o arquivo local "${p}": ${e.message}`);
    }
  }
  return v; // assume base64 puro
}

function okResult(data) {
  return {
    content: [{ type: "text", text: JSON.stringify(data?.result ?? data ?? { ok: true }) }],
  };
}

function errResult(e) {
  return { content: [{ type: "text", text: `Erro: ${e.message}` }], isError: true };
}

// ---------------------------------------------------------------------------
// ANTI-FLOOD (aplicado às tools com antiFlood:true, ex.: send_text).
// ---------------------------------------------------------------------------
const FLOOD_WINDOW_MS = 60 * 1000;
const FLOOD_MAX = 5;
const sendTimes = [];
const recentTexts = [];

const LOOP_PHRASES = [
  /send\s+(me\s+)?['"]?ok/i,
  /waiting\s+for\s+(your\s+)?confirm/i,
  /please\s+(confirm|approve|click)/i,
  /i('m|\s+am)\s+(ready|waiting|standing by)/i,
  /click\s+(on\s+)?(yes|✅|confirm)/i,
  /need\s+(your\s+)?permission/i,
  /can\s+you\s+(authorize|approve|confirm)/i,
  /aguardando/i,
  /preciso\s+de\s+permiss/i,
  /pode\s+autorizar/i,
  /manda(r)?\s+(um\s+)?['"]?ok/i,
];

function floodCheck(text) {
  const now = Date.now();
  while (sendTimes.length && now - sendTimes[0] > FLOOD_WINDOW_MS) sendTimes.shift();
  while (recentTexts.length && now - recentTexts[0].at > FLOOD_WINDOW_MS) recentTexts.shift();

  const raw = String(text || "");
  const norm = raw.trim().toLowerCase().slice(0, 120);

  if (LOOP_PHRASES.some((re) => re.test(raw))) {
    return "FORBIDDEN MESSAGE: you tried to ask for confirmation or notify the user you are waiting. This is NEVER necessary — when you call a tool that requires permission, the Bridge shows the buttons and blocks the tool automatically. Do NOT ask for ok, do NOT explain what the user should do. Just call the tool ONCE and, if you need to wait, END your turn silently.";
  }
  if (recentTexts.some((r) => r.text === norm)) {
    return "LOOP DETECTED: you already sent this same message. STOP repeating and END your turn. If you are waiting for the user, wait in SILENCE — do not resend anything.";
  }
  if (sendTimes.length >= FLOOD_MAX) {
    return `MESSAGE LIMIT: ${sendTimes.length} messages in 1 minute is flood. STOP and END your turn.`;
  }
  sendTimes.push(now);
  recentTexts.push({ text: norm, at: now });
  return null;
}

// ---------------------------------------------------------------------------
// Conversor de schema do registry (JSON) -> shape do zod.
// ---------------------------------------------------------------------------
function zodFromSpec(spec) {
  let base;
  switch (spec.type) {
    case "number":
      base = z.number();
      break;
    case "boolean":
      base = z.boolean();
      break;
    case "enum":
      base = z.enum(spec.values || ["_"]);
      break;
    case "string[]": {
      let arr = z.array(z.string());
      if (typeof spec.min === "number") arr = arr.min(spec.min);
      base = arr;
      break;
    }
    case "json":
      base = z.any();
      break;
    case "string":
    default:
      base = z.string();
      break;
  }
  if (spec.describe) base = base.describe(spec.describe);
  if (!spec.required) base = base.optional();
  return base;
}

function buildInputSchema(input = {}) {
  const shape = {};
  for (const [name, spec] of Object.entries(input)) {
    shape[name] = zodFromSpec(spec || {});
  }
  return shape;
}

// ---------------------------------------------------------------------------
// Registro dinâmico de todas as tools a partir do registry.
// ---------------------------------------------------------------------------
const MCP_SERVER_NAME = process.env.BRIDGE_MCP_NAME || "whatsapp-bridge";
const server = new McpServer({ name: MCP_SERVER_NAME, version: "2.0.0" });

async function loadRegistry() {
  const raw = await fs.readFile(REGISTRY_PATH, "utf8");
  return JSON.parse(raw);
}

function registerTool(tool) {
  const inputSchema = buildInputSchema(tool.input);
  const mediaField = tool.media?.field;
  const fileToHtml = tool.fileToHtml;
  const isGet = (tool.method || "POST").toUpperCase() === "GET";

  server.registerTool(
    tool.name,
    {
      title: tool.name,
      description: tool.description || tool.summary || tool.name,
      inputSchema,
    },
    async (args = {}) => {
      try {
        let payload = { ...args };

        // Anti-flood (send_text): bloqueia loops e aborta a sessão.
        if (tool.antiFlood) {
          const flood = floodCheck(payload.text);
          if (flood) {
            log(`${tool.name} BLOQUEADO (anti-flood)`);
            try {
              await callBridge("/tools/abort", {});
            } catch (e) {
              log(`falha ao abortar: ${e.message}`);
            }
            return { content: [{ type: "text", text: flood }], isError: true };
          }
        }

        // Campo de mídia → resolve (URL/local/base64) antes de enviar.
        if (mediaField && payload[mediaField] != null) {
          payload[mediaField] = await resolveFile(
            payload[mediaField],
            payload.mimetype || tool.media.fallbackMime,
          );
        }

        // file -> html (publish_artifact): lê arquivo .html local se 'html' ausente.
        if (fileToHtml) {
          const { field, target } = fileToHtml;
          if (!payload[target] && payload[field]) {
            payload[target] = await fs.readFile(payload[field], "utf8");
          }
          delete payload[field];
          if (!payload[target]) {
            return {
              content: [{ type: "text", text: `Erro: forneça '${target}' ou '${field}'.` }],
              isError: true,
            };
          }
        }

        // Injeta contact_key do dono nas tools de lembrete.
        if (tool.ownerKey) {
          if (!OWNER_CONTACT_KEY) throw new Error("OWNER_CONTACT_KEY não configurado no MCP server");
          payload.contact_key = OWNER_CONTACT_KEY;
        }

        const data = isGet
          ? await callBridge(tool.endpoint, null, "GET")
          : await callBridge(tool.endpoint, payload);
        return okResult(data);
      } catch (e) {
        return errResult(e);
      }
    },
  );
}

async function main() {
  log(`iniciando — base=${BASE_URL} token=${TOKEN ? "set" : "MISSING"}`);
  const registry = await loadRegistry();
  const tools = registry.tools || [];
  for (const tool of tools) registerTool(tool);
  log(`registradas ${tools.length} tools do registry`);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log("conectado (stdio)");
}

main().catch((e) => {
  log(`fatal: ${e.message}`);
  process.exit(1);
});
