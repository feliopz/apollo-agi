/**
 * Monitora subagents (sessões filhas) e envia heartbeat em jobs longos.
 */
import config from "./config.js";
import { tools as uazTools } from "./uazapi.js";
import * as feedback from "./feedback-tracker.js";
import { listAllSessionsRaw, getSession } from "./opencode.js";

function truncate50(text) {
  const s = String(text || "").trim();
  if (!s) return "…";
  return s.length > 50 ? `${s.slice(0, 47)}…` : s;
}

/** Coleta root + todos os descendentes via parentID. */
export function collectRelatedSessionIds(all, rootSessionID) {
  const ids = new Set([rootSessionID]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const s of all) {
      if (s.parentID && ids.has(s.parentID) && s.id && !ids.has(s.id)) {
        ids.add(s.id);
        changed = true;
      }
    }
  }
  return ids;
}

function formatSubagentNotify(session) {
  const agent = session.agent ? `@${session.agent}` : "subagent";
  const title = truncate50(session.title || "Subagent");
  return `> _Subagent \`${agent}\` criado — ${title}_`;
}

/**
 * @param {object} opts
 * @param {string} opts.rootSessionID
 * @param {string} opts.replyTo
 * @param {string} [opts.contactKey]
 * @param {Console} [opts.logger]
 */
export function startSessionWatch({ rootSessionID, replyTo, contactKey, logger = console }) {
  const seenChildren = new Set();
  /** @type {Map<string, { id: string, title?: string, agent?: string, parentID?: string }>} */
  const sessionInfo = new Map();
  let relatedIds = new Set([rootSessionID]);
  let active = true;
  const startedAt = Date.now();

  sessionInfo.set(rootSessionID, { id: rootSessionID, title: "Apollo", agent: "principal" });

  async function pollSessions() {
    if (!active) return;
    try {
      const all = await listAllSessionsRaw();
      relatedIds = collectRelatedSessionIds(all, rootSessionID);

      for (const s of all) {
        if (!s.id || s.id === rootSessionID) continue;
        if (!relatedIds.has(s.id)) continue;
        sessionInfo.set(s.id, s);

        if (s.parentID !== rootSessionID || seenChildren.has(s.id)) continue;
        seenChildren.add(s.id);

        const text = formatSubagentNotify(s);
        logger.log?.(`[session-watch] subagent ${s.id} agent=${s.agent} title=${s.title}`);
        try {
          await uazTools.sendText({ text, to: replyTo });
          if (contactKey) feedback.markSent(contactKey);
        } catch (e) {
          logger.warn?.(`[session-watch] falha ao notificar subagent: ${e.message}`);
        }
      }
    } catch (e) {
      logger.warn?.(`[session-watch] poll error: ${e.message}`);
    }
  }

  async function sendHeartbeat() {
    if (!active) return;
    const mins = Math.round((Date.now() - startedAt) / 60000);
    const text =
      config.heartbeat?.text?.replace("{mins}", String(mins)) ||
      `> _Ainda trabalhando… (${mins} min)_`;
    logger.log?.(`[heartbeat] ${mins} min`);
    try {
      await uazTools.sendText({ text, to: replyTo });
      if (contactKey) feedback.markSent(contactKey);
    } catch {
      /* ignore */
    }
  }

  const pollMs = config.sessionWatch?.pollMs || 3000;
  const pollInterval = setInterval(pollSessions, pollMs);
  pollSessions();

  let heartbeatInterval;
  if (config.heartbeat?.enabled !== false && (config.heartbeat?.intervalMs || 0) > 0) {
    heartbeatInterval = setInterval(sendHeartbeat, config.heartbeat.intervalMs);
  }

  return {
    getRelatedSessionIds() {
      return [...relatedIds];
    },
    getSessionInfo(sessionID) {
      return sessionInfo.get(sessionID) || null;
    },
    async ensureSessionInfo(sessionID) {
      if (sessionInfo.has(sessionID)) return sessionInfo.get(sessionID);
      try {
        const s = await getSession(sessionID);
        const info = {
          id: s.id,
          title: s.title,
          agent: s.agent,
          parentID: s.parentID,
        };
        sessionInfo.set(sessionID, info);
        return info;
      } catch {
        return null;
      }
    },
    stop() {
      active = false;
      clearInterval(pollInterval);
      if (heartbeatInterval) clearInterval(heartbeatInterval);
    },
  };
}

export default { startSessionWatch, collectRelatedSessionIds };
