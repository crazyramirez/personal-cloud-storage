/**
 * Descargas de invitados en curso (ADR-0018, ADR-0036): qué petición continúa una descarga que ya se
 * contó y cuáles son nuevas.
 *
 * Un enlace con límite cuenta cada descarga al empezar. Las peticiones parciales (Range) solo
 * salen gratis si continúan una descarga empezada desde la misma dirección, del mismo archivo sin
 * cambios y dentro de un presupuesto de bytes (el archivo dos veces como mucho). Sin eso bastaba
 * pedir `Range: bytes=1-` para descargar sin límite, y un enlace de una sola descarga no se podía
 * reanudar porque ya constaba como agotado.
 *
 * Mientras hay una descarga en marcha, o una a medias que se acaba de cortar, la puerta de
 * invitados sigue publicada: apagarla al agotarse el enlace cortaría esa misma descarga. Retirar
 * un enlace es lo contrario: corta en el acto lo que se esté sirviendo con él (`drop`).
 */

/** Una descarga cortada se puede continuar durante este tiempo. */
const RESUME_MS = 12 * 60 * 60 * 1000;
/** Tras cortarse, la puerta sigue publicada este tiempo aunque no queden enlaces activos. */
const HOLD_MS = 10 * 60 * 1000;
const MAX_TRACKED = 5000;

interface Live {
  readonly shareId: string;
  readonly abort: () => void;
  /** Ver en el navegador: no ocupa hueco de descarga ni mantiene la puerta. */
  readonly view: boolean;
}

interface Started {
  readonly shareId: string;
  readonly etag: string;
  readonly size: number;
  budget: number;
  sent: number;
  lastAt: number;
}

export class GuestTransfers {
  readonly #started = new Map<string, Started>();
  readonly #live = new Set<Live>();

  /** ¿Hay una descarga empezada con esta clave que aún se pueda continuar? */
  known(key: string, now: number): boolean {
    const entry = this.#started.get(key);
    return entry !== undefined && now - entry.lastAt < RESUME_MS;
  }

  /** Apunta una descarga nueva (ya contada) que empieza pidiendo `bytes`. */
  start(key: string, shareId: string, etag: string, size: number, bytes: number, now: number): void {
    this.#started.delete(key);
    if (this.#started.size >= MAX_TRACKED) this.#purge(now);
    this.#started.set(key, { shareId, etag, size, budget: Math.max(0, size * 2 - bytes), sent: 0, lastAt: now });
  }

  /** Reserva `bytes` para continuar una descarga. false = no continúa ninguna: es una descarga nueva. */
  resume(key: string, etag: string, bytes: number, now: number): boolean {
    const entry = this.#started.get(key);
    if (entry === undefined || !this.known(key, now) || entry.etag !== etag || entry.budget < bytes) return false;
    entry.budget -= bytes;
    entry.lastAt = now;
    return true;
  }

  /** Fin de una respuesta: devuelve al presupuesto lo reservado que no llegó a leerse. */
  settle(key: string, reserved: number, read: number, now: number): void {
    const entry = this.#started.get(key);
    if (entry === undefined) return;
    entry.budget += Math.max(0, reserved - read);
    entry.sent += read;
    entry.lastAt = now;
  }

  /** Apunta una respuesta en curso; devuelve cómo darla por terminada (vale llamarlo varias veces). */
  enter(live: Live): () => void {
    this.#live.add(live);
    return () => void this.#live.delete(live);
  }

  /** Descargas en curso (sin contar lo que solo se está viendo). */
  get inFlight(): number {
    let count = 0;
    for (const live of this.#live) if (!live.view) count += 1;
    return count;
  }

  get viewing(): number {
    return this.#live.size - this.inFlight;
  }

  /** Enlace retirado: corta lo que se esté sirviendo y olvida lo que se podía continuar. */
  drop(shareId: string): void {
    for (const [key, entry] of this.#started) if (entry.shareId === shareId) this.#started.delete(key);
    for (const live of [...this.#live]) if (live.shareId === shareId) live.abort();
  }

  /** Descargas por las que la puerta debe seguir publicada: en curso o recién cortadas a medias. */
  holding(now: number): number {
    let count = this.inFlight;
    for (const entry of this.#started.values()) if (entry.sent < entry.size && now - entry.lastAt < HOLD_MS) count += 1;
    return count;
  }

  #purge(now: number): void {
    for (const [key, entry] of this.#started) if (now - entry.lastAt >= RESUME_MS) this.#started.delete(key);
    while (this.#started.size >= MAX_TRACKED) this.#started.delete(this.#started.keys().next().value as string);
  }
}
