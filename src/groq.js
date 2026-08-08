import config from "./config.js";

/**
 * Cliente Groq para completions de chat (títulos, classificação, etc.).
 * Separado de media.js (Whisper) para reuso.
 */

export async function chatCompletion({
  messages,
  model,
  maxTokens = 80,
  temperature = 0.3,
} = {}) {
  if (!config.groq.apiKey) {
    throw new Error("GROQ_API_KEY não configurado.");
  }

  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.groq.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: model || config.groq.titleModel,
      messages,
      max_tokens: maxTokens,
      temperature,
    }),
  });

  const raw = await res.text();
  let data;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    data = null;
  }

  if (!res.ok) {
    const msg = data?.error?.message || raw || `HTTP ${res.status}`;
    throw new Error(`Groq chat -> ${res.status}: ${msg}`);
  }

  const text = data?.choices?.[0]?.message?.content?.trim() || "";
  if (!text) throw new Error("Groq retornou resposta vazia.");
  return text;
}

export default { chatCompletion };
