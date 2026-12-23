/**
 * Límites de intentos en memoria (un único proceso) y la clave por la que se cuentan.
 */

import { isIPv6 } from 'node:net';
import { AppError } from '../errors.ts';

/**
 * Clave de una dirección para contar intentos. En IPv6 cada equipo dispone de un /64 entero y puede
 * cambiar de dirección en cada petición, así que se cuenta la red (/64) y no la dirección.
 */
export function addressKey(ip: string): string {
  const plain = (ip.split('%')[0] ?? '').toLowerCase();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(plain);
  if (mapped?.[1] !== undefined) return mapped[1];
  if (!isIPv6(plain)) return plain;
  const [head = '', tail = ''] = plain.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === '' ? [] : tail.split(':');
  const groups = plain.includes('::') ? [...left, ...Array.from({ length: Math.max(0, 8 - left.length - right.length) }, () => '0'), ...right] : left;
  return `${groups.slice(0, 4).map((group) => Number.parseInt(group, 16).toString(16)).join(':')}::/64`;
}

/** Límite de intentos por clave en una ventana de tiempo. */
export class AttemptLimiter {
  readonly #max: number;
  readonly #windowMs: number;
  readonly #hits = new Map<string, { count: number; resetAt: number }>();

  constructor(max: number, windowMs: number) {
    this.#max = max;
    this.#windowMs = windowMs;
  }

  /** Registra un intento; lanza RATE_LIMITED si se supera el máximo en la ventana. */
  hit(key: string, now: number): void {
    const entry = this.#hits.get(key);
    if (entry === undefined || entry.resetAt <= now) {
      if (this.#hits.size > 10_000) this.#purge(now);
      this.#hits.set(key, { count: 1, resetAt: now + this.#windowMs });
      return;
    }
    entry.count += 1;
    if (entry.count > this.#max) {
      throw new AppError('RATE_LIMITED', 'Demasiados intentos. Espera unos minutos y vuelve a probar.', {
        retryable: true,
        details: { retryAfterSeconds: Math.ceil((entry.resetAt - now) / 1000) },
      });
    }
  }

  /** Descuenta un intento que salió bien. */
  forgive(key: string): void {
    const entry = this.#hits.get(key);
    if (entry !== undefined && entry.count > 0) entry.count -= 1;
  }

  clear(key: string): void {
    this.#hits.delete(key);
  }

  /** Fuera lo caducado y, si aún sobra, lo más antiguo: nunca se olvidan todos los bloqueos a la vez. */
  #purge(now: number): void {
    for (const [key, entry] of this.#hits) if (entry.resetAt <= now) this.#hits.delete(key);
    while (this.#hits.size > 9_000) this.#hits.delete(this.#hits.keys().next().value as string);
  }
}
