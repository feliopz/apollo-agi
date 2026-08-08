import express from "express";
import config, { validateConfig } from "./config.js";
import { handleWebhook } from "./webhook.js";
import { tools as uazTools, toolCatalog } from "./uazapi.js";
import * as opencode from "./opencode.js";
import * as media from "./media.js";
import * as queue from "./queue.js";
import * as vault from "./vault.js";
import * as canvas from "./canvas.js";
import { ensureWebhookOnStartup } from "./uazapi-webhook.js";
import * as models from "./models.js";
import * as status from "./status.js";
import * as feedback from "./feedback-tracker.js";

const app = express();
app.use(express.json({ limit: "25mb" }));

// --- Helpers ---------------------------------------------------------------
function ok(res, data) {
  res.json({ ok: true, ...data });
}
function fail(res, statusCode, error) {
  res.status(statusCode).json({ ok: false, error: String(error?.message || error) });
}

function requireBridgeToken(req, res, next) {
  const token = req.get("x-bridge-token") || req.query.token;
  if (!config.security.bridgeApiToken) {
    return fail(res, 500, "BRIDGE_API_TOKEN not configured on the server.");
  }
  if (token !== config.security.bridgeApiToken) {
    return fail(res, 401, "Invalid token.");
  }
  next();
}

function toolHandler(fn) {
  return async (req, res) => {
    try {
      const result = await fn(req.body || {});
      ok(res, { result });
    } catch (e) {
      fail(res, 400, e);
    }
  };
}

// ===========================================================================
// Health
// ===========================================================================
app.get("/", (_req, res) =>
  res.json({ name: "whatsapp-bridge", status: "up", time: new Date().toISOString() }),
);

app.get("/health", async (_req, res) => {
  const out = { bridge: "up", opencode: "unknown", uazapi: "unknown" };
  try {
    out.opencode = (await opencode.health())?.healthy ? "up" : "down";
  } catch {
    out.opencode = "down";
  }
  try {
    await uazTools.status();
    out.uazapi = "up";
  } catch {
    out.uazapi = "down";
  }
  res.json(out);
});

// ===========================================================================
// Webhook (WhatsApp inbound)
// ===========================================================================
app.post("/webhook", async (req, res) => {
  res.status(200).json({ received: true });
  try {
    const result = await handleWebhook(req.body, console);
    console.log(`[webhook] ${JSON.stringify(result)}`);
  } catch (e) {
    console.error(`[webhook] unexpected error: ${e.message}`);
  }
});

// ===========================================================================
// Private MCP tools — authenticated by x-bridge-token header
// ===========================================================================
const tools = express.Router();
tools.use(requireBridgeToken);

// Tool discovery
tools.get("/", (_req, res) => ok(res, { tools: toolCatalog }));

// --- WhatsApp core ----------------------------------------------------------
tools.post("/send-text", toolHandler(uazTools.sendText));
tools.post("/send-image", toolHandler(uazTools.sendImage));
tools.post("/send-document", toolHandler(uazTools.sendDocument));
tools.post("/send-audio", toolHandler(uazTools.sendAudio));
tools.post("/send-video", toolHandler(uazTools.sendVideo));
tools.post("/send-location", toolHandler(uazTools.sendLocation));
tools.post("/send-contact", toolHandler(uazTools.sendContact));
tools.post("/send-menu", toolHandler(uazTools.sendMenu));
tools.post("/send-poll", toolHandler(uazTools.sendPoll));
tools.post("/react", toolHandler(uazTools.react));
tools.post("/presence", toolHandler(uazTools.presence));
tools.post("/mark-read", toolHandler(uazTools.markRead));
tools.post("/download-media", toolHandler(uazTools.downloadMedia));

tools.post("/transcribe", toolHandler(({ messageId } = {}) => {
  if (!messageId) throw new Error("transcribe: 'messageId' is required.");
  return media.audioToText(messageId).then((text) => ({ text }));
}));

tools.post("/read-chat", toolHandler(uazTools.readChat));

tools.post("/read-document", toolHandler(async ({ message_id, file, url } = {}) => {
  if (message_id) {
    const doc = await media.documentToText(message_id);
    return {
      filename: doc.filename,
      pages: doc.pages,
      truncated: doc.truncated,
      total_chars: doc.totalChars,
      text: doc.text,
    };
  }
  const source = file || url;
  if (!source) throw new Error("read-document: provide message_id, file or url");
  const doc = await media.pdfFromSource(source);
  return {
    truncated: doc.truncated,
    total_chars: doc.totalChars,
    pages: doc.pages,
    text: doc.text,
  };
}));

// --- Vault Git sync ---------------------------------------------------------
tools.get("/vault-status", async (_req, res) => {
  try {
    ok(res, { result: await vault.vaultStatus() });
  } catch (e) {
    fail(res, 400, e);
  }
});

tools.post("/vault-pull", toolHandler(async () => vault.vaultPull()));

tools.get("/vault-diff", async (_req, res) => {
  try {
    ok(res, { result: await vault.vaultDiff() });
  } catch (e) {
    fail(res, 400, e);
  }
});

// --- Canvas (Obsidian JSON Canvas) ------------------------------------------
tools.get("/canvas-list", async (_req, res) => {
  try { ok(res, { result: canvas.listCanvases() }); }
  catch (e) { fail(res, 400, e); }
});

tools.post("/canvas-read", toolHandler(async ({ path: p } = {}) => {
  if (!p) throw new Error("canvas-read: 'path' is required.");
  return canvas.readCanvasFile(p);
}));

tools.post("/canvas-create", toolHandler(async ({ path: p, title } = {}) => {
  if (!p) throw new Error("canvas-create: 'path' is required.");
  return canvas.createCanvas(p, title);
}));

tools.post("/canvas-add-node", toolHandler(async ({ path: p, type, content, x, y, width, height, color } = {}) => {
  if (!p) throw new Error("canvas-add-node: 'path' is required.");
  if (!content) throw new Error("canvas-add-node: 'content' is required.");
  return canvas.addCanvasNode(p, { type, content, x, y, width, height, color });
}));

tools.post("/canvas-add-edge", toolHandler(async ({ path: p, fromNode, toNode, label } = {}) => {
  if (!p || !fromNode || !toNode) throw new Error("canvas-add-edge: 'path', 'fromNode' and 'toNode' are required.");
  return canvas.addCanvasEdge(p, fromNode, toNode, label);
}));

tools.post("/canvas-mindmap", toolHandler(async ({ path: p, title, branches } = {}) => {
  if (!p) throw new Error("canvas-mindmap: 'path' is required.");
  if (!title) throw new Error("canvas-mindmap: 'title' is required.");
  return canvas.createMindMap(p, { title, branches: branches || [] });
}));

// --- Models / modes ---------------------------------------------------------
tools.post("/set-model-mode", toolHandler(async ({ mode, task, reason } = {}) => {
  if (!mode) throw new Error("set-model-mode: 'mode' is required.");
  return models.setModelMode(mode, { task, reason });
}));

tools.get("/model-mode", async (_req, res) => {
  try {
    ok(res, { result: models.getModelStatus() });
  } catch (e) {
    fail(res, 400, e);
  }
});

// --- Emergency abort (anti-flood) -------------------------------------------
tools.post("/abort", toolHandler(async () => {
  const sessions = queue.abortAll();
  for (const sid of sessions) {
    try {
      await opencode.abortSession(sid);
    } catch { /* ignore */ }
  }
  console.warn(`[abort] emergency stop: ${sessions.length} session(s) aborted`);
  return { aborted: sessions.length };
}));

tools.get("/status", async (_req, res) => {
  try {
    ok(res, { result: await uazTools.status() });
  } catch (e) {
    fail(res, 400, e);
  }
});

// Owner notification (used by deploy hooks)
tools.post("/notify-owner", toolHandler(async ({ text } = {}) => {
  if (!text) throw new Error("notify-owner: 'text' is required.");
  return status.notifyOwner(text);
}));

app.use("/tools", tools);

// ===========================================================================
// Start
// ===========================================================================
const problems = validateConfig();
if (problems.length) {
  console.warn("⚠️  Configuration warnings:");
  for (const p of problems) console.warn(`   - ${p}`);
}

const agentName = config.agent.name;

app.listen(config.server.port, config.server.host, () => {
  console.log(`🚀 ${agentName} Bridge listening on http://${config.server.host}:${config.server.port}`);
  console.log(`   Webhook:   POST /webhook`);
  console.log(`   Tools:     /tools (header x-bridge-token)`);
  console.log(`   OpenCode:  ${config.opencode.baseUrl}`);
  console.log(`   Uazapi:    ${config.uazapi.baseUrl || "(not configured)"}`);
  console.log(`   Whitelist: ${config.owner.allowedSenders.join(", ") || "(empty!)"}`);
  console.log(`   Vault:     ${config.vault.path} (git sync: ${config.vault.gitEnabled ? "enabled" : "disabled"})`);
  if (config.webhook.publicUrl) {
    console.log(`   Webhook URL: ${config.webhook.publicUrl}`);
    ensureWebhookOnStartup(console);
  }
  status.notifyBoot().catch(() => {});
});

export default app;
