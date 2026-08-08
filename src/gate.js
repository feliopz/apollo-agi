/**
 * Controle do modo /wait /go por contato.
 * O webhook registra o debouncer aqui; commands e webhook usam a mesma instância,
 * evitando dependência circular entre os módulos.
 */

let debouncer = null;

export function registerDebouncer(instance) {
  debouncer = instance;
}

export function wait(contactKey) {
  debouncer?.hold(contactKey, true);
}

export function go(contactKey) {
  if (!debouncer) return 0;
  debouncer.hold(contactKey, false);
  const pending = debouncer.pending(contactKey);
  if (pending > 0) debouncer.flush(contactKey);
  return pending;
}

export function cancel(contactKey) {
  if (!debouncer) return 0;
  debouncer.hold(contactKey, false);
  return debouncer.drop(contactKey);
}

export function isWaiting(contactKey) {
  return debouncer?.isHeld(contactKey) || false;
}

export function pending(contactKey) {
  return debouncer?.pending(contactKey) || 0;
}

export default { registerDebouncer, wait, go, cancel, isWaiting, pending };
