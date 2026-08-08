/**
 * Rastreia se o usuário já recebeu alguma mensagem durante o job atual
 * (notify_user via SSE, avisos de search/scrape, etc.).
 * Usado para suprimir o balão "Apollo está pensando..." quando já há feedback.
 */

/** @type {Map<string, { sent: boolean }>} */
const active = new Map();

export function beginJob(contactKey) {
  if (!contactKey) return;
  active.set(contactKey, { sent: false });
}

export function markSent(contactKey) {
  const job = contactKey && active.get(contactKey);
  if (job) job.sent = true;
}

/** Marca todos os jobs ativos (ex.: notifyStatus não sabe o contactKey). */
export function markAnyActiveJobSent() {
  for (const job of active.values()) job.sent = true;
}

export function wasSent(contactKey) {
  return active.get(contactKey)?.sent ?? false;
}

export function endJob(contactKey) {
  if (contactKey) active.delete(contactKey);
}

export default { beginJob, markSent, markAnyActiveJobSent, wasSent, endJob };
