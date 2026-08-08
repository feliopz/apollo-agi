import config from "./config.js";

/**
 * Registra (ou atualiza) o webhook da instância Uazapi para apontar à Bridge.
 * @param {string} publicUrl Full public URL, e.g.: https://bridge.yourdomain.com/webhook
 */
export async function registerUazapiWebhook(publicUrl) {
  if (!config.uazapi.baseUrl || !config.uazapi.token) {
    throw new Error("UAZAPI_BASE_URL e UAZAPI_TOKEN são obrigatórios.");
  }
  const url = publicUrl.replace(/\/+$/, "").endsWith("/webhook")
    ? publicUrl.replace(/\/+$/, "")
    : `${publicUrl.replace(/\/+$/, "")}/webhook`;

  const payload = {
    enabled: true,
    url,
    events: ["messages"],
    excludeMessages: ["wasSentByApi"],
    addUrlEvents: false,
    addUrlTypesMessages: false,
  };

  const res = await fetch(`${config.uazapi.baseUrl}/webhook`, {
    method: "POST",
    headers: { token: config.uazapi.token, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Uazapi webhook -> ${res.status}: ${text}`);
  }
  return { url, response: text };
}

/**
 * Na subida do container, registra o webhook se WEBHOOK_PUBLIC_URL estiver setado.
 * Falha de forma não-bloqueante (com retry).
 */
export async function ensureWebhookOnStartup(logger = console) {
  const publicUrl = config.webhook.publicUrl;
  if (!publicUrl) {
    logger.log?.("[webhook-setup] WEBHOOK_PUBLIC_URL não definido — pulando registro automático.");
    return;
  }
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const { url } = await registerUazapiWebhook(publicUrl);
      logger.log?.(`[webhook-setup] ✅ Webhook Uazapi registrado: ${url}`);
      return;
    } catch (e) {
      logger.warn?.(
        `[webhook-setup] tentativa ${attempt}/${maxAttempts} falhou: ${e.message}`,
      );
      if (attempt < maxAttempts) await new Promise((r) => setTimeout(r, 5000 * attempt));
    }
  }
  logger.error?.("[webhook-setup] ❌ Não foi possível registrar o webhook após várias tentativas.");
}

export default { registerUazapiWebhook, ensureWebhookOnStartup };
