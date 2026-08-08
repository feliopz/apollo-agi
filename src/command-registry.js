/**
 * Registro canônico de comandos do Apollo + fuzzy match para typos.
 */

/** @type {Array<{ primary: string, aliases: string[], label: string, description?: string }>} */
export const COMMANDS = [
  { primary: "/an", aliases: ["/anonimo", "/anon", "/ephemeral"], label: "/an <pergunta>", description: "consulta anônima (sem histórico)" },
  { primary: "/help", aliases: ["/ajuda"], label: "/help", description: "lista de comandos" },
  { primary: "/wait", aliases: ["/aguardar", "/espera"], label: "/wait", description: "acumular mensagens" },
  { primary: "/go", aliases: ["/vai", "/processar"], label: "/go", description: "processar acumulado" },
  { primary: "/cancel", aliases: ["/cancelar"], label: "/cancel", description: "descartar acumulado" },
  { primary: "/stop", aliases: ["/parar", "/interromper"], label: "/stop", description: "interromper resposta" },
  { primary: "/reset", aliases: ["/resetar", "/emergencia"], label: "/reset", description: "emergência: reinicia Bridge" },
  { primary: "/reset-sessions", aliases: ["/reset-sessoes", "/resetar-sessoes"], label: "/reset-sessions", description: "apagar todas as sessões" },
  { primary: "/artefacts", aliases: ["/artefatos", "/artifacts", "/artefact", "/artefato", "/artifact"], label: "/artefacts", description: "artefatos do Lab" },
  { primary: "/lab", aliases: [], label: "/lab", description: "admin do Apollo Lab" },
  { primary: "/model", aliases: ["/modelo"], label: "/model", description: "trocar modelo de IA" },
  { primary: "/session", aliases: ["/sessao", "/sessão", "/sessions"], label: "/session", description: "gerenciar sessões" },
  { primary: "/stats", aliases: [], label: "/stats", description: "custo e tokens da sessão" },
  { primary: "/status", aliases: ["/estado"], label: "/status", description: "status atual (fila, sessão, lembretes)" },
  { primary: "/reminder", aliases: ["/lembrete", "/lembretes", "/alert", "/alerta"], label: "/reminder [list|cancel <id>]", description: "gerenciar lembretes e alertas" },
  { primary: "/clear", aliases: ["/limpar"], label: "/clear", description: "limpar sessão atual" },
];

/** Mapa alias (lowercase) → primary */
const ALIAS_MAP = new Map();
for (const c of COMMANDS) {
  ALIAS_MAP.set(c.primary.toLowerCase(), c.primary);
  for (const a of c.aliases) ALIAS_MAP.set(a.toLowerCase(), c.primary);
}

/** Todas as formas reconhecidas (para fuzzy). */
const ALL_FORMS = [];
for (const c of COMMANDS) {
  ALL_FORMS.push({ form: c.primary, primary: c.primary, label: c.label, description: c.description });
  for (const a of c.aliases) {
    ALL_FORMS.push({ form: a, primary: c.primary, label: c.label, description: c.description });
  }
}

/**
 * Resolve um comando digitado para o canônico, preservando argumentos.
 * @returns {{ canonical: string, args: string, primary: string } | null}
 */
export function resolveCommand(text) {
  const trimmed = String(text || "").trim();
  if (!trimmed.startsWith("/")) return null;

  const parts = trimmed.split(/\s+/);
  const cmd = parts[0].toLowerCase();
  const args = parts.slice(1).join(" ");

  const primary = ALIAS_MAP.get(cmd);
  if (!primary) return null;

  return {
    canonical: args ? `${primary} ${args}` : primary,
    args,
    primary,
  };
}

/** Distância de Levenshtein clássica. */
function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

/**
 * Sugere comandos parecidos quando o usuário errou o nome.
 * @returns {Array<{ primary: string, label: string, description?: string, distance: number }>}
 */
export function suggestCommands(cmdInput, { max = 2 } = {}) {
  const input = String(cmdInput || "").toLowerCase();
  if (!input.startsWith("/")) return [];

  const seen = new Set();
  const scored = [];

  for (const item of ALL_FORMS) {
    if (item.form === input) continue; // já seria match exato
    const dist = levenshtein(input, item.form.toLowerCase());
    const maxDist = Math.max(2, Math.floor(item.form.length / 3));
    if (dist > maxDist) continue;
    if (seen.has(item.primary)) continue;
    seen.add(item.primary);
    scored.push({
      primary: item.primary,
      label: item.label,
      description: item.description,
      distance: dist,
    });
  }

  scored.sort((a, b) => a.distance - b.distance || a.primary.localeCompare(b.primary));
  return scored.slice(0, max);
}

/** Lista primária para /help e documentação. */
export function listPrimaryCommands() {
  return COMMANDS.map((c) => c.primary);
}

export default { COMMANDS, resolveCommand, suggestCommands, listPrimaryCommands };
