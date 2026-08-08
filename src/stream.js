import config from "./config.js";
import { longFetch } from "./long-fetch.js";

/**
 * Cliente SSE do OpenCode + parser incremental de marcadores <notify_user>.
 *
 * O agente narra o que está fazendo em tempo real escrevendo blocos:
 *   <notify_user>Estou analisando os resultados da pesquisa...</notify_user>
 *
 * A Bridge escuta o stream `GET /event` do OpenCode, detecta cada bloco
 * <notify_user> COMPLETO conforme o texto é gerado e o envia imediatamente
 * como um balão no WhatsApp — sem custo de tool-call e sem esperar a resposta
 * final. O texto restante (fora das tags) é a resposta final, tratada
 * normalmente pelo fluxo de balões (reply.js) ao fim do POST.
 *
 * Detalhes da API (OpenCode 1.16.2):
 *  - `message.part.updated` traz `properties.part` com o texto ACUMULADO
 *    (não delta) de cada parte, identificada por `part.id`.
 *  - `message.updated` traz `properties.info` com `role` (user|assistant).
 *    Usamos isso para ignorar a parte que é o eco da mensagem do usuário.
 *  - Partes do tipo `reasoning` são o "pensamento" interno: NÃO contêm
 *    marcadores destinados ao usuário, então as ignoramos.
 */

const NOTIFY_OPEN = "<notify_user>";
const NOTIFY_CLOSE = "</notify_user>";

function authHeader() {
  if (!config.opencode.password) return {};
  const token = Buffer.from(
    `${config.opencode.username}:${config.opencode.password}`,
  ).toString("base64");
  return { Authorization: `Basic ${token}` };
}

/**
 * Remove blocos de raciocínio interno que vazam para a parte `text`.
 * Alguns modelos (ex.: DeepSeek via OpenRouter) colocam chain-of-thought
 * em tags como <think> ou deixam só o fechamento visível.
 */
export function stripInternalThinking(text) {
  let t = String(text ?? "");
  const tag = "(?:redacted_thinking|redacted_reasoning|think(?:ing)?|reasoning)";

  // Blocos completos <...>...</...>
  t = t.replace(new RegExp(`<${tag}>[\\s\\S]*?<\\/${tag}>`, "gi"), "");

  // Fechamento órfão + todo o monólogo antes dele (caso mais comum de leak)
  t = t.replace(new RegExp(`^[\\s\\S]*?<\\/${tag}>\\s*`, "i"), "");

  // Abertura órfã até o fim
  t = t.replace(new RegExp(`<${tag}>[\\s\\S]*$`, "i"), "");

  t = t.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
  return t.trim();
}

/**
 * Texto final/narração visível ao usuário — remove notify e thinking interno.
 */
export function sanitizeAssistantText(text) {
  return stripInternalThinking(stripNotifyTags(text));
}

/**
 * Remove os blocos <notify_user>...</notify_user> de um texto (eles já foram
 * enviados ao usuário em tempo real, então não devem aparecer na resposta final).
 * Também remove uma tag de abertura/fechamento órfã que tenha sobrado.
 * @param {string} text
 * @returns {string}
 */
export function stripNotifyTags(text) {
  let t = String(text ?? "");
  // Blocos completos.
  t = t.replace(/<notify_user>[\s\S]*?<\/notify_user>/gi, "");
  // Tags soltas (caso o modelo tenha esquecido de fechar/abrir).
  t = t.replace(/<\/?notify_user>/gi, "");
  // Compacta excesso de espaços/linhas que sobraram entre os blocos.
  t = t.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
  return t.trim();
}

/**
 * Parser incremental por parte. Recebe o texto ACUMULADO de uma parte e
 * retorna os blocos <notify_user> que ficaram COMPLETOS desde a última
 * chamada para a mesma parte.
 */
class NotifyParser {
  constructor() {
    // part.id -> índice (em chars) já consumido do texto acumulado.
    this.consumed = new Map();
  }

  /**
   * @param {string} partId
   * @param {string} fullText texto acumulado da parte
   * @returns {string[]} blocos novos e completos (conteúdo interno, sem as tags)
   */
  feed(partId, fullText) {
    const text = String(fullText ?? "");
    let from = this.consumed.get(partId) || 0;
    const out = [];

    // Procura por blocos completos a partir de `from`.
    while (true) {
      const open = text.indexOf(NOTIFY_OPEN, from);
      if (open === -1) break;
      const close = text.indexOf(NOTIFY_CLOSE, open + NOTIFY_OPEN.length);
      if (close === -1) break; // bloco ainda não fechou — espera próximo update
      const inner = text.slice(open + NOTIFY_OPEN.length, close).trim();
      if (inner) out.push(inner);
      from = close + NOTIFY_CLOSE.length;
    }

    this.consumed.set(partId, from);
    return out;
  }
}

/**
 * Abre o stream SSE do OpenCode e dispara `onNotify(text)` para cada bloco
 * <notify_user> completo da sessão indicada.
 *
 * @param {object} opts
 * @param {string} opts.sessionID  sessão a observar
 * @param {(text:string)=>(void|Promise<void>)} opts.onNotify  callback por bloco
 * @param {Console} [opts.logger]
 * @returns {{ stop: () => void }}
 */
export function startNotifyStream({ sessionID, onNotify, logger = console }) {
  if (!config.stream?.enabled) {
    return { stop() {} };
  }

  const parser = new NotifyParser();
  // messageIDs que sabemos serem do assistente (para ignorar o eco do usuário).
  const assistantMsgs = new Set();
  const userMsgs = new Set();

  const controller = new AbortController();
  let active = true;
  const url = `${config.opencode.baseUrl}/event`;

  const handleEvent = async (evt) => {
    if (!active || !evt || typeof evt !== "object") return;
    const type = evt.type;
    const props = evt.properties || {};

    if (type === "message.updated") {
      const info = props.info || {};
      if (info.sessionID && info.sessionID !== sessionID) return;
      if (info.id && info.role === "assistant") assistantMsgs.add(info.id);
      if (info.id && info.role === "user") userMsgs.add(info.id);
      return;
    }

    if (type !== "message.part.updated") return;
    const part = props.part || {};
    if (props.sessionID && props.sessionID !== sessionID) return;
    if (part.sessionID && part.sessionID !== sessionID) return;

    // Só partes de texto do assistente. Ignora reasoning/step/file e o eco
    // da mensagem do usuário.
    if (part.type !== "text") return;
    if (part.messageID && userMsgs.has(part.messageID)) return;
    // Se já sabemos que a msg é do usuário, ignora; se ainda não sabemos o
    // papel, processar mesmo assim é seguro porque o eco do usuário não tem
    // <notify_user> (a menos que o usuário escreva, o que é aceitável).

    const blocks = parser.feed(part.id || part.messageID || "_", part.text || "");
    for (const block of blocks) {
      const clean = sanitizeAssistantText(block);
      if (!clean) continue;
      try {
        await onNotify(clean);
      } catch (e) {
        logger.warn?.(`[stream] onNotify falhou: ${e.message}`);
      }
    }
  };

  (async () => {
    try {
      const res = await longFetch(url, {
        method: "GET",
        headers: { ...authHeader(), Accept: "text/event-stream" },
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        logger.warn?.(`[stream] SSE indisponível (HTTP ${res.status}) — narração desativada nesta sessão`);
        return;
      }

      const decoder = new TextDecoder();
      let buffer = "";

      for await (const chunk of res.body) {
        if (!active) break;
        buffer += decoder.decode(chunk, { stream: true });

        // Eventos SSE são separados por linha em branco. Cada evento tem
        // uma ou mais linhas "data: ...".
        let sepIdx;
        while ((sepIdx = buffer.indexOf("\n\n")) !== -1) {
          const rawEvent = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          const dataLines = rawEvent
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trim());
          if (dataLines.length === 0) continue;
          const payload = dataLines.join("\n");
          if (!payload) continue;
          try {
            await handleEvent(JSON.parse(payload));
          } catch {
            /* linha não-JSON (ex.: comentário/heartbeat) — ignora */
          }
        }
      }
    } catch (e) {
      if (active && e.name !== "AbortError") {
        logger.warn?.(`[stream] SSE encerrado: ${e.message}`);
      }
    }
  })();

  return {
    stop() {
      active = false;
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    },
  };
}

export default { startNotifyStream, stripNotifyTags, stripInternalThinking, sanitizeAssistantText };
