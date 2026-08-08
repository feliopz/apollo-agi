import * as groq from "./groq.js";

const DEFAULT_TITLE = "Nova conversa";
export { DEFAULT_TITLE };
function cleanTitle(raw) {
  let t = String(raw || "")
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/^\*+|\*+$/g, "")
    .replace(/^Apollo\s*[·\-:]\s*/i, "")
    .replace(/^título:\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();

  if (t.length > 60) t = t.slice(0, 57) + "...";
  return t || DEFAULT_TITLE;
}

/** Fallback local quando Groq não está disponível. */
function fallbackTitle(userText) {
  const t = String(userText || "")
    .replace(/\[id:[^\]]+\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return DEFAULT_TITLE;
  return t.length > 50 ? t.slice(0, 47) + "..." : t;
}

/**
 * Gera um título curto para a sessão com base na primeira troca de mensagens.
 */
export async function generateSessionTitle({ userText, assistantText } = {}) {
  const user = String(userText || "").slice(0, 400);
  const assistant = String(assistantText || "").slice(0, 400);

  try {
    const raw = await groq.chatCompletion({
      messages: [
        {
          role: "system",
          content:
            "Você nomeia conversas de WhatsApp. Responda APENAS com um título curto em português (máx 50 caracteres). Sem aspas, sem markdown, sem explicação. Foque no assunto principal.",
        },
        {
          role: "user",
          content: `Usuário: ${user}\n\nAssistente: ${assistant}`,
        },
      ],
      maxTokens: 40,
      temperature: 0.2,
    });
    return cleanTitle(raw);
  } catch {
    return fallbackTitle(userText);
  }
}

export default { generateSessionTitle, cleanTitle, DEFAULT_TITLE };
