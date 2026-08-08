import config from "./config.js";

/**
 * Cliente HTTP fino para a API Uazapi.
 * Toda chamada usa o header "token" (token da instância).
 */
async function uazapiRequest(method, path, body) {
  const url = `${config.uazapi.baseUrl}${path}`;
  const headers = { token: config.uazapi.token };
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
    const err = new Error(
      `Uazapi ${method} ${path} -> ${res.status}: ${typeof data === "string" ? data : JSON.stringify(data)}`,
    );
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/**
 * Só dígitos, para comparar números independente de formato/JID.
 */
function digits(s) {
  return String(s || "").replace(/[^\d]/g, "");
}

/**
 * Conjunto de destinos PERMITIDOS (apenas o dono).
 * Inclui OWNER_NUMBER e os JIDs da whitelist (ALLOWED_SENDERS).
 */
function allowedDestinationDigits() {
  const set = new Set();
  if (config.owner.number) set.add(digits(config.owner.number));
  for (const s of config.owner.allowedSenders || []) {
    const d = digits(s);
    if (d) set.add(d);
  }
  return set;
}

/**
 * Normaliza o destino para o formato que a Uazapi aceita.
 *
 * TRAVA DE SEGURANÇA: as tools só podem enviar mensagem para o DONO.
 * Qualquer destino que não bata com OWNER_NUMBER / ALLOWED_SENDERS é
 * recusado — impossível, via código, mandar mensagem para terceiros.
 *
 * Aceita "5531...", "+55 31 ...", "...@s.whatsapp.net" ou "...@lid".
 * Default (sem 'number'): OWNER_NUMBER.
 */
export function resolveNumber(number) {
  const n = number || config.owner.number;
  if (!n) throw new Error("Nenhum 'number' informado e OWNER_NUMBER não configurado.");

  const allowed = allowedDestinationDigits();
  const target = digits(n);

  // O número do dono pode ter o JID @lid (id interno) que não bate por dígitos
  // com o telefone. Por isso aceitamos: (a) bate com algum permitido, ou
  // (b) é exatamente o OWNER_NUMBER, ou (c) é um JID @lid presente na whitelist.
  const isAllowed =
    allowed.has(target) ||
    (config.owner.allowedSenders || []).some(
      (s) => digits(s) === target || s === n,
    );

  if (!isAllowed) {
    throw new Error(
      `Destination not allowed. Bridge tools can only send messages to the owner. Rejected: ${n}`,
    );
  }

  if (String(n).includes("@")) return n; // já é um JID válido do dono
  return target;
}

// ---------------------------------------------------------------------------
// API "crua" (espelha a Uazapi). Use quando precisar de todos os parâmetros.
// ---------------------------------------------------------------------------
export const raw = {
  sendText: (payload) => uazapiRequest("POST", "/send/text", payload),
  sendMedia: (payload) => uazapiRequest("POST", "/send/media", payload),
  sendContact: (payload) => uazapiRequest("POST", "/send/contact", payload),
  sendLocation: (payload) => uazapiRequest("POST", "/send/location", payload),
  sendMenu: (payload) => uazapiRequest("POST", "/send/menu", payload),
  presence: (payload) => uazapiRequest("POST", "/message/presence", payload),
  markRead: (payload) => uazapiRequest("POST", "/message/markread", payload),
  react: (payload) => uazapiRequest("POST", "/message/react", payload),
  download: (payload) => uazapiRequest("POST", "/message/download", payload),
  findMessages: (payload) => uazapiRequest("POST", "/message/find", payload),
  findChats: (payload) => uazapiRequest("POST", "/chat/find", payload),
  chatDetails: (payload) => uazapiRequest("POST", "/chat/details", payload),
  checkNumbers: (payload) => uazapiRequest("POST", "/chat/check", payload),
  contacts: () => uazapiRequest("GET", "/contacts"),
  instanceStatus: () => uazapiRequest("GET", "/instance/status"),
};

// ---------------------------------------------------------------------------
// Camada SIMPLIFICADA — é isto que vira "tool" para o agente Apollo.
// Cada função recebe um objeto pequeno e cuida dos defaults/normalizações.
// ---------------------------------------------------------------------------
export const tools = {
  /**
   * Envia mensagem de texto. Default: para o próprio dono.
   * @param {{text:string, to?:string, replyId?:string, delay?:number, linkPreview?:boolean}} a
   */
  async sendText({ text, to, replyId, delay, linkPreview } = {}) {
    if (!text) throw new Error("sendText: 'text' é obrigatório.");
    return raw.sendText({
      number: resolveNumber(to),
      text,
      ...(replyId ? { replyid: replyId } : {}),
      ...(delay ? { delay } : {}),
      ...(linkPreview !== undefined ? { linkPreview } : {}),
    });
  },

  /**
   * Envia imagem (URL ou base64).
   * @param {{file:string, caption?:string, to?:string, replyId?:string}} a
   */
  async sendImage({ file, caption, to, replyId } = {}) {
    if (!file) throw new Error("sendImage: 'file' é obrigatório (URL ou base64).");
    return raw.sendMedia({
      number: resolveNumber(to),
      type: "image",
      file,
      ...(caption ? { text: caption } : {}),
      ...(replyId ? { replyid: replyId } : {}),
    });
  },

  /**
   * Envia documento/arquivo.
   * @param {{file:string, fileName?:string, caption?:string, mimetype?:string, to?:string}} a
   */
  async sendDocument({ file, fileName, caption, mimetype, to } = {}) {
    if (!file) throw new Error("sendDocument: 'file' é obrigatório (URL ou base64).");
    return raw.sendMedia({
      number: resolveNumber(to),
      type: "document",
      file,
      ...(fileName ? { docName: fileName } : {}),
      ...(caption ? { text: caption } : {}),
      ...(mimetype ? { mimetype } : {}),
    });
  },

  /**
   * Envia áudio (tratado como voz/ptt pela Uazapi quando type=audio).
   * @param {{file:string, to?:string}} a
   */
  async sendAudio({ file, to } = {}) {
    if (!file) throw new Error("sendAudio: 'file' é obrigatório.");
    return raw.sendMedia({ number: resolveNumber(to), type: "audio", file });
  },

  /**
   * Envia vídeo.
   * @param {{file:string, caption?:string, to?:string}} a
   */
  async sendVideo({ file, caption, to } = {}) {
    if (!file) throw new Error("sendVideo: 'file' é obrigatório.");
    return raw.sendMedia({
      number: resolveNumber(to),
      type: "video",
      file,
      ...(caption ? { text: caption } : {}),
    });
  },

  /**
   * Envia localização.
   * @param {{latitude:number, longitude:number, name?:string, address?:string, to?:string}} a
   */
  async sendLocation({ latitude, longitude, name, address, to } = {}) {
    if (latitude === undefined || longitude === undefined)
      throw new Error("sendLocation: 'latitude' e 'longitude' são obrigatórios.");
    return raw.sendLocation({
      number: resolveNumber(to),
      latitude,
      longitude,
      ...(name ? { name } : {}),
      ...(address ? { address } : {}),
    });
  },

  /**
   * Envia cartão de contato (vCard).
   * @param {{fullName:string, phone:string, organization?:string, email?:string, to?:string}} a
   */
  async sendContact({ fullName, phone, organization, email, to } = {}) {
    if (!fullName || !phone)
      throw new Error("sendContact: 'fullName' e 'phone' são obrigatórios.");
    return raw.sendContact({
      number: resolveNumber(to),
      fullName,
      phoneNumber: phone,
      ...(organization ? { organization } : {}),
      ...(email ? { email } : {}),
    });
  },

  /**
   * Envia menu (botões/lista/enquete).
   * @param {{text:string, type?:string, choices:string[], footer?:string, listButton?:string, to?:string}} a
   */
  async sendMenu({ text, type = "button", choices, footer, listButton, to } = {}) {
    if (!text || !Array.isArray(choices))
      throw new Error("sendMenu: 'text' e 'choices' (array) são obrigatórios.");
    return raw.sendMenu({
      number: resolveNumber(to),
      type,
      text,
      choices,
      ...(footer ? { footerText: footer } : {}),
      ...(listButton ? { listButton } : {}),
    });
  },

  /**
   * Envia uma enquete (poll).
   * @param {{question:string, options:string[], multi?:boolean, maxSelections?:number, to?:string}} a
   */
  async sendPoll({ question, options, multi = false, maxSelections, to } = {}) {
    if (!question || !Array.isArray(options) || options.length < 2)
      throw new Error("sendPoll: 'question' e 'options' (2+) são obrigatórios.");
    const selectableCount = multi ? maxSelections || options.length : 1;
    return raw.sendMenu({
      number: resolveNumber(to),
      type: "poll",
      text: question,
      choices: options,
      selectableCount,
    });
  },

  /**
   * Reage a uma mensagem com um emoji.
   * @param {{messageId:string, emoji:string, to?:string}} a
   */
  async react({ messageId, emoji, to } = {}) {
    if (!messageId || !emoji)
      throw new Error("react: 'messageId' e 'emoji' são obrigatórios.");
    return raw.react({ number: resolveNumber(to), id: messageId, text: emoji });
  },

  /**
   * Mostra/oculta status "digitando" ou "gravando".
   * @param {{state?:"composing"|"recording"|"paused", to?:string, durationMs?:number}} a
   */
  async presence({ state = "composing", to, durationMs = 3000 } = {}) {
    return raw.presence({
      number: resolveNumber(to),
      presence: state,
      delay: durationMs,
    });
  },

  /**
   * Marca mensagens como lidas.
   * @param {{messageIds:string[]}} a
   */
  async markRead({ messageIds } = {}) {
    const ids = Array.isArray(messageIds) ? messageIds : [messageIds].filter(Boolean);
    if (ids.length === 0) throw new Error("markRead: 'messageIds' é obrigatório.");
    return raw.markRead({ id: ids });
  },

  /**
   * Baixa a mídia de uma mensagem (opcionalmente transcreve áudio).
   * @param {{messageId:string, asBase64?:boolean, asLink?:boolean, transcribe?:boolean}} a
   */
  async downloadMedia({ messageId, asBase64 = false, asLink = true, transcribe = false } = {}) {
    if (!messageId) throw new Error("downloadMedia: 'messageId' é obrigatório.");
    return raw.download({
      id: messageId,
      return_base64: asBase64,
      return_link: asLink,
      transcribe,
      generate_mp3: transcribe,
    });
  },

  /**
   * Lê as últimas mensagens de um chat.
   * @param {{chatId?:string, limit?:number}} a
   */
  async readChat({ chatId, limit = 20 } = {}) {
    const number = chatId || resolveNumber();
    return raw.findMessages({ chatid: number, limit });
  },

  /**
   * Status da instância (conectada?).
   */
  async status() {
    return raw.instanceStatus();
  },
};

/**
 * Catálogo das tools (para descoberta pelo agente via GET /tools).
 */
export const toolCatalog = [
  { name: "sendText", method: "POST", path: "/tools/send-text", params: { text: "string (obrigatório)", to: "string (opcional, default=dono)", replyId: "string?", delay: "number?", linkPreview: "boolean?" } },
  { name: "sendImage", method: "POST", path: "/tools/send-image", params: { file: "URL ou base64 (obrigatório)", caption: "string?", to: "string?", replyId: "string?" } },
  { name: "sendDocument", method: "POST", path: "/tools/send-document", params: { file: "URL ou base64 (obrigatório)", fileName: "string?", caption: "string?", mimetype: "string?", to: "string?" } },
  { name: "sendAudio", method: "POST", path: "/tools/send-audio", params: { file: "URL ou base64 (obrigatório)", to: "string?" } },
  { name: "sendVideo", method: "POST", path: "/tools/send-video", params: { file: "URL ou base64 (obrigatório)", caption: "string?", to: "string?" } },
  { name: "sendLocation", method: "POST", path: "/tools/send-location", params: { latitude: "number (obrigatório)", longitude: "number (obrigatório)", name: "string?", address: "string?", to: "string?" } },
  { name: "sendContact", method: "POST", path: "/tools/send-contact", params: { fullName: "string (obrigatório)", phone: "string (obrigatório)", organization: "string?", email: "string?", to: "string?" } },
  { name: "sendMenu", method: "POST", path: "/tools/send-menu", params: { text: "string (obrigatório)", type: "button|list|poll", choices: "string[] (obrigatório)", footer: "string?", listButton: "string?", to: "string?" } },
  { name: "sendPoll", method: "POST", path: "/tools/send-poll", params: { question: "string (obrigatório)", options: "string[] (2+, obrigatório)", multi: "boolean? (permite múltiplas respostas)", maxSelections: "number? (limite quando multi)", to: "string?" } },
  { name: "react", method: "POST", path: "/tools/react", params: { messageId: "string (obrigatório)", emoji: "string (obrigatório)", to: "string?" } },
  { name: "presence", method: "POST", path: "/tools/presence", params: { state: "composing|recording|paused", to: "string?", durationMs: "number?" } },
  { name: "markRead", method: "POST", path: "/tools/mark-read", params: { messageIds: "string[] (obrigatório)" } },
  { name: "downloadMedia", method: "POST", path: "/tools/download-media", params: { messageId: "string (obrigatório)", asBase64: "boolean?", asLink: "boolean?", transcribe: "boolean?" } },
  { name: "transcribe", method: "POST", path: "/tools/transcribe", params: { messageId: "string (obrigatório) — transcreve áudio via Groq Whisper" } },
  { name: "readChat", method: "POST", path: "/tools/read-chat", params: { chatId: "string? (default=dono)", limit: "number?" } },
  { name: "status", method: "GET", path: "/tools/status", params: {} },
];

export default { raw, tools, toolCatalog, resolveNumber };
