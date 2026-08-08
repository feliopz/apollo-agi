import config from "./config.js";

/**
 * Debouncer de mensagens por contato.
 *
 * Comportamento:
 *  - A primeira mensagem de um contato abre uma janela de DEBOUNCE_MS.
 *  - Cada nova mensagem do mesmo contato REINICIA a janela (e é agregada).
 *  - Quando o contato para de enviar por DEBOUNCE_MS, o lote é processado.
 *  - DEBOUNCE_MAX_MS é um teto: mesmo com mensagens contínuas, o lote é
 *    processado após esse tempo desde a PRIMEIRA mensagem (evita espera infinita).
 *  - Se DEBOUNCE_MS = 0, processa imediatamente (sem debounce).
 */
export class MessageDebouncer {
  /**
   * @param {(key:string, items:any[]) => Promise<void>} onFlush
   */
  constructor(onFlush) {
    this.onFlush = onFlush;
    this.buckets = new Map(); // key -> { items, timer, maxTimer, firstAt }
    this.held = new Set(); // chaves em modo /wait (acumulam sem disparar)
  }

  /**
   * Ativa o modo de espera: itens acumulam sem timer até hold(key,false) (/go).
   */
  hold(key, on = true) {
    if (on) {
      this.held.add(key);
      // Congela timers existentes (se já havia um lote em andamento).
      const bucket = this.buckets.get(key);
      if (bucket) {
        if (bucket.timer) clearTimeout(bucket.timer);
        if (bucket.maxTimer) clearTimeout(bucket.maxTimer);
        bucket.timer = null;
        bucket.maxTimer = null;
      }
    } else {
      this.held.delete(key);
    }
  }

  isHeld(key) {
    return this.held.has(key);
  }

  /**
   * Conta itens acumulados no lote do contato.
   */
  pending(key) {
    return this.buckets.get(key)?.items.length || 0;
  }

  /**
   * Descarta o lote acumulado de um contato (sem processar).
   */
  drop(key) {
    const bucket = this.buckets.get(key);
    if (!bucket) return 0;
    if (bucket.timer) clearTimeout(bucket.timer);
    if (bucket.maxTimer) clearTimeout(bucket.maxTimer);
    this.buckets.delete(key);
    return bucket.items.length;
  }

  /**
   * Adiciona um item ao lote do contato.
   * @param {string} key  identificador do contato
   * @param {any} item    payload já normalizado (ex.: { kind, text, ... })
   */
  push(key, item) {
    const heldNow = this.held.has(key);

    if (config.debounce.ms <= 0 && !heldNow) {
      // Sem debounce: dispara isolado.
      Promise.resolve(this.onFlush(key, [item])).catch(() => {});
      return;
    }

    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { items: [], timer: null, maxTimer: null, firstAt: Date.now() };
      this.buckets.set(key, bucket);
    }

    bucket.items.push(item);

    // Em modo /wait: só acumula, nada de timers. O /go é que dispara.
    if (heldNow) return;

    if (!bucket.maxTimer) {
      bucket.maxTimer = setTimeout(() => this.flush(key), config.debounce.maxMs);
    }

    // Reinicia a janela de inatividade.
    if (bucket.timer) clearTimeout(bucket.timer);
    bucket.timer = setTimeout(() => this.flush(key), config.debounce.ms);
  }

  /**
   * Força o processamento imediato do lote de um contato.
   */
  flush(key) {
    const bucket = this.buckets.get(key);
    if (!bucket) return;
    if (bucket.timer) clearTimeout(bucket.timer);
    if (bucket.maxTimer) clearTimeout(bucket.maxTimer);
    this.buckets.delete(key);

    const items = bucket.items;
    if (items.length === 0) return;
    Promise.resolve(this.onFlush(key, items)).catch(() => {});
  }
}

export default MessageDebouncer;
