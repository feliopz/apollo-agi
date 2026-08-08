import config from "./config.js";
import * as opencode from "./opencode.js";
import { tools as uazTools } from "./uazapi.js";
import * as media from "./media.js";
import { splitIntoBalloons, sleep } from "./reply.js";
import MessageDebouncer from "./debounce.js";
import * as commands from "./commands.js";
import * as models from "./models.js";
import * as permissions from "./permissions.js";
import * as gate from "./gate.js";
import * as queue from "./queue.js";
import * as feedback from "./feedback-tracker.js";

/**
 * Extrai os campos relevantes do payload do webhook Uazapi.
 * O Uazapi pode enviar o corpo direto (objeto) ou dentro de um array
 * (ex.: quando passa por n8n/proxy). Tratamos ambos.
 */
/**
 * Extrai o texto da mensagem citada (reply/quote), cobrindo vários formatos
 * possíveis do payload Uazapi/Baileys.
 */
function extractQuotedText(message = {}, content) {
  const ci =
    (typeof content === "object" && content?.contextInfo) ||
    message.contextInfo ||
    message.context ||
    {};
  const q =
    ci.quotedMessage ||
    ci.quoted ||
    message.quotedMessage ||
    (typeof message.quoted === "object" ? message.quoted : null) ||
    null;

  const fromQuoted = (obj) => {
    if (!obj || typeof obj !== "object") return "";
    return (
      obj.conversation ||
      obj.text ||
      obj.caption ||
      obj.extendedTextMessage?.text ||
      obj.imageMessage?.caption ||
      obj.videoMessage?.caption ||
      obj.documentMessage?.caption ||
      ""
    );
  };

  let text = fromQuoted(q);
  // Alguns proxies entregam o texto citado direto como string.
  if (!text && typeof message.quoted === "string") text = "";
  if (!text && typeof ci.quotedText === "string") text = ci.quotedText;
  return String(text || "").trim();
}

export function parseWebhook(rawBody) {
  const root = Array.isArray(rawBody) ? rawBody[0] : rawBody;
  const body = root?.body || root; // alguns proxies aninham em "body"
  const message = body?.message || {};
  const chat = body?.chat || {};
  const content = message?.content;

  return {
    eventType: body?.EventType,
    instanceName: body?.instanceName,
    token: body?.token,
    fromMe: !!message.fromMe,
    isGroup: !!message.isGroup,
    sender: message.sender, // pode ser @lid
    senderPn: message.sender_pn, // pode ser @s.whatsapp.net
    chatId: message.chatid,
    chatLid: message.chatlid,
    messageId: message.id || message.messageid, // /message/download usa o "id" completo
    buttonOrListid: message.buttonOrListid || "", // id selecionado em botão/lista
    messageType: message.messageType, // Conversation, AudioMessage, ImageMessage...
    mediaType: message.mediaType, // ptt, image, document...
    type: message.type, // text | media
    text: typeof message.text === "string" ? message.text : message.content || "",
    // A legenda da imagem pode vir em vários lugares dependendo da Uazapi:
    // message.text, message.caption, content.caption, content.text.
    caption:
      (typeof content === "object" && (content?.caption || content?.text)) ||
      (typeof message.caption === "string" ? message.caption : "") ||
      "",
    mimetype: typeof content === "object" ? content?.mimetype : undefined,
    fileName:
      (typeof content === "object" && (content?.fileName || content?.filename || content?.title)) ||
      message.fileName ||
      message.filename ||
      "",
    // Mensagem que o usuário CITOU (reply). A Uazapi varia o formato; tentamos
    // vários caminhos. Guardamos o texto citado para dar contexto ao agente.
    quotedText: extractQuotedText(message, content),
    vote: typeof message.vote === "string" ? message.vote : "", // texto da opção votada
    // chave da enquete original (para agrupar/consumir votos de uma mesma poll)
    pollKey:
      (typeof content === "object" && content?.pollCreationMessageKey?.ID) ||
      message?.quoted ||
      "",
    senderName: message.senderName || chat.wa_name || chat.name,
    raw: body,
  };
}

/**
 * Classifica o tipo de conteúdo da mensagem.
 * @returns {"text"|"audio"|"image"|"document"|"poll"|"unsupported"}
 */
export function classify(parsed) {
  const mt = (parsed.messageType || "").toLowerCase();
  const media = (parsed.mediaType || "").toLowerCase();
  const mime = (parsed.mimetype || "").toLowerCase();
  if (mt.includes("poll") || parsed.type === "poll") return "poll";
  if (mt.includes("audio") || media === "ptt" || media === "audio") return "audio";
  if (mt.includes("image") || media === "image") return "image";
  if (
    mt.includes("document") ||
    media === "document" ||
    mime.includes("pdf") ||
    mime.includes("msword") ||
    mime.includes("officedocument")
  )
    return "document";
  if (mt.includes("conversation") || mt.includes("extendedtext") || parsed.type === "text" || (parsed.text && parsed.type !== "media"))
    return "text";
  return "unsupported";
}

/**
 * Verifica se o remetente está na whitelist (s.whatsapp.net OU @lid).
 */
export function isAllowedSender(parsed) {
  const candidates = [parsed.sender, parsed.senderPn, parsed.chatId, parsed.chatLid]
    .filter(Boolean)
    .map((s) => String(s).toLowerCase());
  const allowed = config.owner.allowedSenders.map((s) => s.toLowerCase());
  return candidates.some((c) => allowed.includes(c));
}

/**
 * Converte uma mensagem recebida num "item" normalizado para o lote do debounce.
 * Faz o trabalho pesado de mídia (transcrição de áudio / base64 de imagem).
 * @returns {Promise<{kind:string, text?:string, file?:object}|null>}
 */
async function normalizeMessage(parsed, logger) {
  const kind = classify(parsed);

  const messageId = parsed.messageId || "";
  const quoted = (parsed.quotedText || "").trim();
  const quotePrefix = quoted
    ? `[USER RESPONDENDO A ESTA MENSAGEM: "${quoted}"]\n`
    : "";

  if (kind === "text") {
    const t = (parsed.text || "").trim();
    if (!t) return null;
    return { kind: "text", text: quotePrefix + t, messageId };
  }

  if (kind === "audio") {
    try {
      const transcription = await media.audioToText(parsed.messageId);
      logger.log?.(`[media] áudio transcrito: "${transcription.slice(0, 60)}..."`);
      return {
        kind: "audio",
        text: `🎙️ (áudio transcrito): ${transcription}`,
        messageId,
      };
    } catch (e) {
      logger.error?.(`[media] falha ao transcrever áudio: ${e.message}`);
      return {
        kind: "text",
        text: "[Recebi um áudio mas não consegui transcrever.]",
        messageId,
      };
    }
  }

  if (kind === "image") {
    try {
      const img = await media.imageToDataUrl(parsed.messageId, parsed.mimetype);
      const caption = (parsed.caption || parsed.text || "").trim();
      return {
        kind: "image",
        text: quotePrefix + (caption || "[imagem enviada]"),
        file: img, // { dataUrl, mimetype, filename }
        messageId,
      };
    } catch (e) {
      logger.error?.(`[media] falha ao baixar imagem: ${e.message}`);
      return {
        kind: "text",
        text: "[Recebi uma imagem mas não consegui carregá-la.]",
        messageId,
      };
    }
  }

  if (kind === "document") {
    try {
      const doc = await media.documentToText(parsed.messageId, {
        mimetype: parsed.mimetype,
        filename: parsed.fileName,
      });
      const caption = (parsed.caption || parsed.text || "").trim();
      const lines = [
        `📄 Documento: *${doc.filename}* (${doc.pages || "?"} pág.)`,
        caption ? `Legenda: ${caption}` : "",
        "",
        doc.text,
      ].filter((l, i) => i > 1 || l);
      if (doc.truncated) {
        lines.push("", `_[Texto truncado — ${doc.totalChars} caracteres no total]_`);
      }
      logger.log?.(`[media] PDF extraído: ${doc.filename} (${doc.totalChars} chars)`);
      return {
        kind: "document",
        text: quotePrefix + lines.join("\n"),
        messageId,
      };
    } catch (e) {
      logger.error?.(`[media] falha ao ler documento: ${e.message}`);
      const name = parsed.fileName || "documento";
      return {
        kind: "text",
        text: `[Recebi o arquivo "${name}" mas não consegui extrair o texto: ${e.message}]`,
        messageId,
      };
    }
  }

  if (kind === "poll") {
    const opt = (parsed.vote || "").trim();
    if (!opt) return null; // voto sem texto legível (não conseguimos descriptografar)
    return { kind: "poll", text: opt, pollKey: parsed.pollKey, messageId };
  }

  return null;
}

/**
 * Conjunto de pollKeys já processadas — votos posteriores dessas enquetes
 * são ignorados (evita reprocessar a mesma poll a cada novo voto).
 */
const consumedPolls = new Set();

/**
 * Anexa o messageId da Uazapi ao texto, para o agente poder reagir/citar.
 * Formato: "conteúdo [id:5531...:3EB0...]"
 */
function withMessageId(text, messageId) {
  const t = (text || "").trim();
  if (!t) return "";
  if (!messageId) return t;
  return `${t} [id:${messageId}]`;
}

/**
 * Agrega os itens de um lote num único input para o OpenCode.
 * Concatena textos (cada um com seu messageId), junta arquivos e consolida enquetes.
 */
function aggregate(items) {
  const texts = [];
  const files = [];
  const pollVotes = [];
  const pollIds = [];

  for (const it of items) {
    if (it.kind === "poll") {
      if (it.text) pollVotes.push(it.text);
      if (it.messageId) pollIds.push(it.messageId);
      continue;
    }
    if (it.text) texts.push(withMessageId(it.text, it.messageId));
    if (it.file) files.push(it.file);
  }

  if (pollVotes.length) {
    const uniq = [...new Set(pollVotes)];
    const ids = [...new Set(pollIds)];
    let line = `🗳️ (resposta da enquete): ${uniq.join(", ")}`;
    if (ids.length) line += ` [ids:${ids.join(", ")}]`;
    texts.push(line);
  }

  return { text: texts.join("\n\n").trim(), files };
}

/**
 * Envia a resposta do Apollo ao WhatsApp, dividida em balões.
 * O PRIMEIRO balão cita a mensagem original do usuário (replyTo), deixando
 * claro a qual mensagem o Apollo está respondendo.
 */
async function sendReply(answer, replyTo, logger, replyToMessageId) {
  const balloons = splitIntoBalloons(answer);
  if (balloons.length === 0) return;
  for (let i = 0; i < balloons.length; i++) {
    const payload = { text: balloons[i], to: replyTo };
    if (i === 0 && replyToMessageId) payload.replyId = replyToMessageId;
    await uazTools.sendText(payload);
    if (i < balloons.length - 1 && config.split.delayMs > 0) {
      if (config.behavior.sendTyping) {
        try {
          await uazTools.presence({ state: "composing", to: replyTo, durationMs: config.split.delayMs });
        } catch {
          /* ignore */
        }
      }
      await sleep(config.split.delayMs);
    }
  }
  logger.log?.(`[reply] ${balloons.length} balão(ões) enviado(s) para ${replyTo}`);
}

// ---------------------------------------------------------------------------
// Debouncer: agrega rajadas por contato e processa de uma vez.
// ---------------------------------------------------------------------------
// Quando o debounce fecha um lote, ele NÃO responde direto: enfileira o job na
// fila serializada do contato (uma resposta por vez, na ordem).
const debouncer = new MessageDebouncer(async (key, items) => {
  const meta = items[0]?._meta || {};
  const replyTo = meta.replyTo;
  const contactKey = meta.contactKey || key;

  const { text, files } = aggregate(items);
  if (!text && files.length === 0) return;

  // Marca enquetes deste lote como consumidas (votos futuros serão ignorados).
  for (const it of items) {
    if (it.kind === "poll" && it.pollKey) consumedPolls.add(it.pollKey);
  }

  // ID da última mensagem do lote — usado para citar (reply-to) e reagir ⏳.
  const lastMessageId = [...items].reverse().find((i) => i.messageId)?.messageId;

  // onQueued: este lote ficou ESPERANDO na fila → reage ⏳ para o usuário saber.
  const onQueued = async () => {
    if (!lastMessageId) return;
    try {
      await uazTools.react({ messageId: lastMessageId, emoji: "⏳" });
    } catch {
      /* ignore */
    }
  };

  queue.enqueue(
    contactKey,
    (signal) => answerJob({ contactKey, replyTo, text, files, lastMessageId, signal }),
    onQueued,
  );
});

/**
 * Job de resposta de UM lote (já dentro da fila serializada).
 */
async function answerJob({ contactKey, replyTo, text, files, lastMessageId, signal }) {
  const logger = console;

  feedback.beginJob(contactKey);

  if (config.behavior.sendTyping) {
    try {
      await uazTools.presence({ state: "composing", to: replyTo, durationMs: 4000 });
    } catch {
      /* ignore */
    }
  }

  // Aviso de "pensando..." só se ainda não houve nenhum feedback ao usuário.
  let thinkingTimer;
  if (config.thinking.enabled && config.thinking.afterMs > 0) {
    thinkingTimer = setTimeout(async () => {
      if (feedback.wasSent(contactKey)) return;
      logger.log?.(`[thinking] aviso enviado para ${replyTo}`);
      try {
        await uazTools.sendText({ text: config.thinking.text, to: replyTo });
        feedback.markSent(contactKey);
      } catch {
        /* ignore */
      }
    }, config.thinking.afterMs);
  }

  let sessionID;
  try {
    const model = models.getCurrentModel();
    const agent = models.getCurrentAgent();
    sessionID = await opencode.getOrCreateSession(contactKey);
    queue.setActiveSession(contactKey, sessionID);
    const result = await opencode.ask(
      contactKey,
      { text, files },
      { model: model.id, agent, replyTo, sessionID, signal },
    );

    if (result.switched && result.switchNotice) {
      await uazTools.sendText({ text: result.switchNotice, to: replyTo });
    }

    await sendReply(result.text, replyTo, logger, lastMessageId);

    // Título automático da sessão (async, não bloqueia).
    opencode
      .maybeAutoTitle(contactKey, sessionID, { userText: text, assistantText: result.text })
      .catch((e) => logger.warn?.(`[session-title] ${e.message}`));
  } catch (e) {
    if (e.code === "ABORTED") {
      logger.warn?.(`[flush] resposta abortada (/stop) para ${replyTo}`);
      return;
    }

    const isTimeout = e.code === "OPENCODE_TIMEOUT";
    const waitingPermission =
      isTimeout &&
      permissions.hasPendingPermissions(
        sessionID || opencode.getCurrentSessionId(contactKey),
      );

    if (waitingPermission) {
      logger.warn?.(`[flush] timeout da bridge ignorado — aguardando permissão do usuário`);
      return;
    }

    logger.error?.(
      `[flush] ${isTimeout ? "TIMEOUT" : "erro"} no fluxo Apollo: ${e.message}${e.cause ? ` | ${e.cause}` : ""}`,
    );

    // Erros user-facing já têm mensagem formatada (billing, rate limit, etc.)
    const msg = e.userFacing
      ? e.message
      : isTimeout
        ? "⏱️ Demorei demais nessa e acabei estourando o tempo. Tenta de novo, ou quebra em partes menores."
        : "⚠️ Tive um problema ao processar isso. Tenta de novo daqui a pouco.";

    try {
      await uazTools.sendText({ text: msg, to: replyTo, replyId: lastMessageId });
    } catch {
      /* ignore */
    }
  } finally {
    clearTimeout(thinkingTimer);
    feedback.endJob(contactKey);
  }
}

gate.registerDebouncer(debouncer);

/**
 * Processa um webhook completo: valida, filtra, normaliza mídia, enfileira no
 * debounce. A resposta é enviada quando o lote é "flushado".
 * Retorna um objeto de status (não lança em fluxos esperados).
 */
export async function handleWebhook(rawBody, logger = console) {
  const parsed = parseWebhook(rawBody);

  // 1. Validação opcional do token do webhook
  if (
    config.security.uazapiWebhookToken &&
    parsed.token !== config.security.uazapiWebhookToken
  ) {
    return { status: "rejected", reason: "invalid_webhook_token" };
  }

  // 2. Só nos interessa o evento de mensagens
  if (parsed.eventType && parsed.eventType !== "messages") {
    return { status: "ignored", reason: `event_${parsed.eventType}` };
  }

  // 3. Ignorar mensagens próprias e grupos
  if (parsed.fromMe) return { status: "ignored", reason: "from_me" };
  if (parsed.isGroup) return { status: "ignored", reason: "group" };

  // 4. AUTH: só o dono pode acionar o Apollo
  if (!isAllowedSender(parsed)) {
    logger.warn?.(
      `[webhook] sender não autorizado: ${parsed.sender} / ${parsed.senderPn}`,
    );
    return { status: "rejected", reason: "sender_not_allowed" };
  }

  const contactKey = parsed.senderPn || parsed.sender || parsed.chatId;
  const replyTo = parsed.chatId || parsed.senderPn || parsed.sender;

  // 5. Marca como lida cedo (feedback)
  try {
    if (config.behavior.markRead && parsed.messageId) {
      await uazTools.markRead({ messageIds: [parsed.messageId] });
    }
  } catch (e) {
    logger.warn?.(`[webhook] markRead falhou: ${e.message}`);
  }

  // 6. Clique em botão/lista INTERNO do Apollo (troca de modelo/sessão)
  const internalSel = commands.getInternalSelectionId(parsed);
  if (internalSel) {
    try {
      const handled = await commands.handleSelection(internalSel, replyTo, contactKey, parsed.messageId);
      return { status: "ok", reason: "selection", selectionId: internalSel, handled };
    } catch (e) {
      logger.error?.(`[webhook] erro na seleção: ${e.message}`);
      return { status: "error", error: e.message };
    }
  }

  // 7. Comando de texto (/model, /session, /help...) — não vai para o Apollo
  if (commands.isCommand(parsed.text)) {
    try {
      await commands.handleCommand(parsed.text, replyTo, contactKey, { messageId: parsed.messageId });
      return { status: "ok", reason: "command", command: parsed.text.trim() };
    } catch (e) {
      logger.error?.(`[webhook] erro no comando: ${e.message}`);
      return { status: "error", error: e.message };
    }
  }

  // 8. Voto de enquete já consumida → ignora
  if (classify(parsed) === "poll" && parsed.pollKey && consumedPolls.has(parsed.pollKey)) {
    return { status: "ignored", reason: "poll_already_consumed" };
  }

  // 9. Clique em botão/lista de um menu criado pelo PRÓPRIO agente:
  //    repassa a opção escolhida como texto para o Apollo.
  const externalSel = commands.extractSelectionId(parsed);
  if (externalSel && !parsed.text) {
    const display = commands.selectionDisplayText(parsed) || externalSel;
    const item = {
      kind: "selection",
      text: withMessageId(`(selecionei: ${display})`, parsed.messageId),
      messageId: parsed.messageId,
      _meta: { replyTo, contactKey },
    };
    debouncer.push(contactKey, item);
    return { status: "queued", kind: "selection", contactKey };
  }

  // 10. Normaliza (transcreve áudio / baixa imagem / voto de enquete)
  const item = await normalizeMessage(parsed, logger);
  if (!item) return { status: "ignored", reason: "empty_or_unsupported" };

  // 11. Anexa metadados e enfileira no debounce
  item._meta = { replyTo, contactKey };
  debouncer.push(contactKey, item);

  return { status: "queued", kind: item.kind, contactKey };
}

export default { handleWebhook, parseWebhook, isAllowedSender, classify };
