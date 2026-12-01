/**
 * Descargas ZIP en dos fases, con progreso visible para la persona.
 *
 * Antes, el servidor recorría todas las carpetas antes de responder (para enviar Content-Length) y
 * el navegador no mostraba nada mientras tanto: con carpetas grandes en la Pi parecía colgado.
 * Ahora:
 *   1. `create` empieza el inventario en segundo plano; `files`, `dirs` y `bytes` crecen a la vista.
 *   2. Con el inventario listo, el navegador descarga el ZIP (`send`), con Content-Length exacto.
 *   3. Durante la descarga, `sent` cuenta lo entregado: la web enseña porcentaje y velocidad.
 * La persona puede cancelar en cualquier fase (se corta el recorrido o la transmisión).
 *
 * Todo vive en memoria: un reinicio del servicio simplemente olvida las descargas en curso.
 */

import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ZipJobStatus } from '@pcloud/contracts';
import { AppError } from '../errors.ts';
import { failureOf } from './operations.ts';
import { formatClientPath, parseClientPath, resolveInside } from './paths.ts';
import { planZip, streamZip, zipFileName, type ZipPlan, type ZipScanProgress } from './zip.ts';

/** Descargas ZIP sin terminar a la vez por usuario (preparándose, listas o descargándose). */
export const MAX_ACTIVE_ZIP_JOBS = 4;
/** Una ZIP preparada que nadie descarga se olvida pasado este tiempo (libera el inventario). */
const READY_TTL_MS = 10 * 60_000;
/** Las terminadas se conservan un poco para que la web lea su estado final. */
const FINISHED_TTL_MS = 2 * 60_000;

export interface ZipJob {
  readonly id: string;
  readonly userId: number;
  /** Carpeta del ZIP (registro de actividad). */
  readonly dir: string;
  state: ZipJobStatus['state'];
  readonly fileName: string;
  readonly progress: ZipScanProgress;
  length: number;
  sent: number;
  error: { code: string; message: string } | null;
  plan: ZipPlan | null;
  readonly controller: AbortController;
  stream: Readable | null;
  /** Último cambio de fase (para caducar). */
  since: number;
}

const ACTIVE = new Set<ZipJobStatus['state']>(['scanning', 'ready', 'sending']);

export class ZipJobs {
  readonly #jobs = new Map<string, ZipJob>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /**
   * Empieza a preparar una ZIP. Valida al momento la carpeta (no existe, ruta inválida…); los
   * problemas que aparezcan al recorrer quedan en el estado como `failed`.
   */
  async create(userId: number, dataRoot: string, dir: string, names: readonly string[] | null, date: Date): Promise<ZipJobStatus> {
    this.sweep();
    const active = [...this.#jobs.values()].filter((job) => job.userId === userId && ACTIVE.has(job.state)).length;
    if (active >= MAX_ACTIVE_ZIP_JOBS) {
      throw new AppError('RATE_LIMITED', 'Hay demasiadas descargas ZIP en curso: espera a que termine alguna', { retryable: true });
    }
    const segments = parseClientPath(dir);
    await resolveInside(dataRoot, segments, 'dir');
    const job: ZipJob = {
      id: randomUUID(),
      userId,
      dir: formatClientPath(segments),
      state: 'scanning',
      fileName: zipFileName(segments, names, date),
      progress: { files: 0, dirs: 0, bytes: 0 },
      length: 0,
      sent: 0,
      error: null,
      plan: null,
      controller: new AbortController(),
      stream: null,
      since: this.#now(),
    };
    this.#jobs.set(job.id, job);
    planZip(dataRoot, dir, names, date, { signal: job.controller.signal, progress: job.progress }).then(
      (plan) => {
        if (job.state !== 'scanning') return;
        job.plan = plan;
        job.length = plan.length;
        this.#enter(job, 'ready');
      },
      (error: unknown) => {
        if (job.state !== 'scanning') return;
        this.#fail(job, error);
      },
    );
    return this.view(job);
  }

  /** La descarga de esta persona (otra persona no puede ni saber que existe). */
  get(userId: number, id: string): ZipJob {
    this.sweep();
    const job = this.#jobs.get(id);
    if (job === undefined || job.userId !== userId) throw new AppError('NOT_FOUND', 'La descarga ya no existe');
    return job;
  }

  view(job: ZipJob): ZipJobStatus {
    return {
      id: job.id,
      state: job.state,
      fileName: job.fileName,
      files: job.progress.files,
      dirs: job.progress.dirs,
      bytes: job.progress.bytes,
      length: job.length,
      sent: Math.min(job.sent, job.length),
      error: job.error,
    };
  }

  cancel(job: ZipJob): void {
    if (!ACTIVE.has(job.state)) return;
    this.#enter(job, 'cancelled');
    job.controller.abort();
    job.stream?.destroy();
    job.plan = null;
  }

  /**
   * Flujo del ZIP para enviarlo, cuando está listo. `finish` recibe si se entregó completo. Si el
   * navegador corta antes (la persona canceló en su lista de descargas, se fue la red…), vuelve a
   * `ready`: el navegador puede reintentar y la web sabe que se interrumpió. Una vez entregada
   * entera, ya no se puede pedir de nuevo.
   */
  send(job: ZipJob): { plan: ZipPlan; stream: Readable; finish: (complete: boolean, error?: unknown) => void } {
    if (job.state === 'scanning') throw new AppError('CONFLICT', 'La descarga aún se está preparando');
    if (job.state !== 'ready' || job.plan === null) throw new AppError('CONFLICT', 'Esta descarga ya no está disponible');
    const plan = job.plan;
    job.sent = 0;
    const source = streamZip(plan);
    const counted = async function* (): AsyncGenerator<Buffer> {
      for await (const chunk of source) {
        job.sent += chunk.length;
        yield chunk;
      }
    };
    // Un trozo en cola como mucho: `sent` refleja lo que de verdad va saliendo hacia el navegador.
    const stream = Readable.from(counted(), { objectMode: true, highWaterMark: 1 });
    job.stream = stream;
    this.#enter(job, 'sending');
    const finish = (complete: boolean, error?: unknown): void => {
      if (job.state !== 'sending' || job.stream !== stream) return;
      job.stream = null;
      if (complete) {
        job.plan = null;
        this.#enter(job, 'done');
      } else if (error !== undefined) this.#fail(job, error);
      else this.#enter(job, 'ready');
    };
    return { plan, stream, finish };
  }

  /** Olvida lo caducado: listas sin descargar y terminadas hace rato. */
  sweep(): void {
    const now = this.#now();
    for (const job of this.#jobs.values()) {
      if (job.state === 'ready' && now - job.since > READY_TTL_MS) this.cancel(job);
      if (!ACTIVE.has(job.state) && now - job.since > FINISHED_TTL_MS) this.#jobs.delete(job.id);
    }
  }

  /** Al cerrar el servidor: corta todo. */
  close(): void {
    for (const job of this.#jobs.values()) this.cancel(job);
    this.#jobs.clear();
  }

  #enter(job: ZipJob, state: ZipJobStatus['state']): void {
    job.state = state;
    job.since = this.#now();
  }

  #fail(job: ZipJob, error: unknown): void {
    const failure = failureOf(error);
    job.error = { code: failure.code, message: failure.code === 'INTERNAL' ? 'No se pudo crear el ZIP' : failure.message };
    job.plan = null;
    this.#enter(job, 'failed');
  }
}
