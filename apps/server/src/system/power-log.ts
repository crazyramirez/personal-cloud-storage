/**
 * Historial de tensión baja de la Raspberry Pi (ADR-0034).
 *
 * `vcgencmd get_throttled` solo sabe lo que ha pasado desde el último arranque, y un corte por
 * falta de corriente reinicia el equipo: justo cuando más importa, el panel diría «Correcta». El
 * kernel, en cambio, deja «Undervoltage detected!» en el registro del sistema, que es persistente.
 *
 * pcloud-power-watch (cli/power-watch.ts, como pcloud con el grupo systemd-journal; el servidor
 * web no lee el diario) busca esos avisos cada 10 min y los guarda aquí, en el disco del sistema,
 * para que sobrevivan también a la rotación del diario. El servidor solo lee el resumen.
 *
 * Fichero: {"undervoltage":["2026-12-08T20:02:11.123Z", …]} (instantes UTC, de más antiguo a
 * más reciente, como mucho KEEP_DAYS días y MAX_EVENTS avisos).
 */

import { readFile } from 'node:fs/promises';
import type { ResourcesResponse } from '@pcloud/contracts';

export const POWER_LOG_FILE = '/var/lib/pcloud/power-watch/events.json';
/** Días que se enseñan en el panel. */
export const SHOW_DAYS = 7;
/** Días que se guardan. */
export const KEEP_DAYS = 30;
const MAX_EVENTS = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Mensaje del kernel de tensión baja: «hwmon hwmon1: Undervoltage detected!» (raspberrypi-hwmon) o
 * «Under-voltage detected! (0x00050005)» (núcleos antiguos). «Voltage normalised» no cuenta.
 */
const UNDERVOLTAGE = /\bunder-?voltage detected\b/i;

/** Una línea de `journalctl --output=json` → instante ISO si es un aviso de tensión baja. */
export function undervoltageAt(line: string): string | null {
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  const raw = entry['MESSAGE'];
  // MESSAGE es texto, o un array de bytes si no era UTF-8 válido.
  const message = typeof raw === 'string' ? raw : Array.isArray(raw) && raw.every((b) => typeof b === 'number') ? Buffer.from(raw as number[]).toString('utf8') : null;
  if (message === null || !UNDERVOLTAGE.test(message)) return null;
  const micros = Number(entry['__REALTIME_TIMESTAMP']);
  if (!Number.isFinite(micros) || micros <= 0) return null;
  return new Date(Math.floor(micros / 1000)).toISOString();
}

/** Contenido del fichero → avisos válidos; null si no existe o no se entiende. */
export function parsePowerLog(raw: string): string[] | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const list = (value as Record<string, unknown>)['undervoltage'];
  if (!Array.isArray(list)) return null;
  return list.filter((item): item is string => typeof item === 'string' && ISO.test(item));
}

/** Une lo guardado con lo encontrado: sin repetidos, ordenado y sin lo de hace más de KEEP_DAYS. */
export function mergeEvents(saved: readonly string[], found: readonly string[], now: Date): string[] {
  const since = now.getTime() - KEEP_DAYS * DAY_MS;
  return [...new Set([...saved, ...found])]
    .filter((iso) => ISO.test(iso) && Date.parse(iso) >= since)
    .sort()
    .slice(-MAX_EVENTS);
}

/** Lo que enseña el panel: avisos de los últimos SHOW_DAYS días y el más reciente. */
export function summarizePowerLog(events: readonly string[], now: Date): NonNullable<ResourcesResponse['powerLog']> {
  const since = now.getTime() - SHOW_DAYS * DAY_MS;
  const recent = events.filter((iso) => Date.parse(iso) >= since);
  return { days: SHOW_DAYS, undervoltageCount: recent.length, lastUndervoltageAt: recent.at(-1) ?? null };
}

/** null si pcloud-power-watch no está instalado (no hay fichero) o el fichero no se entiende. */
export async function readPowerLog(file: string, now: Date): Promise<ResourcesResponse['powerLog']> {
  const raw = await readFile(file, 'utf8').catch(() => null);
  const events = raw === null ? null : parsePowerLog(raw);
  return events === null ? null : summarizePowerLog(events, now);
}
