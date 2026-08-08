/**
 * Fila serializada de respostas por contato.
 *
 * Garante que o Apollo responde UMA mensagem (lote) por vez, na ordem de
 * chegada. Enquanto um lote está sendo respondido, novos lotes ficam na fila;
 * cada lote enfileirado é reagido com ⏳ para o usuário saber que está na fila.
 *
 * Também expõe controle de aborto (/stop): aborta o lote em processamento
 * mantendo os lotes seguintes na fila.
 */

/** @type {Map<string, { running: boolean, items: Array<{job: Function, onQueued?: Function}>, abort: AbortController|null, activeSessionID: string|null }>} */
const lanes = new Map();

/**
 * Registra a sessão que o job atual está usando (para o /stop abortar no servidor).
 */
export function setActiveSession(key, sessionID) {
  const l = lanes.get(key);
  if (l) l.activeSessionID = sessionID;
}

export function getActiveSession(key) {
  return lanes.get(key)?.activeSessionID || null;
}

function lane(key) {
  let l = lanes.get(key);
  if (!l) {
    l = { running: false, items: [], abort: null, activeSessionID: null };
    lanes.set(key, l);
  }
  return l;
}

/**
 * Enfileira um job para o contato. O job recebe um AbortSignal.
 * @param {string} key contactKey
 * @param {(signal: AbortSignal) => Promise<void>} job
 * @param {() => Promise<void>} [onQueued] chamado se o job NÃO for executado de imediato
 *   (ou seja, ficou esperando na fila) — use para reagir ⏳.
 */
export function enqueue(key, job, onQueued) {
  const l = lane(key);
  const willWait = l.running || l.items.length > 0;
  l.items.push({ job, onQueued });
  if (willWait && onQueued) {
    Promise.resolve(onQueued()).catch(() => {});
  }
  if (!l.running) drain(key);
  return { queued: willWait };
}

async function drain(key) {
  const l = lane(key);
  if (l.running) return;
  l.running = true;
  try {
    while (l.items.length > 0) {
      const { job } = l.items.shift();
      l.abort = new AbortController();
      try {
        await job(l.abort.signal);
      } catch (e) {
        if (e?.name !== "AbortError" && e?.code !== "ABORTED") {
          // erros do job são tratados dentro dele; aqui só evitamos travar a fila
        }
      } finally {
        l.abort = null;
      }
    }
  } finally {
    l.running = false;
    if (lanes.get(key)?.items.length === 0) {
      // mantém a lane (barata) para preservar ordem em rajadas seguintes
    }
  }
}

/**
 * Aborta o job em processamento do contato (mantém a fila de pendentes).
 * @returns {boolean} true se havia algo rodando para abortar
 */
export function abortCurrent(key) {
  const l = lanes.get(key);
  if (l?.abort) {
    l.abort.abort();
    return true;
  }
  return false;
}

/**
 * Aborta TODOS os jobs em processamento (parada de emergência, anti-loop).
 * @returns {string[]} sessionIDs ativos que estavam rodando (para abortar no servidor)
 */
export function abortAll() {
  const sessions = [];
  for (const l of lanes.values()) {
    if (l.activeSessionID) sessions.push(l.activeSessionID);
    if (l.abort) l.abort.abort();
    l.items = [];
  }
  return sessions;
}

/**
 * Quantos lotes estão aguardando na fila (sem contar o que está rodando).
 */
export function queued(key) {
  return lanes.get(key)?.items.length || 0;
}

/**
 * Há um lote sendo processado agora?
 */
export function isRunning(key) {
  return lanes.get(key)?.running || false;
}

/**
 * Descarta todos os pendentes da fila (não aborta o atual).
 * @returns {number} quantos foram descartados
 */
export function clearQueued(key) {
  const l = lanes.get(key);
  if (!l) return 0;
  const n = l.items.length;
  l.items = [];
  return n;
}

export default {
  enqueue,
  abortCurrent,
  abortAll,
  queued,
  isRunning,
  clearQueued,
  setActiveSession,
  getActiveSession,
};
