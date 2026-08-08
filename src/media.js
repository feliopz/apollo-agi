import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import config from "./config.js";
import { raw as uazapi } from "./uazapi.js";

const execFileAsync = promisify(execFile);
const MAX_DOC_CHARS = 80_000;

/**
 * Baixa a mídia de uma mensagem usando o endpoint /message/download da Uazapi.
 * Retorna { link, base64, mimetype, transcription? }.
 *
 * @param {string} messageId  message.id (ex.: "553195663704:AC30...")
 * @param {object} opts
 * @param {boolean} opts.base64   pedir o conteúdo em base64
 * @param {boolean} opts.link     pedir um link temporário
 * @param {boolean} opts.transcribe usar a transcrição embutida da Uazapi (precisa openai key na instância)
 */
export async function downloadMedia(messageId, opts = {}) {
  const { base64 = false, link = true, transcribe = false } = opts;
  const res = await uazapi.download({
    id: messageId,
    return_base64: base64,
    return_link: link,
    transcribe,
    generate_mp3: transcribe,
  });
  // A Uazapi retorna campos variando entre fileURL / link / base64 / data.
  return {
    link: res?.fileURL || res?.link || res?.url || null,
    base64: res?.base64 || res?.data || null,
    mimetype: res?.mimetype || res?.mimeType || null,
    transcription: res?.transcription || res?.text || null,
    raw: res,
  };
}

/**
 * Transcreve um áudio via Groq Whisper.
 * Aceita uma URL pública (preferido) OU bytes base64.
 *
 * @param {{url?:string, base64?:string, mimetype?:string}} input
 * @returns {Promise<string>} texto transcrito
 */
export async function transcribeAudio({ url, base64, mimetype } = {}) {
  if (!config.groq.apiKey) {
    throw new Error("GROQ_API_KEY não configurado — não é possível transcrever áudio.");
  }

  const form = new FormData();
  form.append("model", config.groq.transcribeModel);
  form.append("response_format", "text");

  if (url) {
    // Groq aceita o campo "url" para baixar o áudio diretamente.
    form.append("url", url);
  } else if (base64) {
    const clean = base64.includes(",") ? base64.split(",")[1] : base64;
    const bytes = Buffer.from(clean, "base64");
    const blob = new Blob([bytes], { type: mimetype || "audio/ogg" });
    form.append("file", blob, "audio.ogg");
  } else {
    throw new Error("transcribeAudio: forneça 'url' ou 'base64'.");
  }

  const res = await fetch("https://api.groq.com/openai/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${config.groq.apiKey}` },
    body: form,
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Groq transcribe -> ${res.status}: ${text}`);
  }
  // response_format=text retorna texto puro; mas pode vir JSON {text:...}
  try {
    const j = JSON.parse(text);
    return (j.text || text).trim();
  } catch {
    return text.trim();
  }
}

/**
 * Fluxo completo para ÁUDIO: baixa link e transcreve via Groq.
 * @returns {Promise<string>} transcrição
 */
export async function audioToText(messageId) {
  const media = await downloadMedia(messageId, { link: true, base64: false });
  if (!media.link && !media.base64) {
    throw new Error("Não foi possível obter o áudio para transcrição.");
  }
  return transcribeAudio({
    url: media.link || undefined,
    base64: media.link ? undefined : media.base64,
    mimetype: media.mimetype,
  });
}

/**
 * Fluxo completo para IMAGEM: baixa em base64 e monta um data URL
 * pronto para virar um file part no OpenCode.
 * @returns {Promise<{dataUrl:string, mimetype:string, filename:string}>}
 */
export async function imageToDataUrl(messageId, fallbackMimetype = "image/jpeg") {
  // Pede base64 E link na mesma chamada (a Uazapi varia o que devolve).
  const media = await downloadMedia(messageId, { base64: true, link: true });

  let mimetype = media.mimetype || fallbackMimetype;
  let clean = null;

  if (media.base64) {
    clean = media.base64.includes(",") ? media.base64.split(",")[1] : media.base64;
  } else if (media.link) {
    // Fallback: baixa os bytes do link e converte para base64 nós mesmos.
    const res = await fetch(media.link);
    if (!res.ok) {
      throw new Error(`Falha ao baixar imagem do link (${res.status}).`);
    }
    const ct = res.headers.get("content-type");
    if (ct && ct.startsWith("image/")) mimetype = ct;
    const buf = Buffer.from(await res.arrayBuffer());
    clean = buf.toString("base64");
  }

  if (!clean) {
    throw new Error("Não foi possível obter a imagem (sem base64 nem link).");
  }

  const ext = (mimetype.split("/")[1] || "jpg").split(";")[0];
  return {
    dataUrl: `data:${mimetype};base64,${clean}`,
    mimetype,
    filename: `imagem.${ext}`,
  };
}

/**
 * Baixa bytes brutos de uma mensagem de mídia (documento, imagem, etc.).
 * @returns {Promise<{buffer:Buffer, mimetype:string, filename:string}>}
 */
export async function downloadBytes(messageId, { mimetype: fallbackMime, filename: fallbackName } = {}) {
  const media = await downloadMedia(messageId, { base64: true, link: true });

  let mimetype = media.mimetype || fallbackMime || "application/octet-stream";
  let buffer = null;

  if (media.base64) {
    const clean = media.base64.includes(",") ? media.base64.split(",")[1] : media.base64;
    buffer = Buffer.from(clean, "base64");
  } else if (media.link) {
    const res = await fetch(media.link);
    if (!res.ok) throw new Error(`Falha ao baixar mídia do link (${res.status}).`);
    const ct = res.headers.get("content-type");
    if (ct) mimetype = ct.split(";")[0].trim();
    buffer = Buffer.from(await res.arrayBuffer());
  }

  if (!buffer?.length) {
    throw new Error("Não foi possível obter o arquivo (sem base64 nem link).");
  }

  const rawName =
    media.raw?.fileName ||
    media.raw?.filename ||
    media.raw?.docName ||
    fallbackName ||
    "";
  const filename = String(rawName || guessFilename(mimetype)).trim();

  return { buffer, mimetype, filename };
}

function guessFilename(mimetype) {
  const mt = (mimetype || "").toLowerCase();
  if (mt.includes("pdf")) return "documento.pdf";
  if (mt.includes("word") || mt.includes("docx")) return "documento.docx";
  if (mt.includes("sheet") || mt.includes("excel")) return "planilha.xlsx";
  return "documento";
}

function isPdf(mimetype, filename) {
  const mt = (mimetype || "").toLowerCase();
  const fn = (filename || "").toLowerCase();
  return mt.includes("pdf") || fn.endsWith(".pdf");
}

/**
 * Extrai texto de um buffer PDF via pdftotext (poppler).
 */
export async function extractPdfText(buffer) {
  const tmp = join(tmpdir(), `apollo-pdf-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`);
  try {
    await writeFile(tmp, buffer);
    const { stdout } = await execFileAsync("pdftotext", ["-layout", tmp, "-"], {
      maxBuffer: 12 * 1024 * 1024,
    });
    return String(stdout || "").trim();
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

function truncateText(text, max = MAX_DOC_CHARS) {
  const t = String(text || "").trim();
  if (t.length <= max) return { text: t, truncated: false, totalChars: t.length };
  return {
    text: t.slice(0, max) + "\n\n[... texto truncado ...]",
    truncated: true,
    totalChars: t.length,
  };
}

/**
 * Fluxo completo para DOCUMENTO (PDF): baixa e extrai texto.
 * @returns {Promise<{filename:string, mimetype:string, pages?:number, text:string, truncated:boolean, totalChars:number}>}
 */
export async function documentToText(messageId, { mimetype, filename } = {}) {
  const { buffer, mimetype: mt, filename: fn } = await downloadBytes(messageId, {
    mimetype,
    filename,
  });

  if (!isPdf(mt, fn)) {
    throw new Error(`Formato não suportado para leitura automática: ${fn || mt}. Envie em PDF.`);
  }

  const rawText = await extractPdfText(buffer);
  if (!rawText) {
    throw new Error(
      "PDF sem texto extraível (pode ser scan/imagem). Tente enviar um PDF com texto selecionável.",
    );
  }

  const { text, truncated, totalChars } = truncateText(rawText);
  const pages = (rawText.match(/\f/g) || []).length + 1;

  return { filename: fn, mimetype: mt, pages, text, truncated, totalChars };
}

/**
 * Extrai texto de um PDF a partir de buffer, caminho local ou URL.
 */
export async function pdfFromSource(source) {
  let buffer;
  const v = String(source || "").trim();
  if (!v) throw new Error("fonte vazia");

  if (v.startsWith("data:")) {
    const b64 = v.includes(",") ? v.split(",")[1] : v;
    buffer = Buffer.from(b64, "base64");
  } else if (v.startsWith("http://") || v.startsWith("https://")) {
    const res = await fetch(v);
    if (!res.ok) throw new Error(`Falha ao baixar PDF (${res.status})`);
    buffer = Buffer.from(await res.arrayBuffer());
  } else if (v.startsWith("/")) {
    const { readFile } = await import("node:fs/promises");
    buffer = await readFile(v);
  } else {
    throw new Error("fonte deve ser URL, caminho absoluto ou data: URI");
  }

  const rawText = await extractPdfText(buffer);
  const { text, truncated, totalChars } = truncateText(rawText);
  return { text, truncated, totalChars, pages: (rawText.match(/\f/g) || []).length + 1 };
}

export default {
  downloadMedia,
  transcribeAudio,
  audioToText,
  imageToDataUrl,
  downloadBytes,
  extractPdfText,
  documentToText,
  pdfFromSource,
};
