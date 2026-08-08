import { tools as uazTools } from "./uazapi.js";
import * as models from "./models.js";
import * as opencode from "./opencode.js";
import * as permissions from "./permissions.js";
import * as statsFmt from "./stats.js";
import * as gate from "./gate.js";
import * as queue from "./queue.js";
import { resolveCommand, suggestCommands } from "./command-registry.js";
import config from "./config.js";

/**
 * Namespace prefix for internal bridge buttons/lists.
 * Clicks without this prefix are treated as user replies to agent menus.
 */
const NS = "bridge:";

function encodeCmdRun(text) {
  return Buffer.from(String(text || "").trim(), "utf8").toString("base64url");
}

function decodeCmdRun(encoded) {
  return Buffer.from(encoded, "base64url").toString("utf8");
}

function formatSessionTitle(title) {
  let t = String(title || "(no title)");
  if (t.length > 55) t = t.slice(0, 52) + "...";
  return t;
}

function formatSessionWhen(ts) {
  const d = new Date(ts);
  const now = new Date();
  const diff = now - d;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}min ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return d.toLocaleString("en", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

async function showCommandSuggestions(to, cmd, args, suggestions) {
  const choices = suggestions.slice(0, 3).map((s) => {
    const full = args ? `${s.primary} ${args}` : s.primary;
    const hint = s.description ? ` — ${s.description}` : "";
    return `${s.label}${hint}|${NS}cmd:run:${encodeCmdRun(full)}`;
  });

  await uazTools.sendMenu({
    to,
    type: "button",
    text: ["Did you mean something else?", "", `Unknown command: \`${cmd}\``].join("\n"),
    footer: "Bridge · command",
    choices,
  });
}

export function extractSelectionId(parsed) {
  const m = parsed?.raw?.message || {};
  const c = m.content || {};
  return (
    m.buttonOrListid ||
    c.selectedID ||
    c.singleSelectReply?.selectedRowID ||
    parsed?.buttonOrListid ||
    null
  );
}

export function selectionDisplayText(parsed) {
  const c = parsed?.raw?.message?.content || {};
  return c.selectedDisplayText || c.title || parsed?.raw?.message?.vote || "";
}

export function getInternalSelectionId(parsed) {
  const id = extractSelectionId(parsed);
  return typeof id === "string" && id.startsWith(NS) ? id : null;
}

export function isCommand(text) {
  return typeof text === "string" && text.trim().startsWith("/");
}

// --- /model ----------------------------------------------------------------
async function showModelCard(to) {
  const cur = models.getCurrentModel();
  return uazTools.sendMenu({
    to,
    type: "button",
    text: `🧠 Current model: ${cur.name}\n\`${cur.id}\``,
    footer: "Bridge · model config",
    choices: [`Change model|${NS}model:open`],
  });
}

async function showModelList(to) {
  const cur = models.getCurrentModel();
  const catalog = models.getModels();
  const choices = catalog.map((m) => {
    const mark = m.id === cur.id ? "✅ " : "";
    const price = m.price ? `|${m.price}` : "";
    return `${mark}${m.name}|${NS}model:set:${m.id}${price}`;
  });
  return uazTools.sendMenu({
    to,
    type: "list",
    text: "Choose the model:",
    listButton: "View models",
    footer: "The chosen model applies to the next messages",
    choices: ["[Available models]", ...choices],
  });
}

// --- /session --------------------------------------------------------------
async function showSessionList(to, contactKey, mode = "switch") {
  const kill = mode === "kill";
  let sessions;
  try {
    sessions = await opencode.listSessions(10, { withPreview: true });
  } catch (e) {
    return uazTools.sendText({ to, text: `❌ Could not list sessions: ${e.message}` });
  }
  if (!sessions.length) {
    return uazTools.sendText({ to, text: "No sessions yet. Send a message to start one 😉" });
  }
  const current = opencode.getCurrentSessionId(contactKey);
  const ns = kill ? `${NS}session:kill:` : `${NS}session:set:`;
  const rows = sessions.map((s) => {
    const mark = s.id === current ? "✅ " : kill ? "🗑️ " : "";
    const when = s.updated ? formatSessionWhen(s.updated) : "";
    const title = formatSessionTitle(s.title);
    const desc = [when, s.preview].filter(Boolean).join(" · ");
    return `${mark}${title}|${ns}${s.id}|${desc}`;
  });
  return uazTools.sendMenu({
    to,
    type: "list",
    text: kill
      ? "⚠️ Select the session you want to *DELETE* (irreversible):"
      : "Your most recent sessions:",
    listButton: kill ? "Delete session" : "View sessions",
    footer: kill ? "The selected session will be deleted" : "Select to continue a conversation",
    choices: [kill ? "[Delete session]" : "[Sessions]", ...rows],
  });
}

// --- /stop -----------------------------------------------------------------
async function stopCurrent(to, contactKey) {
  const aborted = queue.abortCurrent(contactKey);
  try {
    const sid = queue.getActiveSession(contactKey) || opencode.getCurrentSessionId(contactKey);
    if (sid) await opencode.abortSession(sid);
  } catch { /* ignore */ }
  const waiting = queue.queued(contactKey);
  const parts = [];
  if (aborted) {
    parts.push(`🛑 Stopped current response.${waiting ? ` (${waiting} in queue will still be processed)` : ""}`);
  } else {
    parts.push("No response was in progress to stop.");
  }
  return uazTools.sendText({ to, text: parts.join("\n") });
}

// --- /session new ----------------------------------------------------------
async function createNewSession(to, contactKey) {
  try {
    const sessionId = await opencode.newSession(contactKey);
    return uazTools.sendText({
      to,
      text: `✨ *New session created.*\n\nPrevious history preserved (accessible via \`/session\`).\nThis conversation starts fresh from now.\n\n_ID: \`${sessionId}\`_`,
    });
  } catch (e) {
    return uazTools.sendText({ to, text: `❌ Could not create session: ${e.message}` });
  }
}

function looksLikeSessionId(arg) {
  return typeof arg === "string" && /^ses_[A-Za-z0-9_-]{10,}$/.test(arg.trim());
}

async function switchToSession(to, contactKey, sessionId) {
  const id = sessionId.trim();
  try {
    await opencode.getSession(id);
  } catch (e) {
    return uazTools.sendText({
      to,
      text: `❌ Session not found: \`${id}\`\n\nUse \`/session\` to see available sessions.`,
    });
  }
  try {
    opencode.setCurrentSession(contactKey, id);
    return uazTools.sendText({ to, text: `✅ Session switched to \`${id}\`.` });
  } catch (e) {
    return uazTools.sendText({ to, text: `❌ Could not switch session: ${e.message}` });
  }
}

// --- /clear ----------------------------------------------------------------
async function clearSession(to, contactKey) {
  try {
    const result = await opencode.clearCurrentSession(contactKey);
    if (!result.cleared) {
      return uazTools.sendText({ to, text: "No active session. Send a message to start one 😉" });
    }
    return uazTools.sendText({ to, text: "🧹 *Session cleared.*\n\nHistory deleted — next message starts fresh." });
  } catch (e) {
    return uazTools.sendText({ to, text: `❌ Could not clear session: ${e.message}` });
  }
}

// --- /reset-sessions -------------------------------------------------------
async function resetAllSessions(to, contactKey) {
  const active = queue.abortAll();
  for (const sid of active) {
    try { await opencode.abortSession(sid); } catch { /* ignore */ }
  }
  try {
    const { deleted } = await opencode.deleteAllSessions();
    return uazTools.sendText({
      to,
      text: `🧨 *All sessions reset.*\n\nDeleted ${deleted} session(s). Next message starts a brand new conversation.`,
    });
  } catch (e) {
    return uazTools.sendText({ to, text: `❌ Could not reset sessions: ${e.message}` });
  }
}

// --- /stats ----------------------------------------------------------------
async function showStats(to, contactKey, args = "") {
  const mode = args.trim().toLowerCase();
  try {
    if (mode === "all" || mode === "total") {
      const global = await opencode.getGlobalStats();
      return uazTools.sendText({ to, text: statsFmt.formatGlobalStats(global) });
    }
    const sessionID = opencode.getCurrentSessionId(contactKey);
    if (!sessionID) {
      return uazTools.sendText({
        to,
        text: "No active session yet. Send a message first 😉\n\n_Tip: `/stats all` shows totals across all sessions._",
      });
    }
    const [session, messages, global] = await Promise.all([
      opencode.getSession(sessionID),
      opencode.countSessionMessages(sessionID),
      opencode.getGlobalStats(),
    ]);
    return uazTools.sendText({
      to,
      text: statsFmt.formatSessionStats({ session, messages, global, bridgeModel: models.getCurrentModel() }),
    });
  } catch (e) {
    return uazTools.sendText({ to, text: `❌ Could not fetch stats: ${e.message}` });
  }
}

// --- /status ---------------------------------------------------------------
async function showStatus(to, contactKey) {
  const running = queue.isRunning(contactKey);
  const pending = queue.queued(contactKey);
  const sessionId = opencode.getCurrentSessionId(contactKey);
  const agentName = config.agent.name;

  const lines = [`📊 *${agentName} Status*`, ""];

  if (running) {
    lines.push("⚙️ Generating response now…");
  } else if (pending > 0) {
    lines.push(`⏳ In queue: ${pending} message(s) waiting`);
  } else {
    lines.push("✅ Idle — no response in progress");
  }
  lines.push("");
  lines.push(`🗂 Active session: \`${sessionId || "(none)"}\``);

  return uazTools.sendText({ to, text: lines.join("\n") });
}

// --- /an (anonymous query) -------------------------------------------------
async function handleAnonymous(to, contactKey, question, messageId) {
  if (!question || !question.trim()) {
    return uazTools.sendText({
      to,
      text: "Usage: `/an <your question>`\n\nThe agent answers but the session is deleted right after — nothing stays in history.",
    });
  }

  await uazTools.sendText({ to, text: "_🕵️ Anonymous mode — answering without saving to history..._" });

  let answer;
  try {
    answer = await opencode.askAnonymous(contactKey, question.trim(), { replyTo: to, messageId });
  } catch (e) {
    return uazTools.sendText({ to, text: `❌ Error in anonymous query: ${e.message}` });
  }

  const parts = answer.split(/<br\s*\/?>/i).map((s) => s.trim()).filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    await uazTools.sendText({ to, text: parts[i] });
    if (i < parts.length - 1 && config.split.delayMs > 0) {
      await new Promise((r) => setTimeout(r, config.split.delayMs));
    }
  }
  return true;
}

// --- /wait /go /cancel -----------------------------------------------------
async function startWait(to, contactKey) {
  gate.wait(contactKey);
  return uazTools.sendText({
    to,
    text: "⏸️ *Wait mode activated.*\n\nSend as many messages, audios and images as you want. When done, send */go* and I'll process everything at once.\n\n_(/cancel discards everything.)_",
  });
}

async function releaseGo(to, contactKey) {
  if (!gate.isWaiting(contactKey)) {
    return uazTools.sendText({ to, text: "Not in wait mode. Send */wait* first to accumulate messages 😉" });
  }
  const pending = gate.go(contactKey);
  if (pending === 0) {
    return uazTools.sendText({ to, text: "▶️ Left wait mode, but nothing was accumulated." });
  }
  return undefined;
}

async function cancelWait(to, contactKey) {
  const dropped = gate.cancel(contactKey);
  return uazTools.sendText({
    to,
    text: dropped
      ? `🗑️ Wait mode cancelled. Dropped ${dropped} accumulated message(s).`
      : "Wait mode cancelled. Nothing was accumulated.",
  });
}

// --- /help -----------------------------------------------------------------
async function showHelp(to) {
  const agentName = config.agent.name;
  const text = [
    `*${agentName} Commands*`,
    "",
    "`/an <question>` — anonymous query: agent answers but session is deleted (no history)",
    "`/wait` — accumulate multiple messages; process only on `/go`",
    "`/go` — process everything accumulated since `/wait`",
    "`/cancel` — discard accumulated wait mode messages",
    "`/stop` — interrupt the response currently being generated",
    "`/model` — view and change the AI model",
    "`/session` — view and switch current session (conversation)",
    "`/session <id>` — switch directly to a session by ID",
    "`/session new` — start a *new* session (preserves previous ones)",
    "`/session kill` — list and *delete* a session",
    "`/stats` — cost and token usage for current session",
    "`/stats all` — totals across all sessions",
    "`/clear` — delete current session history and restart",
    "`/reset-sessions` — delete *all* sessions (start from scratch)",
    "`/status` — current status (running, queue, active session)",
    "`/help` — this help",
  ].join("\n");
  return uazTools.sendText({ to, text });
}

// ---------------------------------------------------------------------------
// Main dispatcher
// ---------------------------------------------------------------------------
export async function handleCommand(text, to, contactKey, extra = {}) {
  const resolved = resolveCommand(text);
  if (resolved) {
    return dispatchCommand(resolved.primary, resolved.args, to, contactKey, extra);
  }

  const parts = text.trim().split(/\s+/);
  const cmd = parts[0];
  const args = parts.slice(1).join(" ");
  const suggestions = suggestCommands(cmd);

  if (suggestions.length) {
    await showCommandSuggestions(to, cmd, args, suggestions);
    return true;
  }

  await uazTools.sendText({ to, text: `Unknown command: ${cmd}\nUse \`/help\` to see available commands.` });
  return true;
}

async function dispatchCommand(primary, args, to, contactKey, extra = {}) {
  switch (primary) {
    case "/an":
      await handleAnonymous(to, contactKey, args, extra.messageId);
      return true;
    case "/model":
      await showModelCard(to);
      return true;
    case "/session": {
      const sub = args.trim();
      const subLower = sub.toLowerCase();
      if (subLower === "new") { await createNewSession(to, contactKey); return true; }
      if (subLower === "kill" || subLower === "delete") { await showSessionList(to, contactKey, "kill"); return true; }
      if (looksLikeSessionId(sub)) { await switchToSession(to, contactKey, sub); return true; }
      await showSessionList(to, contactKey, "switch");
      return true;
    }
    case "/stop":
      await stopCurrent(to, contactKey);
      return true;
    case "/clear":
      await clearSession(to, contactKey);
      return true;
    case "/reset-sessions":
      await resetAllSessions(to, contactKey);
      return true;
    case "/stats":
      await showStats(to, contactKey, args);
      return true;
    case "/status":
      await showStatus(to, contactKey);
      return true;
    case "/wait":
      await startWait(to, contactKey);
      return true;
    case "/go":
      await releaseGo(to, contactKey);
      return true;
    case "/cancel":
      await cancelWait(to, contactKey);
      return true;
    case "/help":
      await showHelp(to);
      return true;
    default:
      await uazTools.sendText({ to, text: `Unknown command: ${primary}\nUse \`/help\` to see available commands.` });
      return true;
  }
}

export async function handleSelection(selectionId, to, contactKey, messageId) {
  const action = selectionId.slice(NS.length);

  if (action.startsWith("cmd:run:")) {
    const encoded = action.slice("cmd:run:".length);
    try {
      const cmdText = decodeCmdRun(encoded);
      await handleCommand(cmdText, to, contactKey);
    } catch (e) {
      await uazTools.sendText({ to, text: `❌ Error executing command: ${e.message}` });
    }
    return true;
  }

  if (action === "model:open") {
    await showModelList(to);
    return true;
  }
  if (action.startsWith("model:set:")) {
    const modelId = action.slice("model:set:".length);
    try {
      const m = models.setCurrentModel(modelId);
      await uazTools.sendText({ to, text: `✅ Model changed to *${m.name}*.` });
    } catch (e) {
      await uazTools.sendText({ to, text: `❌ Could not change model: ${e.message}` });
    }
    return true;
  }
  if (action.startsWith("session:set:")) {
    const sessionId = action.slice("session:set:".length);
    try {
      opencode.setCurrentSession(contactKey, sessionId);
      await uazTools.sendText({ to, text: "✅ Session switched. You can continue the conversation." });
    } catch (e) {
      await uazTools.sendText({ to, text: `❌ Could not switch session: ${e.message}` });
    }
    return true;
  }
  if (action.startsWith("session:kill:")) {
    const sessionId = action.slice("session:kill:".length);
    try {
      await opencode.deleteSession(sessionId);
      await uazTools.sendText({ to, text: `🗑️ Session deleted: \`${sessionId}\`` });
    } catch (e) {
      await uazTools.sendText({ to, text: `❌ Could not delete session: ${e.message}` });
    }
    return true;
  }

  if (action.startsWith("perm:transcribe:")) {
    const m = action.match(/^perm:transcribe:(once|reject):(.+)$/);
    if (!m) return false;
    const [, choice, sessionID] = m;
    try {
      const result = await permissions.handleTranscribePermissionChoice(sessionID, choice);
      if (!result.handled) {
        await uazTools.sendText({ to, text: "⚠️ This transcription request has already expired." });
        return true;
      }
      if (messageId) {
        await uazTools.react({ messageId, emoji: result.reply === "reject" ? "❌" : "✅", to });
      }
    } catch (e) {
      await uazTools.sendText({ to, text: `❌ Error processing transcription: ${e.message}` });
    }
    return true;
  }

  if (action.startsWith("perm:details:")) {
    const permId = action.slice("perm:details:".length);
    try {
      const result = await permissions.handlePermissionDetails(permId);
      if (!result.handled) {
        await uazTools.sendText({ to, text: "⚠️ This permission request has already expired or been answered." });
      }
    } catch (e) {
      await uazTools.sendText({ to, text: `❌ Error generating details: ${e.message}` });
    }
    return true;
  }

  if (action.startsWith("perm:")) {
    const m = action.match(/^perm:(once|reject|always):(.+)$/);
    if (!m) return false;
    const [, choice, permId] = m;
    try {
      const result = await permissions.handleUserPermissionChoice(permId, choice, messageId);
      if (!result.handled) {
        if (messageId) {
          try { await uazTools.react({ messageId, emoji: "⚠️", to }); } catch { /* ignore */ }
        }
      }
    } catch (e) {
      console.error(`[perm] error: ${e.message}`);
    }
    return true;
  }

  return false;
}

export default {
  isCommand,
  extractSelectionId,
  selectionDisplayText,
  getInternalSelectionId,
  handleCommand,
  handleSelection,
};
