/**
 * Formatação de estatísticas OpenCode para WhatsApp.
 * Dados vêm de GET /session e GET /session/{id}/message (sem endpoint /stats na API).
 */

export function fmtTokens(n = 0) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1000).toFixed(1)}K`;
  return n.toLocaleString("pt-BR");
}

export function fmtUsd(n = 0) {
  if (n >= 1) return `$${n.toFixed(2)}`;
  return `$${n.toFixed(4)}`;
}

function sumTokens(tokens = {}) {
  const cache = tokens.cache || {};
  return (
    (tokens.input || 0) +
    (tokens.output || 0) +
    (tokens.reasoning || 0) +
    (cache.read || 0) +
    (cache.write || 0)
  );
}

function tokenBlock(tokens = {}) {
  const cache = tokens.cache || {};
  const lines = [
    `• Input: ${fmtTokens(tokens.input)}`,
    `• Output: ${fmtTokens(tokens.output)}`,
  ];
  if (tokens.reasoning) lines.push(`• Reasoning: ${fmtTokens(tokens.reasoning)}`);
  if (cache.read) lines.push(`• Cache read: ${fmtTokens(cache.read)}`);
  if (cache.write) lines.push(`• Cache write: ${fmtTokens(cache.write)}`);
  lines.push(`• *Total:* ~${fmtTokens(sumTokens(tokens))}`);
  return lines.join("\n");
}

function fmtWhen(ts) {
  if (!ts) return "—";
  return new Date(ts).toLocaleString("pt-BR");
}

/**
 * Stats da sessão atual + resumo global compacto.
 */
export function formatSessionStats({ session, messages, global, bridgeModel }) {
  const model = session.model;
  const modelLabel = model
    ? `${model.providerID}/${model.id}`
    : bridgeModel?.id || "—";

  const title =
    session.title?.length > 50 ? `${session.title.slice(0, 47)}...` : session.title || "(sem título)";

  const lines = [
    "📊 *Stats da sessão*",
    "",
    `*Título:* ${title}`,
    `*Modelo (sessão):* ${modelLabel}`,
  ];

  if (bridgeModel && model && `${model.providerID}/${model.id}` !== bridgeModel.id) {
    lines.push(`*Modelo (próxima msg):* ${bridgeModel.name}`);
  }

  lines.push(
    `*Mensagens:* ${messages.total} (${messages.user} suas · ${messages.assistant} do Apollo)`,
    `*Custo:* ${fmtUsd(session.cost)}`,
    "",
    "*Tokens:*",
    tokenBlock(session.tokens),
    "",
    `*Criada:* ${fmtWhen(session.time?.created)}`,
    `*Atualizada:* ${fmtWhen(session.time?.updated)}`,
  );

  if (session.summary && (session.summary.files || session.summary.additions)) {
    const s = session.summary;
    lines.push(
      "",
      `*Arquivos tocados:* ${s.files || 0} (+${s.additions || 0} / -${s.deletions || 0} linhas)`,
    );
  }

  if (global) {
    lines.push(
      "",
      "—",
      `*Total geral (${global.sessions} sessões):* ${fmtUsd(global.cost)} · ~${fmtTokens(sumTokens(global.tokens))} tokens`,
    );
  }

  return lines.join("\n");
}

/**
 * Stats agregadas de todas as sessões (equivalente parcial ao `opencode stats`).
 */
export function formatGlobalStats(global) {
  const lines = [
    "📊 *Stats gerais (OpenCode)*",
    "",
    `*Sessões:* ${global.sessions}`,
    `*Mensagens:* ${global.messages}`,
    `*Custo total:* ${fmtUsd(global.cost)}`,
    "",
    "*Tokens (todas as sessões):*",
    tokenBlock(global.tokens),
  ];

  if (global.byModel?.length) {
    lines.push("", "*Por modelo:*");
    for (const m of global.byModel.slice(0, 6)) {
      lines.push(`• ${m.id}: ${fmtUsd(m.cost)} · ${fmtTokens(sumTokens(m.tokens))} tok`);
    }
  }

  lines.push("", "_Dados via API /session (não há endpoint /stats no serve)._");
  return lines.join("\n");
}

export default { fmtTokens, fmtUsd, formatSessionStats, formatGlobalStats };
