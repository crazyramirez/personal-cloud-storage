/**
 * Deja la base de datos lista para una release ANTERIOR, deshaciendo la migración que hizo la nueva.
 *
 *   node apps/server/src/cli/db-rollback.ts --release /opt/pcloud/releases/<anterior>
 *        [--config /etc/pcloud/config.yaml] [--execute]
 *
 * Una release no abre una base de datos de esquema más nuevo que el suyo. Antes de cada migración se
 * guarda una copia en `snapshots-db/` (db/database.ts); aquí se vuelve a esa copia y la base nueva se
 * aparta al lado (`….posterior-<fecha>`), nunca se borra.
 *
 * El servidor tiene que estar PARADO. Lo usa pcloud-deploy-release.sh como usuario pcloud, con el
 * código de la release nueva. Sin --execute solo dice qué haría.
 *
 * Salida 0: la release puede abrir la base (tal cual o restaurada). Salida 3: hace falta restaurar y
 * no se ha pedido --execute. Salida 1: no hay copia que sirva.
 */

import { existsSync } from 'node:fs';
import { copyFile, link, open, readdir, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadConfig } from '../config/config.ts';
import { syncDirectory } from '../fs/durability.ts';
import { EXIT_NOT_ELIGIBLE, EXIT_USAGE, reportCliError } from './common.ts';

const SNAPSHOT = /^antes-de-migrar-v(\d+)-(\d{8}T\d{6}Z)\.sqlite$/;

/** Esquema aplicado en una base de datos (0 si está vacía). */
export function schemaVersion(file: string): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
    if (table === undefined) return 0;
    return Number(db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get()?.['v'] ?? 0);
  } finally {
    db.close();
  }
}

/** La copia más reciente que puede abrir una release cuyo esquema llega hasta `supported`. */
export async function findSnapshot(snapshotDir: string, supported: number): Promise<{ file: string; version: number; stamp: string } | null> {
  const found = (await readdir(snapshotDir).catch(() => [] as string[]))
    .flatMap((name) => {
      const match = SNAPSHOT.exec(name);
      return match === null ? [] : [{ file: path.join(snapshotDir, name), version: Number(match[1]), stamp: match[2] as string }];
    })
    .filter((item) => item.version <= supported)
    .sort((a, b) => b.version - a.version || (a.stamp < b.stamp ? 1 : -1));
  return found[0] ?? null;
}

/** Cambia la base por la copia. Devuelve dónde queda la base apartada. */
export async function restoreSnapshot(database: string, snapshot: string, now: Date): Promise<string> {
  const check = new DatabaseSync(snapshot, { readOnly: true });
  try {
    if (check.prepare('PRAGMA quick_check').get()?.['quick_check'] !== 'ok') throw new Error(`La copia ${path.basename(snapshot)} está dañada`);
  } finally {
    check.close();
  }
  // Primero la copia completa al lado: hasta el último rename, la base actual sigue en su sitio.
  const temp = `${database}.restaurando`;
  await copyFile(snapshot, temp);
  const written = await open(temp, 'r+');
  try {
    await written.sync();
  } finally {
    await written.close();
  }
  // El WAL pertenece a la base que se aparta: se vuelca en ella y desaparece. Con otra conexión
  // abierta no se puede: el servidor sigue en marcha y no se toca nada.
  const current = new DatabaseSync(database);
  try {
    current.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE;');
  } catch (error) {
    await unlink(temp);
    throw new Error('La base de datos está en uso: hay que parar el servidor antes', { cause: error });
  } finally {
    current.close();
  }
  const aside = `${database}.posterior-${now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
  // Segundo nombre para la base actual y, encima del suyo, la copia: en ningún momento falta la base
  // (sin ella, un arranque tras un corte crearía una vacía).
  await link(database, aside);
  await rename(temp, database);
  await syncDirectory(path.dirname(database));
  return aside;
}

export interface RollbackRequest {
  readonly stateDir: string;
  /** Carpeta de la release a la que se vuelve. */
  readonly release: string;
  readonly execute: boolean;
  readonly log: (line: string) => void;
}

/** Devuelve el código de salida descrito arriba. */
export async function rollbackDatabase(request: RollbackRequest): Promise<number> {
  const database = path.join(request.stateDir, 'database', 'pcloud.sqlite');
  const snapshots = path.join(request.stateDir, 'snapshots-db');
  if (!existsSync(database)) return 0;
  const migrationsFile = path.join(path.resolve(request.release), 'apps/server/src/db/migrations.ts');
  const { MIGRATIONS } = (await import(pathToFileURL(migrationsFile).href)) as { MIGRATIONS: ReadonlyArray<{ version: number }> };
  const supported = Math.max(0, ...MIGRATIONS.map((migration) => migration.version));
  const version = schemaVersion(database);
  if (version <= supported) {
    request.log(`La base de datos (esquema ${version}) sirve para esa release`);
    return 0;
  }
  const snapshot = await findSnapshot(snapshots, supported);
  if (snapshot === null) {
    request.log(`La base de datos es de esquema ${version}, esa release admite hasta ${supported} y no hay ninguna copia anterior en ${snapshots}`);
    return 1;
  }
  request.log(`La base de datos es de esquema ${version} y esa release admite hasta ${supported}: hay que volver a la copia de ${snapshot.stamp}`);
  request.log('Lo que haya cambiado después en cuentas, enlaces, favoritos y ajustes no estará (los archivos no cambian)');
  if (!request.execute) return EXIT_NOT_ELIGIBLE;
  const aside = await restoreSnapshot(database, snapshot.file, new Date());
  request.log(`Restaurada. La base posterior se conserva en ${aside}`);
  return 0;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      config: { type: 'string', short: 'c', default: '/etc/pcloud/config.yaml' },
      release: { type: 'string' },
      execute: { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (values.release === undefined) {
    console.error('Falta --release: carpeta de la release a la que se vuelve');
    return EXIT_USAGE;
  }
  const config = await loadConfig(values.config);
  return rollbackDatabase({
    stateDir: config.paths.stateDir,
    release: values.release,
    execute: values.execute,
    log: (line) => console.log(line),
  });
}

if (import.meta.main) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.exitCode = reportCliError(error);
    },
  );
}
