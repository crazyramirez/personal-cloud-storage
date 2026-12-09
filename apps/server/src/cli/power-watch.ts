/**
 * pcloud-power-watch (ADR-0034): busca en el registro del sistema los avisos de tensión baja del
 * kernel («Undervoltage detected!») de los últimos días, también los de arranques anteriores, y
 * los guarda en /var/lib/pcloud/power-watch/events.json para el panel (system/power-log.ts).
 *
 *   node apps/server/src/cli/power-watch.ts [--file /var/lib/pcloud/power-watch/events.json]
 *
 * Lo lanza cada 10 min pcloud-power-watch.timer, como pcloud con el grupo systemd-journal: así el
 * servidor web no necesita leer el diario. Solo lee el diario y escribe ese fichero (disco del
 * sistema), y solo si hay avisos nuevos: no gasta la tarjeta. Nunca toca el disco de datos.
 */

import { spawn } from 'node:child_process';
import { open, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { KEEP_DAYS, mergeEvents, parsePowerLog, POWER_LOG_FILE, summarizePowerLog, undervoltageAt } from '../system/power-log.ts';
import { reportCliError } from './common.ts';

/** Escribe y vacía a disco antes de renombrar: un corte de luz no deja el fichero vacío. */
async function writeDurable(file: string, content: string): Promise<void> {
  const temp = `${file}.nuevo`;
  const handle = await open(temp, 'w', 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, file);
  const dir = await open(path.dirname(file), 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}

interface JournalRead {
  readonly code: number;
  /** Avisos de tensión baja encontrados (instantes ISO). */
  readonly found: string[];
  readonly errors: string[];
}

function readJournal(args: string[]): Promise<JournalRead> {
  const journal = spawn('journalctl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const found: string[] = [];
  const errors: string[] = [];
  createInterface({ input: journal.stdout }).on('line', (line) => {
    const at = line.includes('oltage') ? undervoltageAt(line) : null;
    if (at !== null) found.push(at);
  });
  createInterface({ input: journal.stderr }).on('line', (line) => {
    if (line.trim() !== '') errors.push(line);
  });
  return new Promise((resolve) => {
    journal.once('error', (error) => resolve({ code: 1, found, errors: [...errors, `no se pudo ejecutar: ${error.message}`] }));
    journal.once('close', (exit) => resolve({ code: exit ?? 1, found, errors }));
  });
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { file: { type: 'string', default: POWER_LOG_FILE } }, strict: true });
  const file = values.file;
  const now = new Date();
  const raw = await readFile(file, 'utf8').catch(() => null);
  const parsed = raw === null ? null : parsePowerLog(raw);
  const saved = parsed ?? [];

  // Solo mensajes del kernel (de todos los arranques: -k se limitaría al actual) desde hace
  // KEEP_DAYS días. --grep filtra en journalctl (patrón en minúsculas = sin distinguir mayúsculas);
  // si este journalctl no lo admite, se lee todo y se filtra aquí. Sin --quiet: si no pudiera leer
  // el diario del sistema (permisos), lo diría y quedaría en el registro de este servicio.
  const since = Math.floor(now.getTime() / 1000) - KEEP_DAYS * 24 * 60 * 60;
  const args = ['--output=json', '--output-fields=MESSAGE', '--no-pager', `--since=@${since}`, '_TRANSPORT=kernel'];
  let result = await readJournal([...args, '--grep=under-?voltage detected']);
  // Con --grep, no encontrar nada puede terminar con código 1 pero sin mensaje de error.
  if (result.code !== 0 && result.errors.length > 0) {
    console.error(`journalctl --grep no ha funcionado (${result.errors[0]}): se filtra aquí`);
    result = await readJournal(args);
    if (result.code !== 0) {
      for (const line of result.errors) console.error(`journalctl: ${line}`);
      return 1;
    }
  }
  for (const line of result.errors) console.error(`journalctl: ${line}`);

  const events = mergeEvents(saved, result.found, now);
  // Sin fichero (primera vez) o ilegible, se escribe aunque esté vacío: así el panel sabe que se vigila.
  if (parsed === null || JSON.stringify(events) !== JSON.stringify(saved)) {
    await writeDurable(file, `${JSON.stringify({ undervoltage: events })}\n`);
  }
  const summary = summarizePowerLog(events, now);
  console.log(
    summary.undervoltageCount === 0
      ? `Sin avisos de tensión baja en los últimos ${summary.days} días`
      : `Tensión baja: ${summary.undervoltageCount} avisos en los últimos ${summary.days} días; el último, ${summary.lastUndervoltageAt}`,
  );
  return 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => process.exit(reportCliError(error)),
);
