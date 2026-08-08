import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import config from "./config.js";
import * as models from "./models.js";
import { startPermissionWatcher } from "./permissions.js";
import { startSessionWatch } from "./session-watch.js";
import { generateSessionTitle, DEFAULT_TITLE } from "./session-titles.js";
import { longFetch } from "./long-fetch.js";
import { startNotifyStream, stripNotifyTags, sanitizeAssistantText } from "./stream.js";
import { tools as uazTools } from "./uazapi.js";
import * as feedback from "./feedback-tracker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(__dirname, "..", "data");
const SESSIONS_FILE = path.join(DATA_DIR, "sessions.json");

function authHeader() {
  if (!config.opencode.password) return {};
  const token = Buffer.from(
    `${config.opencode.username}:${config.opencode.password}`,
  ).toString("base64");
  return { Authorization: `Basic ${token}` };
}

async function ocRequest(method, path, body, { timeoutMs, signal } = {}) {
  const url = `${config.opencode.baseUrl}${path}`;
  const headers = { ...authHeader() };
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }

  let timer;
  let aborted = false;
  if (timeoutMs && timeoutMs > 0) {
    const ctrl = new AbortController();
    init.signal = ctrl.signal;
    timer = setTimeout(() => ctrl.abort(), timeoutMs);
    // Encadeia o signal externo (ex.: /stop) ao controller interno.
    if (signal) {
      if (signal.aborted) {
        aborted = true;
        ctrl.abort();
      } else {
        signal.addEventListener("abort", () => {
          aborted = true;
          ctrl.abort();
        });
      }
    }
  } else if (signal) {
    init.signal = signal;
    if (signal.aborted) aborted = true;
    signal.addEventListener?.("abort", () => {
      aborted = true;
    });
  }

  let res;
  try {
    const fetchFn = !timeoutMs || timeoutMs <= 0 ? longFetch : fetch;
    res = await fetchFn(url, init);
  } catch (e) {
    if (e.name === "AbortError") {
      if (aborted) {
        const err = new Error(`OpenCode ${method} ${path} -> abortado pelo usuário`);
        err.code = "ABORTED";
        throw err;
      }
      const err = new Error(
        `OpenCode ${method} ${path} -> timeout após ${Math.round(timeoutMs / 1000)}s`,
      );
      err.code = "OPENCODE_TIMEOUT";
      throw err;
    }
    const cause = e.cause?.code || e.cause?.message || "";
    if (cause === "UND_ERR_BODY_TIMEOUT" || cause === "UND_ERR_HEADERS_TIMEOUT") {
      const err = new Error(
        `OpenCode ${method} ${path} -> conexão expirou aguardando resposta (${cause})`,
      );
      err.code = "OPENCODE_TIMEOUT";
      throw err;
    }
    const err = new Error(
      `OpenCode ${method} ${path} -> ${e.message}${cause ? ` (${cause})` : ""}`,
    );
    err.cause = e.cause;
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }

  const raw = await res.text();
  let data;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = raw;
  }
  if (!res.ok) {
    const err = new Error(
      `OpenCode ${method} ${path} -> ${res.status}: ${typeof data === "string" ? data : JSON.stringify(data)}`,
    );
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// --- Persistência simples do mapa contato -> sessão -----------------------
function loadSessions() {
  try {
    return JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveSessions(map) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(SESSIONS_FILE, JSON.stringify(map, null, 2));
}

/**
 * Retorna o sessionID da sessão selecionada do contato.
 * Só cria sessão automaticamente na primeira mensagem (sem sessão mapeada).
 * Nova sessão apenas via `/session new` ou `/session` (trocar).
 */
export async function getOrCreateSession(key) {
  const map = loadSessions();
  const entry = map[key];
  const now = Date.now();

  if (entry?.sessionID) {
    try {
      await ocRequest("GET", `/session/${entry.sessionID}`);
      map[key].lastUsed = now;
      saveSessions(map);
      return entry.sessionID;
    } catch (e) {
      if (e.status !== 404) throw e;
      delete map[key];
      saveSessions(map);
      const err = new Error(
        "A sessão selecionada não existe mais. Use `/session` para escolher outra ou `/session new` para criar uma nova.",
      );
      err.userFacing = true;
      throw err;
    }
  }

  const session = await ocRequest("POST", "/session", {
    title: DEFAULT_TITLE,
  });
  map[key] = { sessionID: session.id, lastUsed: now, createdAt: now, titled: false, pinned: true };
  saveSessions(map);
  return session.id;
}

function touchSession(key) {
  const map = loadSessions();
  if (map[key]) {
    map[key].lastUsed = Date.now();
    saveSessions(map);
  }
}

/**
 * Atualiza o título de uma sessão no OpenCode.
 */
export async function updateSessionTitle(sessionID, title) {
  if (!sessionID || !title) return false;
  await ocRequest("PATCH", `/session/${sessionID}`, { title: String(title).slice(0, 80) });
  return true;
}

/**
 * Gera e aplica um título descritivo após a primeira troca de mensagens.
 */
export async function maybeAutoTitle(key, sessionID, { userText, assistantText } = {}) {
  const map = loadSessions();
  const entry = map[key];
  if (!entry || entry.titled || entry.sessionID !== sessionID) return;

  const title = await generateSessionTitle({ userText, assistantText });
  await updateSessionTitle(sessionID, title);

  entry.titled = true;
  map[key] = entry;
  saveSessions(map);
}

/**
 * Extrai preview curto da última mensagem com texto (user ou assistant).
 */
function cleanPreviewText(text) {
  let t = String(text || "");
  t = t.replace(/\s*\[ids?:[^\]]+\]/gi, "");
  t = t.replace(/<br\s*\/?>/gi, " ");
  t = t.replace(/[*_~`>#]/g, "");
  t = t.replace(/\s+/g, " ").trim();
  if (t.length > 55) t = `${t.slice(0, 52)}...`;
  return t;
}

export async function getSessionMessagePreview(sessionID) {
  const msgs = await ocRequest("GET", `/session/${sessionID}/message`);
  const arr = Array.isArray(msgs) ? msgs : [];
  for (let i = arr.length - 1; i >= 0; i--) {
    const role = arr[i].info?.role;
    if (role !== "user" && role !== "assistant") continue;
    const parts = arr[i].parts || [];
    for (let j = parts.length - 1; j >= 0; j--) {
      const p = parts[j];
      if (p.type !== "text" || !p.text) continue;
      const preview = cleanPreviewText(p.text);
      if (preview) return preview;
    }
  }
  return "";
}

/**
 * Lista sessões brutas do OpenCode (inclui parentID, agent, etc.).
 */
export async function listAllSessionsRaw() {
  const sessions = await ocRequest("GET", "/session");
  return Array.isArray(sessions) ? sessions : [];
}

/**
 * Lista as sessões mais recentes do servidor OpenCode.
 * @param {number} limit
 * @param {{ withPreview?: boolean }} opts
 * @returns {Promise<Array<{id:string,title:string,updated:number,preview?:string}>>}
 */
export async function listSessions(limit = 10, { withPreview = false } = {}) {
  const sessions = await ocRequest("GET", "/session");
  const arr = Array.isArray(sessions) ? sessions : [];
  const list = arr
    .map((s) => ({
      id: s.id,
      title: s.title || "(sem título)",
      updated: s.time?.updated || s.time?.created || 0,
    }))
    .sort((a, b) => b.updated - a.updated)
    .slice(0, limit);

  if (withPreview && list.length) {
    await Promise.all(
      list.map(async (s) => {
        try {
          s.preview = await getSessionMessagePreview(s.id);
        } catch {
          s.preview = "";
        }
      }),
    );
  }

  return list;
}

/**
 * Fixa a sessão atual de um contato (selecionada via /session).
 */
export function setCurrentSession(key, sessionID) {
  const map = loadSessions();
  const now = Date.now();
  map[key] = { ...(map[key] || {}), sessionID, lastUsed: now, pinned: true };
  saveSessions(map);
  return sessionID;
}

/**
 * Retorna o sessionID atualmente associado ao contato (sem criar).
 */
export function getCurrentSessionId(key) {
  const map = loadSessions();
  return map[key]?.sessionID || null;
}

/**
 * Detalhes completos de uma sessão (cost, tokens, model, etc.).
 */
export async function getSession(sessionID) {
  return ocRequest("GET", `/session/${sessionID}`);
}

/**
 * Conta mensagens da sessão por papel (user/assistant).
 */
export async function countSessionMessages(sessionID) {
  const msgs = await ocRequest("GET", `/session/${sessionID}/message`);
  const arr = Array.isArray(msgs) ? msgs : [];
  let user = 0;
  let assistant = 0;
  for (const m of arr) {
    const role = m.info?.role;
    if (role === "user") user++;
    else if (role === "assistant") assistant++;
  }
  return { total: arr.length, user, assistant };
}

/**
 * Agrega cost/tokens de todas as sessões (similar ao `opencode stats` CLI).
 */
export async function getGlobalStats() {
  const sessions = await ocRequest("GET", "/session");
  const arr = Array.isArray(sessions) ? sessions : [];

  const totals = {
    sessions: arr.length,
    messages: 0,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    byModel: new Map(),
  };

  for (const s of arr) {
    totals.cost += s.cost || 0;
    const t = s.tokens || {};
    totals.tokens.input += t.input || 0;
    totals.tokens.output += t.output || 0;
    totals.tokens.reasoning += t.reasoning || 0;
    totals.tokens.cache.read += t.cache?.read || 0;
    totals.tokens.cache.write += t.cache?.write || 0;

    const modelKey = s.model ? `${s.model.providerID}/${s.model.id}` : "desconhecido";
    const entry = totals.byModel.get(modelKey) || {
      id: modelKey,
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    entry.cost += s.cost || 0;
    entry.tokens.input += t.input || 0;
    entry.tokens.output += t.output || 0;
    entry.tokens.reasoning += t.reasoning || 0;
    entry.tokens.cache.read += t.cache?.read || 0;
    entry.tokens.cache.write += t.cache?.write || 0;
    totals.byModel.set(modelKey, entry);

    try {
      const mc = await countSessionMessages(s.id);
      totals.messages += mc.total;
    } catch {
      /* ignore */
    }
  }

  totals.byModel = [...totals.byModel.values()].sort((a, b) => b.cost - a.cost);
  return totals;
}

/**
 * Apaga a sessão atual do contato no OpenCode e remove o vínculo local.
 * A próxima mensagem criará uma sessão nova do zero.
 */
export async function clearCurrentSession(key) {
  const map = loadSessions();
  const sessionID = map[key]?.sessionID;
  if (!sessionID) return { cleared: false, reason: "no_session" };

  try {
    await ocRequest("DELETE", `/session/${sessionID}`);
  } catch (e) {
    // Sessão já removida no servidor — segue limpando o mapa local.
    if (e.status !== 404) throw e;
  }

  delete map[key];
  saveSessions(map);
  return { cleared: true, sessionID };
}

/**
 * Classifica erros da API do OpenCode em categorias legíveis.
 * Retorna null se não houver erro.
 */
function classifyApiError(response) {
  const err = response?.info?.error;
  if (!err) return null;

  const msg = err?.data?.message || err?.message || String(err);
  const status = err?.data?.statusCode || err?.statusCode;

  // Saldo insuficiente (opencode.ai billing) — só quando a mensagem confirma
  if (/insufficient balance/i.test(msg)) {
    return {
      code: "BILLING",
      userMsg:
        "⚠️ *Saldo do OpenCode esgotado.*\n\nO plano de créditos do Apollo zerou. Para recarregar:\nhttps://opencode.ai/workspace/wrk_01KPSBB192FYS3AWZYQ5ZJTV35/billing",
    };
  }

  // OpenRouter — créditos insuficientes (402). NÃO confundir com contexto longo:
  // a mensagem menciona "max_tokens" mas o problema é saldo, não histórico.
  if (
    status === 402 ||
    /requires more credits|can only afford|insufficient credits|payment required/i.test(msg)
  ) {
    return {
      code: "OPENROUTER_BILLING",
      userMsg:
        "💳 *Saldo do OpenRouter insuficiente para este modelo pago.*\n\nO Kimi e outros modelos pagos precisam de créditos na conta OpenRouter.\n\nRecarregue em https://openrouter.ai/credits ou use `/model` para voltar ao Nemotron (free).",
    };
  }

  // Rate limit
  if (status === 429 || /rate.?limit|too many requests/i.test(msg)) {
    return {
      code: "RATE_LIMIT",
      userMsg: "⏳ *Limite de requisições atingido.* Aguarde alguns segundos e tente novamente.",
    };
  }

  // Contexto excedido (histórico da sessão grande demais pro modelo)
  if (/context.?length|context.?window|context length exceeded/i.test(msg)) {
    return {
      code: "CONTEXT",
      userMsg:
        "📏 *Contexto da sessão muito longo.*\n\nUse `/clear` para limpar o histórico e recomeçar, ou `/session new` para abrir uma conversa nova.",
    };
  }

  // Limite de tokens de saída do modelo (não confundir com saldo OpenRouter)
  if (/token.?limit|max.?tokens exceeded|maximum context length/i.test(msg)) {
    return {
      code: "CONTEXT",
      userMsg:
        "📏 *Contexto da sessão muito longo.*\n\nUse `/clear` para limpar o histórico e recomeçar, ou `/session new` para abrir uma conversa nova.",
    };
  }

  // OpenRouter — política de privacidade / guardrails
  if (/guardrail|data policy|privacy/i.test(msg)) {
    return {
      code: "OPENROUTER_POLICY",
      userMsg:
        "⚠️ *OpenRouter bloqueou o modelo.*\n\nAcesse https://openrouter.ai/settings/privacy e ajuste a política de dados para permitir modelos free.\n\nDepois tente novamente.",
    };
  }

  // Chave de API inválida
  if (status === 403 || /invalid.?api.?key|unauthorized|forbidden/i.test(msg)) {
    return {
      code: "AUTH",
      userMsg: `🔑 *Erro de autenticação com o provedor de IA.* Verifique as chaves de API.\n\n_Detalhe: ${msg.slice(0, 120)}_`,
    };
  }

  // Timeout do provedor (OpenRouter free demora ou fica idle entre tool calls)
  const errCode = err?.data?.code || err?.code;
  if (
    status === 504 ||
    errCode === 504 ||
    /timeout|idle timeout exceeded|provider returned error/i.test(msg)
  ) {
    return {
      code: "TIMEOUT",
      userMsg:
        "⏱️ *O modelo demorou demais e o provedor encerrou a conexão.*\n\nComum em modelos free (Nemotron) em tarefas longas. Use a tool `switch_model_mode` com mode=`research` (DeepSeek V4 Pro) antes de pesquisas pesadas, ou `/model` para trocar manualmente.",
    };
  }

  // Erro genérico mas identificado
  return {
    code: "API_ERROR",
    userMsg: `❌ *Erro ao gerar resposta.*\n\n_${msg.slice(0, 200)}_`,
  };
}

/**
 * Extrai o texto consolidado da resposta do OpenCode.
 * A resposta é { info, parts: [...] } — pegamos as partes do tipo "text".
 * Se houver erro de API na resposta, lança um erro classificado.
 */
function extractText(response) {
  // Verificar erro na resposta (campo info.error)
  const apiErr = classifyApiError(response);
  if (apiErr) {
    const e = new Error(apiErr.userMsg);
    e.code = apiErr.code;
    e.userFacing = true;
    throw e;
  }

  const parts = response?.parts || [];
  const texts = parts
    .filter((p) => p && p.type === "text" && typeof p.text === "string")
    .map((p) => p.text.trim())
    .filter(Boolean);
  // Remove notify (já entregues via SSE) e raciocínio interno (thinking tags).
  return sanitizeAssistantText(texts.join("\n\n"));
}

/** Zen sem saldo — pula tentativa até reiniciar o processo ou recarregar. */
let zenDepleted = false;

function isZenModel(model) {
  return model?.providerID === "opencode";
}

function fallbackModelObj() {
  return normalizeModel(config.opencode.fallbackModel);
}

function modelKey(model) {
  if (!model) return "";
  return `${model.providerID}/${model.modelID}`;
}

function modelLabel(model) {
  const key = modelKey(model);
  const found = models.MODELS.find((m) => m.id === key);
  return found?.name || key || "outro modelo";
}

/** Modelos alternativos quando o atual dá timeout (OpenRouter first). */
function timeoutFallbackModels(current) {
  const cur = modelKey(current);
  const preferred = [
    "openrouter/deepseek/deepseek-v4-pro",
    "openrouter/nex-agi/nex-n2-pro:free",
    "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free",
    config.opencode.fallbackModel,
  ];
  const seen = new Set([cur]);
  const out = [];
  for (const id of preferred) {
    const m = normalizeModel(id);
    const k = modelKey(m);
    if (!m || seen.has(k)) continue;
    seen.add(k);
    out.push(m);
  }
  for (const entry of models.MODELS) {
    const m = normalizeModel(entry.id);
    const k = modelKey(m);
    if (!m || seen.has(k)) continue;
    seen.add(k);
    out.push(m);
  }
  return out;
}

function isTimeoutError(apiErr) {
  return apiErr?.code === "TIMEOUT";
}

function buildSwitchNotice() {
  const label = config.opencode.fallbackModelLabel || config.opencode.fallbackModel;
  return [
    "⚠️ *Créditos do OpenCode Zen esgotaram.*",
    "",
    `Alternando para OpenRouter com *${label}* para responder sua mensagem...`,
  ].join("\n");
}

/**
 * Envia mensagem à sessão e retorna a resposta bruta do OpenCode.
 */
async function postSessionMessage(sessionID, input, { model, agent, system, signal, replyTo, contactKey } = {}) {
  const resolvedAgent = agent || config.opencode.agent;
  const body = {
    parts: buildParts(input),
    ...(resolvedAgent ? { agent: resolvedAgent } : {}),
    ...(model ? { model } : {}),
    ...(system ? { system } : {}),
  };
  const sessionWatch = replyTo
    ? startSessionWatch({ rootSessionID: sessionID, replyTo, contactKey })
    : null;
  const watcher = replyTo
    ? startPermissionWatcher({
        sessionID,
        replyTo,
        getRelatedSessionIds: () => sessionWatch?.getRelatedSessionIds() || [sessionID],
        getSessionInfo: (id) => sessionWatch?.getSessionInfo(id) || null,
        ensureSessionInfo: (id) => sessionWatch?.ensureSessionInfo(id) || null,
      })
    : null;

  // Narração em tempo real: cada <notify_user> completo vira um balão.
  const stream = replyTo
    ? startNotifyStream({
        sessionID,
        onNotify: async (text) => {
          try {
            await uazTools.sendText({ text, to: replyTo });
            if (contactKey) feedback.markSent(contactKey);
          } catch (e) {
            console.warn(`[stream] falha ao enviar notify: ${e.message}`);
          }
        },
      })
    : null;

  if (signal) {
    signal.addEventListener?.("abort", () => {
      abortSession(sessionID).catch(() => {});
    });
  }

  try {
    // Sem timeout na bridge: o POST fica aberto enquanto o OpenCode processa
    // (incl. espera de permissão do usuário). /stop aborta via signal.
    return await ocRequest(
      "POST",
      `/session/${sessionID}/message`,
      body,
      { timeoutMs: 0, signal },
    );
  } finally {
    watcher?.stop();
    sessionWatch?.stop();
    // Pequeno atraso para o SSE entregar o último bloco antes de fechar.
    if (stream) setTimeout(() => stream.stop(), 1500);
  }
}

/**
 * Executa ask com fallback automático para OpenRouter quando Zen estiver sem saldo.
 * @returns {Promise<{ text: string, switched?: boolean, switchNotice?: string }>}
 */
async function askWithFallback(sessionID, key, input, opts = {}) {
  const requested = normalizeModel(opts.model || config.opencode.model);
  const fallback = fallbackModelObj();
  const system =
    opts.system ||
    (config.systemPrompt.enabled ? config.systemPrompt.text : undefined);

  const tryModel = async (model) => {
    const response = await postSessionMessage(sessionID, input, {
      model,
      agent: opts.agent,
      system,
      signal: opts.signal,
      replyTo: opts.replyTo,
      contactKey: key,
    });
    const apiErr = classifyApiError(response);
    return { response, apiErr };
  };

  // Se Zen já está esgotado, vai direto pro fallback.
  if (zenDepleted && isZenModel(requested) && fallback) {
    const { response, apiErr } = await tryModel(fallback);
    if (apiErr) {
      const e = new Error(apiErr.userMsg);
      e.code = apiErr.code;
      e.userFacing = true;
      throw e;
    }
    const text = extractText(response);
    return { text: text || "(Apollo não retornou texto.)", switched: false };
  }

  // Tenta o modelo pedido (geralmente Zen).
  const { response, apiErr } = await tryModel(requested);

  if (apiErr?.code === "BILLING" && isZenModel(requested) && fallback) {
    zenDepleted = true;
    console.warn("[opencode] Zen sem saldo — alternando para OpenRouter:", config.opencode.fallbackModel);

    // Reenvia a mesma mensagem do usuário ao modelo fallback.
    const retry = await tryModel(fallback);
    if (retry.apiErr) {
      const e = new Error(
        `${buildSwitchNotice()}\n\n❌ O fallback também falhou: ${retry.apiErr.userMsg}`,
      );
      e.code = retry.apiErr.code;
      e.userFacing = true;
      throw e;
    }
    const text = extractText(retry.response);
    return {
      text: text || "(Apollo não retornou texto.)",
      switched: true,
      switchNotice: buildSwitchNotice(),
    };
  }

  // Timeout do provedor → tenta outros modelos antes de desistir.
  if (isTimeoutError(apiErr)) {
    console.warn(`[opencode] timeout em ${modelKey(requested)} — tentando fallbacks`);
    for (const alt of timeoutFallbackModels(requested)) {
      console.warn(`[opencode] retry pós-timeout com ${modelKey(alt)}`);
      const retry = await tryModel(alt);
      if (!retry.apiErr) {
        const text = extractText(retry.response);
        return {
          text: text || "(Apollo não retornou texto.)",
          switched: true,
          switchNotice: `⚠️ *${modelLabel(requested)}* deu timeout — continuei com *${modelLabel(alt)}*.`,
        };
      }
      if (!isTimeoutError(retry.apiErr)) {
        const e = new Error(retry.apiErr.userMsg);
        e.code = retry.apiErr.code;
        e.userFacing = true;
        throw e;
      }
    }
  }

  if (apiErr) {
    const e = new Error(apiErr.userMsg);
    e.code = apiErr.code;
    e.userFacing = true;
    throw e;
  }

  const text = extractText(response);
  return { text: text || "(Apollo não retornou texto.)", switched: false };
}

/**
 * A API do OpenCode (serve) espera model como objeto:
 *   { providerID: "opencode", modelID: "kimi-k2.6" }
 * Aceita também string "provider/model" (formato CLI/config).
 */
function normalizeModel(model) {
  if (!model) return undefined;
  if (typeof model === "object" && model.providerID && model.modelID) {
    return { providerID: model.providerID, modelID: model.modelID };
  }
  if (typeof model === "string") {
    const slash = model.indexOf("/");
    if (slash > 0) {
      return {
        providerID: model.slice(0, slash),
        modelID: model.slice(slash + 1),
      };
    }
  }
  return undefined;
}

/**
 * Constrói os "parts" do OpenCode a partir de uma entrada flexível.
 * @param {string|object} input  string (texto) OU { text?, files?: [{dataUrl, mimetype, filename}] }
 */
function buildParts(input) {
  if (typeof input === "string") {
    return [{ type: "text", text: input }];
  }
  const parts = [];
  if (input?.text) parts.push({ type: "text", text: input.text });
  for (const f of input?.files || []) {
    parts.push({
      type: "file",
      mime: f.mimetype || "application/octet-stream",
      filename: f.filename || "arquivo",
      url: f.dataUrl, // data:<mime>;base64,<...>
    });
  }
  if (parts.length === 0) parts.push({ type: "text", text: "" });
  return parts;
}

/**
 * Envia uma mensagem do usuário para a sessão e aguarda a resposta do Apollo.
 * Faz fallback automático para OpenRouter se Zen estiver sem saldo.
 * @returns {Promise<{ text: string, switched?: boolean, switchNotice?: string }>}
 */
export async function ask(key, input, opts = {}) {
  const sessionID = opts.sessionID || (await getOrCreateSession(key));
  const result = await askWithFallback(sessionID, key, input, opts);
  touchSession(key);
  return result;
}

/**
 * Aborta a geração em andamento de uma sessão (usado pelo /stop).
 */
export async function abortSession(sessionID) {
  if (!sessionID) return false;
  try {
    await ocRequest("POST", `/session/${sessionID}/abort`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Apaga uma sessão pelo ID (usado pelo /session kill).
 */
export async function deleteSession(sessionID) {
  if (!sessionID) return false;
  try {
    await ocRequest("DELETE", `/session/${sessionID}`);
  } catch (e) {
    if (e.status !== 404) throw e;
  }
  // Remove qualquer vínculo local que aponte para essa sessão.
  const map = loadSessions();
  let changed = false;
  for (const k of Object.keys(map)) {
    if (map[k]?.sessionID === sessionID) {
      delete map[k];
      changed = true;
    }
  }
  if (changed) saveSessions(map);
  return true;
}

/**
 * Apaga TODAS as sessões do servidor OpenCode e limpa o mapa local.
 * Usado pelo /reset-sessions.
 * @returns {Promise<{deleted:number}>}
 */
export async function deleteAllSessions() {
  let list = [];
  try {
    list = await ocRequest("GET", "/session");
  } catch {
    list = [];
  }
  const ids = (Array.isArray(list) ? list : []).map((s) => s.id).filter(Boolean);
  let deleted = 0;
  for (const id of ids) {
    try {
      await ocRequest("DELETE", `/session/${id}`);
      deleted++;
    } catch (e) {
      if (e.status !== 404) {
        /* segue mesmo se uma falhar */
      }
    }
  }
  // Zera o mapa local de vínculos.
  saveSessions({});
  return { deleted };
}

/**
 * Cria uma nova sessão e a associa ao contato, SEM apagar a anterior.
 * A sessão antiga continua acessível via /session.
 */
export async function newSession(key) {
  const now = Date.now();
  const session = await ocRequest("POST", "/session", { title: DEFAULT_TITLE });
  const map = loadSessions();
  map[key] = { sessionID: session.id, lastUsed: now, createdAt: now, titled: false, pinned: true };
  saveSessions(map);
  return session.id;
}

/**
 * Envia uma mensagem anônima/efêmera: cria sessão temporária, responde e apaga.
 * O agente é o mesmo (mesmo modelo/MCP) mas opera em modo somente-leitura.
 * @param {string} key       contato (para replyTo / permission watcher)
 * @param {string} text      pergunta do usuário
 * @param {object} [opts]    replyTo, signal, model
 * @returns {Promise<string>}
 */
export async function askAnonymous(key, text, opts = {}) {
  // 1. Cria sessão temporária (sem associar ao contato)
  const tmpSession = await ocRequest("POST", "/session", { title: "anon-ephemeral" });
  const sessionID = tmpSession.id;

  // 2. System prompt restrito: mesmas regras de WhatsApp, mas somente-leitura
  const baseSystem = config.systemPrompt.enabled ? config.systemPrompt.text : "";
  const anonSystem = [
    baseSystem,
    "",
    "⚠️ MODO ANÔNIMO (ephemeral): esta mensagem é de consulta rápida e NÃO deve ser armazenada no histórico. Você PODE ler arquivos, notas e ferramentas read-only. Você NÃO deve criar, editar, mover ou excluir arquivos, notas do vault, artefatos ou qualquer conteúdo. Não chame vault_pull nem publish_artifact. Se a pergunta exigir criação, informe que no modo anônimo apenas consultas são permitidas.",
  ].join("\n").trim();

  const model = normalizeModel(opts.model || config.opencode.model);
  const body = {
    parts: buildParts(text),
    ...(config.opencode.agent ? { agent: config.opencode.agent } : {}),
    ...(model ? { model } : {}),
    system: anonSystem,
  };

  const watcher = opts.replyTo
    ? startPermissionWatcher({ sessionID, replyTo: opts.replyTo })
    : null;

  if (opts.signal) {
    opts.signal.addEventListener?.("abort", () => {
      abortSession(sessionID).catch(() => {});
    });
  }

  let response;
  try {
    response = await ocRequest(
      "POST",
      `/session/${sessionID}/message`,
      body,
      { timeoutMs: 0, signal: opts.signal },
    );
  } finally {
    watcher?.stop();
  }

  const answer = extractText(response) || "(Apollo não retornou texto.)";

  // 3. Apaga a sessão temporária (fire-and-forget)
  ocRequest("DELETE", `/session/${sessionID}`).catch(() => {});

  return answer;
}

/**
 * Health check do servidor OpenCode.
 */
export async function health() {
  return ocRequest("GET", "/global/health");
}

export default {
  ask,
  askAnonymous,
  newSession,
  abortSession,
  deleteSession,
  deleteAllSessions,
  getOrCreateSession,
  listSessions,
  setCurrentSession,
  getCurrentSessionId,
  clearCurrentSession,
  getSession,
  countSessionMessages,
  getGlobalStats,
  updateSessionTitle,
  maybeAutoTitle,
  health,
};
