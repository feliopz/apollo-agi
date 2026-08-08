/**
 * Envia uma mensagem de teste pelo Uazapi para o dono (OWNER_NUMBER).
 *
 * Uso:
 *   node scripts/send-test.js "Olá, sou o Apollo 👋"
 */
import { tools } from "../src/uazapi.js";

const text = process.argv[2] || "Teste do Apollo Bridge ✅";

try {
  const result = await tools.sendText({ text });
  console.log("✅ Enviado:", JSON.stringify(result, null, 2));
} catch (e) {
  console.error("❌ Falhou:", e.message);
  process.exit(1);
}
