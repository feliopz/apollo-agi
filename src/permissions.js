import config from "./config.js";
import { tools as uazTools } from "./uazapi.js";
import * as permdiff from "./permdiff.js";

const NS = "apollo:";

/** @type {Map<string, { resolve: (ok: boolean) => void, reject: (e: Error) => void, timer: NodeJS.Timeout, req: object, replyTo: string }>} */
const userWaits = new Map();

/**
 * Dedupe baseado em estado REAL: uma permissão só é "já tratada" se estiver
 * pendente agora (userWaits) ou for de transcrição pendente (transcribeWaits).
 * Assim nunca bloqueamos para sempre — se a permissão sumir e voltar, re-perguntamos.
 */
function isPending(id, sessionID) {
  if (userWaits.has(id)) return true;
  const tw = transcribeWaits.get(sessionID);
  if (tw && tw.reqs?.some((r) => r.id === id)) return true;
  return false;
}

/** Há botões de permissão aguardando clique do usuário nesta sessão (ou subagents)? */
export function hasPendingPermissions(sessionID, relatedIds) {
  if (!sessionID) return false;
  const ids = new Set(relatedIds?.length ? relatedIds : [sessionID]);
  if (!relatedIds?.length) ids.add(sessionID);
  for (const wait of userWaits.values()) {
    if (ids.has(wait.req?.sessionID)) return true;
  }
  for (const sid of ids) {
    if (transcribeWaits.has(sid)) return true;
  }
  return false;
}

function authHeader() {
  if (!config.opencode.password) return {};
  const token = Buffer.from(
    `${config.opencode.username}:${config.opencode.password}`,
  ).toString("base64");
  return { Authorization: `Basic ${token}` };
}

async function ocFetch(method, path, body) {
  const url = `${config.opencode.baseUrl}${path}`;
  const headers = { ...authHeader() };
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  const raw = await res.text();
  let data;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = raw;
  }
  if (!res.ok) {
    throw new Error(
      `OpenCode ${method} ${path} -> ${res.status}: ${typeof data === "string" ? data : JSON.stringify(data)}`,
    );
  }
  return data;
}

const READ_TOOLS = new Set([
  "functions.read",
  "functions.glob",
  "functions.grep",
  "functions.list",
]);

const READ_PERMS = new Set(["read", "list", "glob", "grep", "webfetch", "skill", "lsp"]);

// Criar arquivo NOVO → pede permissão (escrita)
// Editar/Excluir arquivo existente → pede permissão (com cache de 1h por arquivo)
const CREATE_TOOLS = new Set(["functions.write"]);
const EDIT_TOOLS = new Set(["functions.edit", "functions.patch", "functions.multiedit"]);

// Cache de permissões de edição por arquivo: filepath -> { until: number }
const editCache = new Map();
const EDIT_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hora

function isEditCacheActive(filepath) {
  if (!filepath) return false;
  const entry = editCache.get(filepath);
  if (!entry) return false;
  if (Date.now() > entry.until) {
    editCache.delete(filepath);
    return false;
  }
  return true;
}

function setEditCache(filepath) {
  if (filepath) {
    editCache.set(filepath, { until: Date.now() + EDIT_CACHE_TTL_MS });
  }
}

function toolName(callID = "") {
  return callID.split(":")[0] || "";
}

/** callID legado `functions.glob:…` vs opaco `call_abc…` no OpenCode 1.16+ */
function callLooksLikeWrite(callID = "") {
  const call = String(callID).toLowerCase();
  if (!call || call.startsWith("call_")) return false;
  return call.includes("write") || call.includes("edit") || call.includes("patch");
}

/** Permissão claramente de escrita/edição (nunca auto-allow). */
function isWritePermission(req) {
  const perm = req.permission;
  const call = toolName(req.tool?.callID);
  const meta = req.metadata || {};

  if (perm === "write" || perm === "edit") return true;
  if (CREATE_TOOLS.has(call) || EDIT_TOOLS.has(call)) return true;
  if (callLooksLikeWrite(req.tool?.callID)) return true;
  // diff = proposta de edição de arquivo
  if (perm === "edit" && meta.diff) return true;
  return false;
}

function isBashReadOnly(patterns = []) {
  const cmd = String(patterns[0] || "").trim();
  if (!cmd) return false;

  // Operações do Apollo Lab via curl interno → sempre auto-allow
  if (/curl\s.*\/api\/(publish|artifacts|share|password)/i.test(cmd)) return true;
  if (/curl\s.*apollo.?lab/i.test(cmd)) return true;

  if (
    /^(rm|rmdir|mv|cp|touch|mkdir|tee|chmod|chown|truncate|dd|npm\s+(i|install|uninstall|run|ci)|git\s+(commit|push|add|reset|checkout|merge|rebase|stash|clean)|sed\s+-i|curl\s+.+-o\s+|wget\s+|>\s*|>>\s*)/i.test(
      cmd,
    )
  ) {
    return false;
  }

  if (
    /^(ls|cat|head|tail|find|grep|rg|wc|file|stat|du|df|pwd|echo|which|tree|git\s+(status|log|diff|show|branch)|npm\s+ls)\b/i.test(
      cmd,
    )
  ) {
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Transcrição — bulk approve
// ---------------------------------------------------------------------------

const transcribeBulk = new Map(); // sessionID -> { until: number }
const transcribeWaits = new Map(); // sessionID -> { resolve, reject, timer, reqs: [] }

const imageGenWaits = new Map(); // sessionID -> { resolve, reject, timer, reqs: [] }

const TRANSCRIBE_RE = /youtube_transcript_api|yt-dlp|youtube|transcribe|transcri|transcription|youtu\.be|instagram\.com|tiktok\.com|vimeo\.com|twitter\.com|x\.com|facebook\.com/i;

const IMAGE_GEN_RE = /grok_image|grok-image/i;

function looksLikeTranscribe(req) {
  const cmd = String(req.patterns?.[0] || "").toLowerCase();
  const fp = String(req.metadata?.filepath || "").toLowerCase();
  return TRANSCRIBE_RE.test(cmd) || TRANSCRIBE_RE.test(fp);
}

function looksLikeImageGen(req) {
  const cmd = String(req.patterns?.[0] || "").toLowerCase();
  return IMAGE_GEN_RE.test(cmd);
}

function extractPromptPreview(cmd) {
  const match = cmd.match(/--prompt\s+"([^"]+)"/);
  return match ? match[1].substring(0, 50) : "(prompt não identificado)";
}

function isTranscribeBulkActive(sessionID) {
  const entry = transcribeBulk.get(sessionID);
  if (!entry) return false;
  if (Date.now() > entry.until) {
    transcribeBulk.delete(sessionID);
    return false;
  }
  return true;
}

function setTranscribeBulk(sessionID, durationMs = 120000) {
  transcribeBulk.set(sessionID, { until: Date.now() + durationMs });
}

/**
 * Leitura → auto-allow. Escrita/edição → sempre pede (cache de 1h só p/ edit).
 * Bash read-only → auto-allow. Bash destrutivo → pede.
 */
export function isReadPermission(req, sessionID) {
  if (sessionID && isTranscribeBulkActive(sessionID)) return true;

  const perm = req.permission;
  const call = toolName(req.tool?.callID);
  const filepath = req.metadata?.filepath || req.patterns?.[0] || "";

  if (isWritePermission(req)) {
    if ((EDIT_TOOLS.has(call) || perm === "edit") && isEditCacheActive(filepath)) return true;
    return false;
  }

  if (READ_PERMS.has(perm)) return true;

  if (perm === "bash") return isBashReadOnly(req.patterns);

  // external_directory: glob/read/list fora do vault — leitura por padrão.
  // OpenCode 1.16+ usa callID opaco (`call_…`), não `functions.glob`.
  if (perm === "external_directory") {
    if (req.metadata?.diff) return false;
    return true;
  }

  return false;
}

function describePermission(req) {
  const perm = req.permission;
  const target =
    req.metadata?.filepath ||
    req.metadata?.parentDir ||
    req.patterns?.[0] ||
    "(desconhecido)";
  const call = req.tool?.callID || "";

  let action = perm;
  if (perm === "external_directory") {
    if (callLooksLikeWrite(call) || call.includes("write")) action = "escrever fora do vault";
    else if (call.includes("edit") || call.includes("patch")) action = "editar fora do vault";
    else action = "ler fora do vault";
  } else if (perm === "edit") action = "editar arquivo";
  else if (perm === "bash") action = `executar: \`${req.patterns?.[0] || "?"}\``;
  else if (perm === "read") action = "ler arquivo";

  return { action, target };
}

/**
 * "Detalhes" só é oferecido quando há um diff de arquivo para mostrar
 * (edição/escrita). Para bash/external sem diff, não mostra.
 */
function canShowDetails(req) {
  const perm = req.permission;
  if (perm !== "edit") return false;
  return Boolean(req.metadata?.diff || req.metadata?.filepath);
}

/**
 * Gera e envia os "Detalhes" da permissão:
 *  - Se for deleção total → manda uma mensagem dizendo que vai apagar o arquivo.
 *  - Senão → gera um PDF com o diff colorido e envia como documento.
 * Depois RE-ENVIA os botões de permissão (com o novo contexto).
 */
export async function sendPermissionDetails(req, replyTo, logger = console) {
  const filepath = req.metadata?.filepath || req.patterns?.[0] || "(arquivo)";
  const diff = req.metadata?.diff || "";

  try {
    if (permdiff.isDeleteOnly(diff)) {
      await uazTools.sendText({
        to: replyTo,
        text: `🗑️ *Detalhes:* o Apollo quer *DELETAR todo o conteúdo* deste arquivo:\n\`${filepath}\`\n\nNão há novo conteúdo — é remoção total.`,
      });
    } else if (!diff) {
      await uazTools.sendText({
        to: replyTo,
        text: `📄 *Detalhes:* edição em \`${filepath}\`.\n(O diff detalhado não está disponível para esta operação.)`,
      });
    } else {
      const pdf = await permdiff.diffToPdf({ filepath, diff, action: "Edição de arquivo" });
      const base64 = `data:application/pdf;base64,${pdf.toString("base64")}`;
      const name = `apollo-diff-${(filepath.split("/").pop() || "arquivo").replace(/[^\w.-]/g, "_")}.pdf`;
      await uazTools.sendDocument({
        to: replyTo,
        file: base64,
        fileName: name,
        caption: `📄 Alteração proposta em ${filepath.split("/").pop()}`,
        mimetype: "application/pdf",
      });
    }
  } catch (e) {
    logger.error?.(`[permission] falha ao gerar detalhes: ${e.message}`);
    await uazTools.sendText({
      to: replyTo,
      text: `⚠️ Não consegui gerar os detalhes: ${e.message}`,
    });
  }

  // Re-envia os botões para o usuário decidir já com o contexto.
  try {
    await sendPermMenu(req, replyTo, null);
  } catch {
    /* ignore */
  }
}

/**
 * Chamado quando o usuário clica em "Detalhes" — busca o wait pelo id.
 */
export async function handlePermissionDetails(permId, logger = console) {
  const wait = userWaits.get(permId);
  if (!wait) return { handled: false, reason: "no_pending" };
  // Renova o timer (o usuário ainda está decidindo).
  clearTimeout(wait.timer);
  if (config.permissions.userTimeoutMs > 0) {
    wait.timer = setTimeout(async () => {
      userWaits.delete(permId);
      try {
        await replyPermission(permId, "reject");
      } catch {
        /* ignore */
      }
      wait.reject(new Error("PERMISSION_TIMEOUT"));
    }, config.permissions.userTimeoutMs);
  }

  await sendPermissionDetails(wait.req, wait.replyTo, logger);
  return { handled: true };
}

export async function listPermissions() {
  const data = await ocFetch("GET", "/permission");
  return Array.isArray(data) ? data : [];
}

export async function replyPermission(requestID, reply) {
  return ocFetch("POST", `/permission/${requestID}/reply`, { reply });
}

/**
 * Monta o texto + botões da permissão. Inclui "Detalhes" para edição de arquivo
 * (mostra o diff em PDF) ou para deleção (explica o que será apagado).
 */
function permMenuPayload(req, replyTo, sessionInfo) {
  const { action, target } = describePermission(req);
  const isSubagent = sessionInfo?.parentID;
  const agentLabel = sessionInfo?.agent ? `@${sessionInfo.agent}` : "subagent";
  const taskLabel = sessionInfo?.title || "(sem título)";

  const lines = isSubagent
    ? [
        `🔐 *Subagent \`${agentLabel}\` pede permissão*`,
        "",
        `*Tarefa:* ${taskLabel}`,
        `*Ação:* ${action}`,
        `*Alvo:* \`${target}\``,
        "",
        "Autoriza este subagent?",
      ]
    : [
        "🔐 *Apollo pede permissão*",
        "",
        `*Ação:* ${action}`,
        `*Alvo:* \`${target}\``,
        "",
        "Autoriza?",
      ];

  const text = lines.join("\n");
  const footer = isSubagent
    ? `Apollo · subagent ${agentLabel}`
    : "Apollo · permissão";

  const choices = [
    `✅ Sim, uma vez|${NS}perm:once:${req.id}`,
    `❌ Não|${NS}perm:reject:${req.id}`,
  ];
  if (canShowDetails(req)) {
    choices.push(`📄 Detalhes|${NS}perm:details:${req.id}`);
  }

  return { to: replyTo, type: "button", text, footer, choices };
}

async function sendPermMenu(req, replyTo, sessionInfo) {
  await uazTools.sendMenu(permMenuPayload(req, replyTo, sessionInfo));
}

async function askUserViaWhatsApp(req, replyTo, logger, sessionInfo) {
  await sendPermMenu(req, replyTo, sessionInfo);
  logger.log?.(`[permission] aguardando usuário: ${req.id}`);

  return new Promise((resolve, reject) => {
    const timer =
      config.permissions.userTimeoutMs > 0
        ? setTimeout(async () => {
            userWaits.delete(req.id);
            try {
              await replyPermission(req.id, "reject");
            } catch {
              /* ignore */
            }
            reject(new Error("PERMISSION_TIMEOUT"));
          }, config.permissions.userTimeoutMs)
        : null;

    userWaits.set(req.id, { resolve, reject, timer, req, replyTo });
  });
}

/**
 * Chamado quando o usuário clica em Sim/Não no WhatsApp.
 */
export async function handleUserPermissionChoice(permId, choice, messageId) {
  const wait = userWaits.get(permId);
  if (!wait) return { handled: false, reason: "no_pending" };

  clearTimeout(wait.timer);
  userWaits.delete(permId);

  const reply = choice === "reject" ? "reject" : choice === "always" ? "always" : "once";
  const approved = reply !== "reject";

  // Se aprovou edição de arquivo, guarda no cache de 1h
  if (approved) {
    const filepath = wait.req?.metadata?.filepath || wait.req?.patterns?.[0] || "";
    if (filepath) setEditCache(filepath);
  }

  await replyPermission(permId, reply);
  wait.resolve(approved);

  // Reage na mensagem do botão que o usuário clicou
  if (messageId) {
    try {
      await uazTools.react({ messageId, emoji: approved ? "✅" : "❌" });
    } catch {
      /* ignore */
    }
  }

  return { handled: true, reply };
}

function askTranscribePermission(sessionID, replyTo, logger) {
  const text = [
    "🎬 *Apollo quer transcrever um vídeo*",
    "",
    "Isso vai executar vários comandos (download, yt-dlp, youtube_transcript_api, etc.)",
    "",
    "Permitir transcrição?",
  ].join("\n");

  uazTools.sendMenu({
    to: replyTo,
    type: "button",
    text,
    footer: "Apollo · transcrição",
    choices: [
      `✅ Sim, permitir|${NS}perm:transcribe:once:${sessionID}`,
      `❌ Não|${NS}perm:transcribe:reject:${sessionID}`,
    ],
  }).catch(() => {});

  logger.log?.(`[permission] aguardando aprovação de transcrição: sessão ${sessionID}`);

  const timer =
    config.permissions.userTimeoutMs > 0
      ? setTimeout(async () => {
          const wait = transcribeWaits.get(sessionID);
          if (wait) {
            transcribeWaits.delete(sessionID);
            for (const r of wait.reqs) {
              try {
                await replyPermission(r.id, "reject");
              } catch {}
            }
            wait.reject(new Error("PERMISSION_TIMEOUT"));
          }
        }, config.permissions.userTimeoutMs)
      : null;

  const placeholder = { resolve: null, reject: null, timer, reqs: [] };
  const p = new Promise((resolve, reject) => {
    placeholder.resolve = (val) => {
      if (timer) clearTimeout(timer);
      resolve(val);
    };
    placeholder.reject = (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    };
  });
  placeholder.promise = p;
  return placeholder;
}

function askImageGenPermission(sessionID, replyTo, logger, req) {
  const cmd = req.patterns?.[0] || "";
  const promptPreview = extractPromptPreview(cmd);

  const text = [
    "*Apollo quer gerar uma imagem*",
    "",
    `*Prompt:* "${promptPreview}"`,
    "",
    "Gerar imagem via Grok Image?",
  ].join("\n");

  uazTools.sendMenu({
    to: replyTo,
    type: "button",
    text,
    footer: "Apollo · imagem",
    choices: [
      `✅ Sim|${NS}perm:imagegen:once:${sessionID}`,
      `❌ Não|${NS}perm:imagegen:reject:${sessionID}`,
    ],
  }).catch(() => {});

  logger.log?.(`[permission] imagegen menu sent for sessão ${sessionID}`);

  const timer =
    config.permissions.userTimeoutMs > 0
      ? setTimeout(async () => {
          const wait = imageGenWaits.get(sessionID);
          if (wait) {
            imageGenWaits.delete(sessionID);
            for (const r of wait.reqs) {
              try { await replyPermission(r.id, "reject"); } catch {}
            }
            wait.reject(new Error("PERMISSION_TIMEOUT"));
          }
        }, config.permissions.userTimeoutMs)
      : null;

  const placeholder = { resolve: null, reject: null, timer, reqs: [] };
  const p = new Promise((resolve, reject) => {
    placeholder.resolve = (val) => {
      if (timer) clearTimeout(timer);
      resolve(val);
    };
    placeholder.reject = (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    };
  });
  placeholder.promise = p;
  return placeholder;
}

export async function handleTranscribePermissionChoice(sessionID, choice) {
  const wait = transcribeWaits.get(sessionID);
  if (!wait) return { handled: false, reason: "no_pending" };

  transcribeWaits.delete(sessionID);

  if (choice === "reject") {
    for (const r of wait.reqs) {
      try { await replyPermission(r.id, "reject"); } catch {}
    }
    wait.resolve(false);
    return { handled: true, reply: "reject" };
  }

  // once
  setTranscribeBulk(sessionID, 120000);
  for (const r of wait.reqs) {
    try { await replyPermission(r.id, "once"); } catch {}
  }
  wait.resolve(true);
  return { handled: true, reply: "once" };
}

export async function handleImageGenPermissionChoice(sessionID, choice) {
  const wait = imageGenWaits.get(sessionID);
  if (!wait) return { handled: false, reason: "no_pending" };

  imageGenWaits.delete(sessionID);

  if (choice === "reject") {
    for (const r of wait.reqs) {
      try { await replyPermission(r.id, "reject"); } catch {}
    }
    wait.resolve(false);
    return { handled: true, reply: "reject" };
  }

  for (const r of wait.reqs) {
    try { await replyPermission(r.id, "once"); } catch {}
  }
  wait.resolve(true);
  return { handled: true, reply: "once" };
}

/**
 * Polla permissões pendentes enquanto o OpenCode processa uma mensagem.
 * Monitora sessão principal + subagents (via getRelatedSessionIds).
 */
export function startPermissionWatcher({
  sessionID,
  replyTo,
  logger = console,
  getRelatedSessionIds,
  getSessionInfo,
  ensureSessionInfo,
}) {
  const handled = new Set();
  let active = true;
  let ticking = false;

  const matchesSession = (permSessionID) => {
    if (permSessionID === sessionID) return true;
    if (getRelatedSessionIds) {
      return getRelatedSessionIds().includes(permSessionID);
    }
    return false;
  };

  const tick = async () => {
    if (!active || ticking) return;
    ticking = true;
    try {
      const all = await listPermissions();
      const mine = all.filter(
        (p) =>
          matchesSession(p.sessionID) &&
          !handled.has(p.id) &&
          !isPending(p.id, p.sessionID),
      );

      for (const req of mine) {
        handled.add(req.id);
        logger.log?.(
          `[permission] ${req.permission} ${req.patterns?.[0] || ""} session=${req.sessionID} tool=${req.tool?.callID || ""}`,
        );

        if (isReadPermission(req, sessionID)) {
          await replyPermission(req.id, "once");
          logger.log?.(`[permission] auto-allow (read): ${req.id}`);
          continue;
        }

        // Bulk approve de transcrição ativo → aprova tudo
        if (isTranscribeBulkActive(sessionID)) {
          await replyPermission(req.id, "once");
          logger.log?.(`[permission] auto-allow (transcribe bulk): ${req.id}`);
          continue;
        }

        // Se já tem uma pergunta de transcrição pendente, empilha
        const permRoot = req.sessionID || sessionID;
        if (transcribeWaits.has(permRoot)) {
          const wait = transcribeWaits.get(permRoot);
          wait.reqs.push(req);
          logger.log?.(`[permission] transcribe wait queued: ${req.id}`);
          continue;
        }

        // Se parece ser transcrição, envia menu customizado
        if (looksLikeTranscribe(req)) {
          const wait = askTranscribePermission(permRoot, replyTo, logger);
          wait.reqs.push(req);
          transcribeWaits.set(permRoot, wait);
          logger.log?.(`[permission] transcribe menu sent for ${req.id}`);
          continue;
        }

        // Se parece ser geração de imagem, envia menu customizado
        if (looksLikeImageGen(req)) {
          const wait = askImageGenPermission(permRoot, replyTo, logger, req);
          wait.reqs.push(req);
          imageGenWaits.set(permRoot, wait);
          logger.log?.(`[permission] imagegen menu sent for ${req.id}`);
          continue;
        }

        // Se já tem imagem pendente, empilha
        if (imageGenWaits.has(permRoot)) {
          const wait = imageGenWaits.get(permRoot);
          wait.reqs.push(req);
          logger.log?.(`[permission] imagegen wait queued: ${req.id}`);
          continue;
        }

        let sessionMeta = getSessionInfo?.(req.sessionID) || null;
        if (!sessionMeta && ensureSessionInfo) {
          sessionMeta = await ensureSessionInfo(req.sessionID);
        }

        // Comportamento normal (com label de subagent se aplicável)
        try {
          const approved = await askUserViaWhatsApp(req, replyTo, logger, sessionMeta);
          logger.log?.(
            `[permission] usuário ${approved ? "aprovou" : "negou"}: ${req.id}`,
          );
        } catch (e) {
          if (e.message === "PERMISSION_TIMEOUT") {
            logger.warn?.(`[permission] timeout aguardando usuário: ${req.id}`);
          } else {
            logger.error?.(`[permission] falha ao pedir aprovação: ${e.message}`);
            try {
              await replyPermission(req.id, "reject");
            } catch {
              /* ignore */
            }
          }
        }
      }
    } catch (e) {
      logger.error?.(`[permission] poll error: ${e.message}`);
    } finally {
      ticking = false;
    }
  };

  const interval = setInterval(tick, config.permissions.pollMs);
  tick();

  return {
    stop() {
      active = false;
      clearInterval(interval);
      const wait = transcribeWaits.get(sessionID);
      if (wait) {
        clearTimeout(wait.timer);
        transcribeWaits.delete(sessionID);
        for (const r of wait.reqs) {
          try { replyPermission(r.id, "reject"); } catch {}
        }
        wait.reject(new Error("PERMISSION_TIMEOUT"));
      }
      const igw = imageGenWaits.get(sessionID);
      if (igw) {
        clearTimeout(igw.timer);
        imageGenWaits.delete(sessionID);
        for (const r of igw.reqs) {
          try { replyPermission(r.id, "reject"); } catch {}
        }
        igw.reject(new Error("PERMISSION_TIMEOUT"));
      }
    },
  };
}

export default {
  isReadPermission,
  listPermissions,
  replyPermission,
  handleUserPermissionChoice,
  handlePermissionDetails,
  startPermissionWatcher,
  hasPendingPermissions,
};
