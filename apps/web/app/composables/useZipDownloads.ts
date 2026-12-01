import type { ZipJobStatus } from '@pcloud/contracts';

/**
 * Descargas ZIP con el progreso siempre a la vista (tarjeta sobre los avisos, en cualquier página):
 *   1. «Preparando»: el servidor recorre las carpetas; se ve cuántos archivos y cuánto ocupan.
 *   2. «Descargando»: porcentaje, tamaño y velocidad reales (el servidor cuenta lo entregado),
 *      además de la lista de descargas del propio navegador.
 *   3. «Descargado», «Cancelada» o el error, unos segundos.
 * Se puede cancelar en cualquier fase. En la app instalada del móvil, una ZIP pequeña se pasa a la
 * hoja de compartir del sistema (con su propio aviso de progreso).
 */

export type ZipPhase = 'starting' | 'scanning' | 'downloading' | 'done' | 'failed' | 'cancelled';

export interface ZipDownload {
  key: number;
  jobId: string | null;
  name: string;
  phase: ZipPhase;
  files: number;
  bytes: number;
  /** Tamaño exacto del ZIP (0 hasta que está preparado). */
  length: number;
  sent: number;
  /** Bytes por segundo (ventana móvil). */
  speed: number;
  error: string;
}

const SCAN_POLL_MS = 300;
const SEND_POLL_MS = 500;
const SPEED_WINDOW_MS = 4000;
/** El navegador no ha empezado a pedir el ZIP en este tiempo: se da por cancelada. */
const HANDOFF_TIMEOUT_MS = 30_000;
const DONE_VISIBLE_MS = 6000;
const CANCELLED_VISIBLE_MS = 3500;
const FAILED_VISIBLE_MS = 20_000;

const downloads = ref<ZipDownload[]>([]);
let nextKey = 1;

function find(key: number): ZipDownload | undefined {
  return downloads.value.find((item) => item.key === key);
}

function dismissZip(key: number): void {
  downloads.value = downloads.value.filter((item) => item.key !== key);
}

function finish(item: ZipDownload, phase: 'done' | 'failed' | 'cancelled', error = ''): void {
  item.phase = phase;
  item.error = error;
  item.speed = 0;
  const key = item.key;
  setTimeout(() => dismissZip(key), phase === 'done' ? DONE_VISIBLE_MS : phase === 'cancelled' ? CANCELLED_VISIBLE_MS : FAILED_VISIBLE_MS);
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message !== '' ? error.message : t('ui.zipFailed');
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function poll(item: ZipDownload): Promise<ZipJobStatus | null> {
  try {
    return await api<ZipJobStatus>(`/fs/zip/jobs/${item.jobId}`, { timeoutMs: 15_000 });
  } catch (error) {
    if (error instanceof ApiError && error.code === 'NOT_FOUND') throw error;
    return null; // fallo puntual de red: se vuelve a intentar
  }
}

async function track(item: ZipDownload): Promise<void> {
  let handedOff = 0;
  let seenSending = false;
  const samples: Array<[number, number]> = [];
  let misses = 0;
  // Cancelada desde la tarjeta (o cerrada): se deja de consultar.
  const stopped = (): boolean => item.phase === 'cancelled' || find(item.key) === undefined;
  for (;;) {
    if (stopped()) return;
    await wait(item.phase === 'downloading' ? SEND_POLL_MS : SCAN_POLL_MS);
    if (stopped()) return;
    let status: ZipJobStatus | null;
    try {
      status = await poll(item);
      if (stopped()) return;
    } catch {
      finish(item, 'failed', t('ui.zipFailed'));
      return;
    }
    if (status === null) {
      misses += 1;
      if (misses >= 20) {
        finish(item, 'failed', t('ui.zipFailed'));
        return;
      }
      continue;
    }
    misses = 0;
    item.name = status.fileName;
    item.files = status.files;
    item.bytes = status.bytes;
    item.length = status.length;
    switch (status.state) {
      case 'scanning':
        item.phase = 'scanning';
        break;
      case 'ready': {
        if (handedOff === 0) {
          const url = `/api/v1/fs/zip/jobs/${status.id}/file`;
          if (sharesDownload(status.length)) {
            // App instalada del móvil: la hoja de compartir lleva su propio aviso de progreso.
            dismissZip(item.key);
            startDownload(url, status.fileName);
            return;
          }
          browserDownload(url);
          handedOff = performance.now();
          item.phase = 'downloading';
          item.sent = 0;
        } else if (seenSending || performance.now() - handedOff > HANDOFF_TIMEOUT_MS) {
          // El navegador la cortó (cancelada en su lista de descargas, sin red…).
          void api(`/fs/zip/jobs/${status.id}`, { method: 'DELETE' }).catch(() => undefined);
          finish(item, 'cancelled');
          return;
        }
        break;
      }
      case 'sending': {
        seenSending = true;
        item.phase = 'downloading';
        item.sent = status.sent;
        const now = performance.now();
        samples.push([now, status.sent]);
        while (samples.length > 2 && now - (samples[0]?.[0] ?? now) > SPEED_WINDOW_MS) samples.shift();
        const first = samples[0];
        if (first !== undefined && now - first[0] > 400) item.speed = ((status.sent - first[1]) * 1000) / (now - first[0]);
        break;
      }
      case 'done':
        item.sent = status.length;
        finish(item, 'done');
        return;
      case 'failed':
        finish(item, 'failed', status.error === null ? t('ui.zipFailed') : localizeServerError(status.error.code, status.error.message));
        return;
      case 'cancelled':
        finish(item, 'cancelled');
        return;
    }
  }
}

/**
 * ZIP de una carpeta completa (`names` vacío) o de elementos de ella. `name` es el nombre
 * provisional mientras el servidor responde.
 */
export function startZipDownload(dir: string, names: readonly string[], name: string): void {
  const item = reactive<ZipDownload>({
    key: nextKey++,
    jobId: null,
    name,
    phase: 'starting',
    files: 0,
    bytes: 0,
    length: 0,
    sent: 0,
    speed: 0,
    error: '',
  });
  // Al instante, antes de que conteste el servidor: la persona ve que algo está pasando.
  downloads.value = [...downloads.value, item];
  const live = find(item.key) as ZipDownload;
  void (async () => {
    try {
      const status = await api<ZipJobStatus>('/fs/zip/jobs', { method: 'POST', body: names.length > 0 ? { dir, names } : { dir } });
      if (live.phase === 'cancelled') {
        void api(`/fs/zip/jobs/${status.id}`, { method: 'DELETE' }).catch(() => undefined);
        return;
      }
      live.jobId = status.id;
      live.name = status.fileName;
      live.phase = 'scanning';
      await track(live);
    } catch (error) {
      if (live.phase !== 'cancelled') finish(live, 'failed', errorText(error));
    }
  })();
}

async function cancelZip(key: number): Promise<void> {
  const item = find(key);
  if (item === undefined) return;
  const active = item.phase === 'starting' || item.phase === 'scanning' || item.phase === 'downloading';
  if (!active) {
    dismissZip(key);
    return;
  }
  const jobId = item.jobId;
  finish(item, 'cancelled');
  if (jobId !== null) await api(`/fs/zip/jobs/${jobId}`, { method: 'DELETE' }).catch(() => undefined);
}

export function useZipDownloads() {
  return { downloads, cancelZip, dismissZip };
}
