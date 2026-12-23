/**
 * Índice de nombres para el cuadro de búsqueda (ADR-0029).
 *
 * Recorrer el disco entero en cada búsqueda no es viable: en la Raspberry Pi, un exFAT con medio
 * millón de elementos tarda más de 5 minutos en recorrerse (el coste es del propio núcleo, no de
 * la aplicación). Como Windows y macOS, se mantiene un índice:
 *
 *  - Lo genera un proceso aparte (cli/search-index-scan.ts) con prioridad baja de CPU y de disco,
 *    que SOLO LEE y entrega la lista por la salida estándar. No escribe nada.
 *  - Se guarda como caché regenerable en el propio disco de datos (`.pcloud/cache/search/`),
 *    nunca en la microSD, y solo con el volumen escribible y el mismo lease de principio a fin.
 *    Al arrancar se carga de ahí: la búsqueda funciona desde el primer momento.
 *  - Se mantiene al día como Spotlight o Windows Search, con los diarios de cambios que ya hay
 *    (ADR-0030, ADR-0036): lo creado desde la web y lo que anota Samba de la carpeta de red entra al
 *    momento; renombrar o mover, desde la web o por la carpeta de red, traslada la carpeta en el
 *    índice sin recorrer nada. El recorrido completo queda como red de seguridad: una vez al día y
 *    cuando los diarios no bastan (se copió una carpeta entera, se perdió parte de lo anotado), con
 *    una separación proporcional a lo que tarda: el disco nunca se pasa el día recorriéndose.
 *  - Es solo una pista: cada resultado se comprueba en el disco antes de devolverlo (storage/
 *    search.ts). Un índice viejo nunca muestra algo que ya no existe, y una ausencia en el índice
 *    nunca se trata como un borrado.
 */

import { spawn } from 'node:child_process';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { errnoOf } from '../errors.ts';
import { ensureCacheDir } from '../media/media.ts';
import { formatClientPath, isReservedTopName, parseClientPath } from './paths.ts';
import { foldForSearch } from './search.ts';
import type { VolumeLease } from './storage-guardian.ts';

/** Lo que guarda el índice: cada elemento con el índice de su carpeta (-1 = la raíz de datos). */
export interface IndexData {
  readonly builtAt: string;
  readonly names: readonly string[];
  readonly parents: readonly number[];
  /** 1 = carpeta, 0 = archivo. */
  readonly kinds: readonly number[];
}

const FORMAT = 1;
const INDEX_DIR = 'search';
const INDEX_FILE = 'index-v1.json';

/** Carpetas ilegibles que se toleran: con más, lo que falla es el disco y el recorrido no vale. */
const MAX_UNREADABLE_DIRS = 100;

/**
 * Recorre el árbol por niveles, solo leyendo y sin seguir enlaces (lo usa el proceso aparte).
 * Las carpetas que no se pueden leer se saltan (también por un sector dañado: una sola carpeta no
 * puede dejar sin búsqueda a las demás); si falla la raíz o fallan muchas, se corta.
 * `builtAt` es la hora de INICIO: lo que cambie durante el recorrido puede no haberse visto y tiene
 * que volver a leerse de los diarios.
 */
export async function scanTree(dataRoot: string, options: { signal?: AbortSignal; now?: () => Date } = {}): Promise<IndexData> {
  const builtAt = (options.now ?? (() => new Date()))().toISOString();
  let unreadable = 0;
  const names: string[] = [];
  const parents: number[] = [];
  const kinds: number[] = [];
  const queue: Array<{ abs: string; index: number }> = [{ abs: dataRoot, index: -1 }];
  for (let head = 0; head < queue.length; head++) {
    if (options.signal?.aborted === true) throw new Error('recorrido cancelado');
    const dir = queue[head] as { abs: string; index: number };
    let dirents;
    try {
      dirents = await readdir(dir.abs, { withFileTypes: true });
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(errnoOf(error) ?? '')) continue;
      if (dir.index === -1 || ++unreadable > MAX_UNREADABLE_DIRS) throw error;
      continue;
    }
    for (const dirent of dirents) {
      if (!dirent.isDirectory() && !dirent.isFile()) continue;
      if (dir.index === -1 && isReservedTopName(dirent.name)) continue;
      const index = names.length;
      names.push(dirent.name);
      parents.push(dir.index);
      kinds.push(dirent.isDirectory() ? 1 : 0);
      if (dirent.isDirectory()) queue.push({ abs: path.join(dir.abs, dirent.name), index });
    }
  }
  return { builtAt, names, parents, kinds };
}

export function serializeIndex(data: IndexData): string {
  return JSON.stringify({ format: FORMAT, ...data });
}

/** null si el contenido no es un índice válido (versión distinta, dañado, incoherente). */
export function parseIndex(text: string): IndexData | null {
  try {
    const raw = JSON.parse(text) as Partial<IndexData> & { format?: unknown };
    if (raw.format !== FORMAT || typeof raw.builtAt !== 'string' || !Array.isArray(raw.names) || !Array.isArray(raw.parents) || !Array.isArray(raw.kinds)) return null;
    const n = raw.names.length;
    if (raw.parents.length !== n || raw.kinds.length !== n) return null;
    for (let i = 0; i < n; i++) {
      const parent = raw.parents[i];
      if (typeof raw.names[i] !== 'string' || typeof parent !== 'number' || parent < -1 || parent >= i) return null;
    }
    return { builtAt: raw.builtAt, names: raw.names, parents: raw.parents, kinds: raw.kinds };
  } catch {
    return null;
  }
}

/** Índice en memoria preparado para buscar: nombres sin mayúsculas ni acentos en un solo texto. */
export class NameIndex {
  readonly builtAt: string;
  readonly size: number;
  readonly #names: readonly string[];
  readonly #parents: Int32Array;
  readonly #kinds: Uint8Array;
  /** Nombres plegados separados por «\n»: buscar es un indexOf nativo sobre un único texto. */
  readonly #haystack: string;
  readonly #offsets: Int32Array;
  /** «<carpeta padre>\0<nombre>» → índice, solo carpetas (para situar la carpeta de la búsqueda). */
  readonly #dirs = new Map<string, number>();
  /** Carpetas trasladadas después del recorrido: su nombre actual (el de #haystack es el antiguo). */
  readonly #renamed = new Map<number, { readonly name: string; readonly folded: string }>();
  /** Carpetas de destino que no existían al recorrer (índices a partir de `size`). */
  readonly #extra: Array<{ readonly name: string; readonly parent: number }> = [];

  constructor(data: IndexData) {
    this.builtAt = data.builtAt;
    this.size = data.names.length;
    this.#names = data.names;
    this.#parents = Int32Array.from(data.parents);
    this.#kinds = Uint8Array.from(data.kinds);
    this.#offsets = new Int32Array(this.size + 1);
    const parts: string[] = new Array<string>(this.size);
    let offset = 0;
    for (let i = 0; i < this.size; i++) {
      const name = data.names[i] as string;
      // Nombres ASCII (casi todos): basta con minúsculas, mucho más rápido que normalizar.
      const folded = /^[\x20-\x7e]*$/.test(name) ? name.toLowerCase() : foldForSearch(name);
      parts[i] = folded;
      this.#offsets[i] = offset;
      offset += folded.length + 1;
      if (data.kinds[i] === 1) this.#dirs.set(`${data.parents[i]}\u0000${name}`, i);
    }
    this.#offsets[this.size] = offset;
    this.#haystack = parts.join('\n') + '\n';
  }

  /** Índice de la carpeta (-1 = raíz), o null si no está en el índice (p. ej. creada después). */
  #locate(segments: readonly string[]): number | null {
    let index = -1;
    for (const segment of segments) {
      const next = this.#dirs.get(`${index}\u0000${segment}`);
      if (next === undefined) return null;
      index = next;
    }
    return index;
  }

  #parentOf(index: number): number {
    return index < this.size ? (this.#parents[index] as number) : (this.#extra[index - this.size] as { parent: number }).parent;
  }

  #nameOf(index: number): string {
    if (index >= this.size) return (this.#extra[index - this.size] as { name: string }).name;
    return this.#renamed.get(index)?.name ?? (this.#names[index] as string);
  }

  /**
   * Traslada una carpeta (con todo lo que contiene) a su ruta nueva cambiando solo su nombre y su
   * padre. `unknown`: no está en el índice (se creó después, o es un archivo). `stale`: según el
   * índice quedaría dentro de sí misma, así que ya no refleja el disco.
   */
  relocate(from: readonly string[], to: readonly string[]): 'moved' | 'unknown' | 'stale' {
    const index = this.#locate(from);
    const name = to.at(-1);
    if (index === null || index === -1 || name === undefined) return 'unknown';
    let parent = -1;
    for (const segment of to.slice(0, -1)) {
      const key = `${parent}\u0000${segment}`;
      let next = this.#dirs.get(key);
      if (next === index) return 'stale';
      if (next === undefined) {
        next = this.size + this.#extra.length;
        this.#extra.push({ name: segment, parent });
        this.#dirs.set(key, next);
      }
      parent = next;
    }
    this.#dirs.delete(`${this.#parentOf(index)}\u0000${this.#nameOf(index)}`);
    this.#dirs.set(`${parent}\u0000${name}`, index);
    if (index < this.size) {
      this.#parents[index] = parent;
      this.#renamed.set(index, { name, folded: foldForSearch(name) });
    } else {
      this.#extra[index - this.size] = { name, parent };
    }
    return 'moved';
  }

  #entryAt(position: number): number {
    let lo = 0;
    let hi = this.size - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((this.#offsets[mid] as number) <= position) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  #segmentsOf(index: number): string[] {
    const segments: string[] = [];
    for (let i = index; i !== -1; i = this.#parentOf(i)) segments.push(this.#nameOf(i));
    return segments.reverse();
  }

  /**
   * Coincidencias dentro de la carpeta `segments` (incluidas sus subcarpetas), lo más cercano
   * primero. null si esa carpeta no está en el índice. `tokens` ya vienen plegados.
   */
  find(segments: readonly string[], tokens: readonly string[], cap = 20_000): string[][] | null {
    const root = this.#locate(segments);
    if (root === null) return null;
    if (tokens.length === 0) return [];
    const longest = [...tokens].sort((a, b) => b.length - a.length)[0] as string;
    const hits: Array<{ index: number; depth: number }> = [];
    let position = this.#haystack.indexOf(longest);
    while (position !== -1 && hits.length < cap) {
      const index = this.#entryAt(position);
      const start = this.#offsets[index] as number;
      const end = (this.#offsets[index + 1] as number) - 1;
      const folded = this.#renamed.get(index)?.folded ?? this.#haystack.slice(start, end);
      if (tokens.every((token) => folded.includes(token))) {
        // ¿Está dentro de la carpeta de la búsqueda? Se sube por sus carpetas hasta ella (o hasta la
        // raíz de datos, -1). `depth` = niveles por debajo de la carpeta de la búsqueda.
        let depth = 0;
        let inside = false;
        for (let i = this.#parentOf(index); ; i = this.#parentOf(i)) {
          if (i === root) {
            inside = true;
            break;
          }
          if (i === -1) break;
          depth += 1;
        }
        if (inside) hits.push({ index, depth });
      }
      position = this.#haystack.indexOf(longest, end + 1);
    }
    hits.sort((a, b) => a.depth - b.depth || (this.#kinds[b.index] as number) - (this.#kinds[a.index] as number));
    return hits.map((hit) => this.#segmentsOf(hit.index));
  }
}

/** Cambia el prefijo `from` por `to` si la ruta es esa carpeta o algo de dentro. */
function rebase(clientPath: string, from: string, to: string): string {
  if (clientPath === from) return to;
  return clientPath.startsWith(`${from}/`) ? `${to}${clientPath.slice(from.length)}` : clientPath;
}

// ── Servicio: carga, renovación y lo cambiado ───────────────────────────────────────────────

export interface IndexGate {
  readonly current: { readonly state: string; readonly generation: number };
  assertReadableVolume(): Promise<VolumeLease>;
  assertWritableVolume(): Promise<VolumeLease>;
  revalidate(lease: VolumeLease): Promise<void>;
}

export type IndexScanner = (dataRoot: string, signal: AbortSignal) => Promise<IndexData>;

export interface SearchIndexOptions {
  readonly gate: IndexGate;
  /** Por defecto, el proceso aparte con prioridad baja (cli/search-index-scan.ts). */
  readonly scanner?: IndexScanner;
  /** Renovar si el índice tiene más de esto. */
  readonly maxAgeMs?: number;
  /** Margen tras un cambio desde la web antes de renovar (se agrupan los cambios seguidos). */
  readonly settleMs?: number;
  /** Separación mínima entre dos renovaciones. */
  readonly minGapMs?: number;
  /** Espera tras arrancar antes del primer recorrido (que el equipo termine de arrancar). */
  readonly startDelayMs?: number;
  /**
   * Diario de cambios hechos fuera de la web (la carpeta de red): lo anotado después de `since`
   * (ISO), en orden. Se consulta cada pocos segundos.
   */
  readonly changes?: ((since: string) => OutsideChanges) | undefined;
  readonly changesEveryMs?: number;
  /**
   * ¿Cambió algo desde la web después de `since` (ISO)? Lo cambiado solo se recuerda en memoria:
   * al cargar el índice guardado (tras un reinicio) hay que saber si le falta algo.
   */
  readonly webChangedSince?: ((since: string) => boolean) | undefined;
  readonly now?: () => number;
  readonly log?: { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };
}

export type IndexState = 'ready' | 'building' | 'none';

export interface OutsideChanges {
  /** `from`: el elemento se renombró o se movió desde ahí. */
  readonly changes: ReadonlyArray<{ readonly path: string; readonly from?: string; readonly at: string }>;
  /** false: hubo más cambios de los que se guardan; solo un recorrido los recupera. */
  readonly complete: boolean;
}

const HOUR = 60 * 60 * 1000;
/** Rutas añadidas que se recuerdan hasta el siguiente recorrido; si se llena, se renueva antes. */
const MAX_ADDED = 50_000;
const MAX_RENAMES = 10_000;
/** Entre recorridos pasan al menos tantas veces lo que duró el último (6 min → 6 h). */
const GAP_FACTOR = 60;

export class SearchIndex {
  readonly #o: Required<Omit<SearchIndexOptions, 'log' | 'changes' | 'webChangedSince'>> & Pick<SearchIndexOptions, 'log' | 'changes' | 'webChangedSince'>;
  #index: NameIndex | null = null;
  #scanning: AbortController | null = null;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #periodic: ReturnType<typeof setInterval> | null = null;
  /** Fin y duración del último recorrido (null = ninguno desde que arrancó el servicio). */
  #lastScan: { readonly end: number; readonly ms: number } | null = null;
  #failures = 0;
  #dirty = false;
  #loadedGeneration: number | null = null;
  #loading: Promise<void> | null = null;
  /** Rutas creadas o cambiadas después del último recorrido (aún no indexadas). */
  #added = new Set<string>();
  /** Carpetas con algo dentro en `#added`: renombrar cualquier otra cosa no obliga a revisarlo. */
  #addedParents = new Set<string>();
  /** Renombrado durante el recorrido en curso: pudo verse antes o después; se repite al terminar. */
  #renamesDuringScan: Array<{ from: string; to: string }> = [];
  #changesTimer: ReturnType<typeof setInterval> | null = null;
  /** Marca de lo último leído del diario de la carpeta de red. */
  #changesSince: string | null = null;

  constructor(options: SearchIndexOptions) {
    this.#o = {
      scanner: scanInChildProcess,
      maxAgeMs: 24 * HOUR,
      settleMs: 3 * 60_000,
      minGapMs: HOUR,
      startDelayMs: 60_000,
      changesEveryMs: 15_000,
      now: Date.now,
      ...options,
    };
  }

  get state(): IndexState {
    if (this.#index !== null) return 'ready';
    return this.#scanning !== null ? 'building' : 'none';
  }

  get builtAt(): string | null {
    return this.#index?.builtAt ?? null;
  }

  get index(): NameIndex | null {
    return this.#index;
  }

  /** Lo creado aún sin indexar (para buscarlo también). */
  get added(): ReadonlySet<string> {
    return this.#added;
  }

  /** Coincidencias dentro de la carpeta (ver NameIndex.find); null sin índice o si no está en él. */
  find(segments: readonly string[], tokens: readonly string[]): string[][] | null {
    return this.#index?.find(segments, tokens) ?? null;
  }

  /**
   * Renombrado o movido (desde la web o por la carpeta de red): el índice lo traslada al instante,
   * sin recorrer nada. De un archivo basta con recordar su ruta nueva: la antigua ya no existe y
   * cada resultado se comprueba en el disco.
   */
  relocated(from: string, to: string): void {
    let source: string;
    let target: string;
    try {
      source = formatClientPath(parseClientPath(from));
      target = formatClientPath(parseClientPath(to));
    } catch {
      return; // ruta no válida: nada que trasladar
    }
    if (source === target || source === '/' || target === '/') return;
    if (this.#scanning !== null) {
      this.#renamesDuringScan.push({ from: source, to: target });
      if (this.#renamesDuringScan.length > MAX_RENAMES) {
        this.#renamesDuringScan.shift();
        this.#dirty = true; // no se puede seguir el rastro de todo: se recorrerá otra vez
      }
    }
    if (this.#index?.relocate(parseClientPath(source), parseClientPath(target)) === 'stale') this.#markDirty();
    // Lo creado después del índice dentro de esa carpeta también cambia de ruta.
    if (this.#addedParents.has(source)) {
      const moved = [...this.#added].filter((p) => p.startsWith(`${source}/`));
      for (const p of moved) {
        this.#added.delete(p);
        this.#remember(rebase(p, source, target));
      }
      this.#addedParents.delete(source);
    }
    this.#added.delete(source);
    this.#remember(target);
  }

  /** Apunta una ruta ya normalizada. false si no cabe. */
  #remember(clientPath: string): boolean {
    if (this.#added.has(clientPath)) return true;
    if (this.#added.size >= MAX_ADDED) return false;
    this.#added.add(clientPath);
    for (let end = clientPath.lastIndexOf('/'); end > 0; end = clientPath.lastIndexOf('/', end - 1)) {
      const parent = clientPath.slice(0, end);
      if (this.#addedParents.has(parent)) break;
      this.#addedParents.add(parent);
    }
    return true;
  }

  /** Comprobación periódica: carga el guardado al estar el disco y renueva si toca. */
  start(): void {
    this.#periodic = setInterval(() => void this.tick(), HOUR);
    this.#periodic.unref?.();
    this.#schedule(this.#o.startDelayMs);
    if (this.#o.changes !== undefined) {
      this.#changesTimer = setInterval(() => this.pollChanges(), this.#o.changesEveryMs);
      this.#changesTimer.unref?.();
    }
  }

  /** Lee el diario de la carpeta de red: lo nuevo y lo renombrado entra al índice al momento. */
  pollChanges(): void {
    // Sin índice no hay a qué añadirlo: al cargarlo o hacerlo se lee el diario desde su hora.
    if (this.#o.changes === undefined || this.#index === null) return;
    const since = this.#changesSince ?? this.#index.builtAt;
    try {
      const { changes, complete } = this.#o.changes(since);
      this.#changesSince = changes.at(-1)?.at ?? since;
      for (const change of changes) {
        if (change.from !== undefined && change.from !== '') this.relocated(change.from, change.path);
        else this.touched([change.path]);
      }
      if (!complete) this.#markDirty();
    } catch (error) {
      this.#o.log?.warn({ err: error }, 'no se pudo leer el diario de la carpeta de red');
    }
  }

  stop(): void {
    if (this.#changesTimer !== null) clearInterval(this.#changesTimer);
    if (this.#periodic !== null) clearInterval(this.#periodic);
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#scanning?.abort();
  }

  /**
   * Rutas creadas o cambiadas: se buscan desde ya. `rescan`: además hay que recorrer (p. ej. se
   * copió o restauró una carpeta con contenido que el índice no tiene); se agrupan los cambios.
   */
  touched(clientPaths: readonly string[], options: { rescan?: boolean } = {}): void {
    let full = false;
    for (const p of clientPaths) {
      try {
        if (!this.#remember(formatClientPath(parseClientPath(p)))) {
          full = true;
          break;
        }
      } catch {
        // ruta no válida: nada que recordar
      }
    }
    if (options.rescan === true || full) this.#markDirty();
  }

  #markDirty(): void {
    this.#dirty = true;
    if (this.#scanning !== null) return; // se renovará al terminar el recorrido en curso
    this.#schedule(Math.max(this.#o.settleMs, this.#waitMs()));
  }

  /**
   * Lo que falta para poder recorrer otra vez. La separación crece con lo que tardó el último (en
   * un disco grande un recorrido son minutos de actividad) y, si falla, se dobla cada vez.
   */
  #waitMs(): number {
    if (this.#lastScan === null || this.#o.minGapMs === 0) return 0;
    const base = Math.max(this.#o.minGapMs, this.#lastScan.ms * GAP_FACTOR);
    const gap = Math.min(this.#o.maxAgeMs, base * 2 ** Math.min(this.#failures, 10));
    // Acotado a la separación: si el reloj retrocede (sin RTC), no se espera de más.
    return Math.min(gap, Math.max(0, this.#lastScan.end + gap - this.#o.now()));
  }

  #schedule(ms: number): void {
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.tick();
    }, Math.max(0, ms));
    this.#timer.unref?.();
  }

  /**
   * Carga el índice guardado en el disco si no está en memoria (o el volumen cambió). Es rápido
   * (~1 s con medio millón de elementos): se llama en cuanto el disco está listo, sin esperar a la
   * primera renovación.
   */
  ensureLoaded(): Promise<void> {
    const state = this.#o.gate.current.state;
    if (state !== 'READY' && state !== 'READ_ONLY') return Promise.resolve();
    if (this.#index !== null && this.#loadedGeneration === this.#o.gate.current.generation) return Promise.resolve();
    this.#loading ??= this.#load().finally(() => {
      this.#loading = null;
    });
    return this.#loading;
  }

  /** Carga el índice guardado si no hay uno en memoria y renueva si es viejo o hubo cambios. */
  async tick(): Promise<void> {
    const state = this.#o.gate.current.state;
    if (state !== 'READY' && state !== 'READ_ONLY') return;
    await this.ensureLoaded();
    if (this.#scanning !== null) return;
    const age = this.#index === null ? Infinity : this.#o.now() - Date.parse(this.#index.builtAt);
    // Un índice «del futuro» (se hizo con el reloj adelantado) no caducaría nunca: también se renueva.
    if (age <= this.#o.maxAgeMs && age >= -HOUR && !this.#dirty) return;
    const wait = this.#waitMs();
    if (wait > 0) this.#schedule(wait);
    else await this.rebuild();
  }

  async #load(): Promise<void> {
    try {
      const lease = await this.#o.gate.assertReadableVolume();
      const text = await readFile(path.join(lease.internalDir, 'cache', INDEX_DIR, INDEX_FILE), 'utf8');
      await this.#o.gate.revalidate(lease);
      const data = parseIndex(text);
      this.#loadedGeneration = lease.generation;
      if (data === null) return;
      if (this.#index !== null && data.builtAt <= this.#index.builtAt) return; // el de memoria es igual o más nuevo
      this.#index = new NameIndex(data);
      this.#changesSince = null; // el diario de la carpeta de red se lee desde la hora de este índice
      if (this.#o.webChangedSince?.(data.builtAt) === true) this.#dirty = true;
      this.#o.log?.info({ entries: this.#index.size, builtAt: this.#index.builtAt, stale: this.#dirty }, 'índice de búsqueda cargado');
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') this.#loadedGeneration = this.#o.gate.current.generation; // aún no hay índice guardado
      else this.#o.log?.warn({ err: error }, 'no se pudo cargar el índice de búsqueda');
    }
  }

  /** Recorre el disco (proceso aparte), lo guarda en la caché del disco y lo pone en uso. */
  async rebuild(): Promise<void> {
    if (this.#scanning !== null) return;
    const controller = new AbortController();
    this.#scanning = controller;
    this.#dirty = false;
    this.#renamesDuringScan = [];
    const addedBefore = new Set(this.#added);
    const started = this.#o.now();
    try {
      const lease = await this.#o.gate.assertReadableVolume();
      const data = await this.#o.scanner(lease.dataRoot, controller.signal);
      // El disco tiene que ser el mismo de principio a fin: si cambió, el resultado no vale.
      await this.#o.gate.revalidate(lease);
      this.#index = new NameIndex(data);
      this.#loadedGeneration = lease.generation;
      const added = [...this.#added].filter((p) => !addedBefore.has(p));
      this.#added.clear();
      this.#addedParents.clear();
      for (const p of added) this.#remember(p);
      // Lo renombrado durante el recorrido: si se vio antes del cambio, se traslada; si no, no está.
      for (const rename of this.#renamesDuringScan) this.#index.relocate(parseClientPath(rename.from), parseClientPath(rename.to));
      this.#failures = 0;
      this.#o.log?.info({ entries: data.names.length, ms: this.#o.now() - started }, 'índice de búsqueda renovado');
      await this.#persist(data);
    } catch (error) {
      this.#failures += 1;
      if (!controller.signal.aborted) this.#o.log?.warn({ err: error, failures: this.#failures }, 'no se pudo renovar el índice de búsqueda');
    } finally {
      this.#scanning = null;
      this.#renamesDuringScan = [];
      const end = this.#o.now();
      this.#lastScan = { end, ms: Math.max(0, end - started) };
      if (this.#dirty) this.#schedule(Math.max(this.#o.settleMs, this.#waitMs()));
    }
  }

  /** Caché regenerable en el disco de datos: solo con el volumen escribible; si no, se queda en memoria. */
  async #persist(data: IndexData): Promise<void> {
    try {
      const lease = await this.#o.gate.assertWritableVolume();
      const cacheDir = path.join(lease.internalDir, 'cache');
      await ensureCacheDir(cacheDir); // nunca crea `.pcloud`: sin disco montado, falla
      const dir = path.join(cacheDir, INDEX_DIR);
      await mkdir(dir, { mode: 0o700 }).catch((error: unknown) => {
        if (errnoOf(error) !== 'EEXIST') throw error;
      });
      const tmp = path.join(dir, `${INDEX_FILE}.${process.pid}.tmp`);
      await this.#o.gate.revalidate(lease);
      await writeFile(tmp, serializeIndex(data), { mode: 0o600 });
      await rename(tmp, path.join(dir, INDEX_FILE));
    } catch (error) {
      this.#o.log?.warn({ err: error }, 'no se pudo guardar el índice de búsqueda en el disco');
    }
  }
}

/**
 * Recorrido en un proceso aparte, con prioridad baja de CPU (nice 19) y de disco (ionice «idle»
 * si existe), para no frenar subidas ni la web. Entrega el índice por la salida estándar.
 */
export function scanInChildProcess(dataRoot: string, signal: AbortSignal): Promise<IndexData> {
  const script = path.resolve(import.meta.dirname, '../cli/search-index-scan.ts');
  const run = (useIonice: boolean): Promise<IndexData> =>
    new Promise((resolve, reject) => {
      const args = [process.execPath, script, dataRoot];
      const child = useIonice ? spawn('ionice', ['-c3', ...args], { stdio: ['ignore', 'pipe', 'pipe'] }) : spawn(args[0] as string, args.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks: Buffer[] = [];
      let stderr = '';
      const abort = (): void => {
        child.kill('SIGKILL');
      };
      signal.addEventListener('abort', abort, { once: true });
      child.on('spawn', () => {
        if (child.pid !== undefined) {
          try {
            os.setPriority(child.pid, 19);
          } catch {
            // sin permiso: prioridad normal
          }
        }
      });
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 4000) stderr += chunk.toString();
      });
      child.on('error', (error) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      });
      child.on('close', (code) => {
        signal.removeEventListener('abort', abort);
        if (signal.aborted) return reject(new Error('recorrido cancelado'));
        if (code !== 0) {
          const message = stderr.trim();
          return reject(message.startsWith('ionice:') ? new IoniceError(message) : new Error(`el recorrido terminó con el código ${code}: ${message}`));
        }
        const data = parseIndex(Buffer.concat(chunks).toString('utf8'));
        if (data === null) return reject(new Error('el recorrido no devolvió un índice válido'));
        resolve(data);
      });
    });
  // Sin ionice (no instalado o no permitido), se lanza igual, solo con nice. Un fallo del propio
  // recorrido no se repite: serían otros tantos minutos de disco para acabar igual.
  return run(true).catch((error: unknown) => {
    const missing = error instanceof IoniceError || ['ENOENT', 'EACCES', 'EPERM'].includes(errnoOf(error) ?? '');
    return missing && !signal.aborted ? run(false) : Promise.reject(error);
  });
}

/** `ionice` existe pero no pudo cambiar la prioridad. */
class IoniceError extends Error {}
