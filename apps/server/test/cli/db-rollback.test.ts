import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { openDatabase } from '../../src/db/database.ts';
import { MIGRATIONS } from '../../src/db/migrations.ts';
import { rollbackDatabase, schemaVersion } from '../../src/cli/db-rollback.ts';

const NEWEST = Math.max(...MIGRATIONS.map((migration) => migration.version));
const OLD = MIGRATIONS.filter((migration) => migration.version < NEWEST);

describe('cli/db-rollback: volver a una release anterior tras una migración', () => {
  let base: string;
  let database: string;
  let snapshots: string;
  let release: string;

  let output: string[];
  const run = (execute: boolean): Promise<number> => rollbackDatabase({ stateDir: base, release, execute, log: (line) => void output.push(line) });

  beforeEach(async () => {
    output = [];
    base = await mkdtemp(path.join(os.tmpdir(), 'pcloud-dbrb-'));
    database = path.join(base, 'database', 'pcloud.sqlite');
    snapshots = path.join(base, 'snapshots-db');
    release = path.join(base, 'pcloud-20260101T000000Z');
    await mkdir(path.join(release, 'apps/server/src/db'), { recursive: true });
    await writeFile(path.join(release, 'apps/server/src/db/migrations.ts'), `export const MIGRATIONS = ${JSON.stringify(OLD)};\n`);
    const old = await openDatabase(database, { migrations: OLD, snapshotDir: snapshots });
    old.exec("INSERT INTO users (username, password_hash, role, created_at) VALUES ('ana', 'x', 'owner', '2026-01-01T00:00:00.000Z')");
    old.close();
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  it('si la release anterior ya admite la base, no toca nada', async () => {
    assert.equal(await run(true), 0, output.join('\n'));
    assert.ok(!(await readdir(path.dirname(database))).some((name) => name.includes('posterior')));
    assert.equal(schemaVersion(database), NEWEST - 1);
  });

  it('restaura la copia de antes de migrar, aparta la posterior y la release anterior vuelve a abrirla', async () => {
    const upgraded = await openDatabase(database, { snapshotDir: snapshots });
    upgraded.exec("INSERT INTO users (username, password_hash, role, created_at) VALUES ('luis', 'x', 'user', '2026-01-02T00:00:00.000Z')");
    upgraded.close();
    await assert.rejects(openDatabase(database, { migrations: OLD }), /versión más nueva/);

    assert.equal(await run(false), 3);
    assert.equal(schemaVersion(database), NEWEST, 'sin --execute no cambia nada');

    assert.equal(await run(true), 0, output.join('\n'));
    const files = (await readdir(path.dirname(database))).sort();
    assert.equal(files.length, 2);
    assert.match(files[1] as string, /^pcloud\.sqlite\.posterior-\d{8}T\d{6}Z$/);
    assert.equal(schemaVersion(path.join(path.dirname(database), files[1] as string)), NEWEST);
    const again = await openDatabase(database, { migrations: OLD });
    assert.deepEqual(again.prepare('SELECT username FROM users').all().map((row) => row['username']), ['ana']);
    again.close();
  });

  it('con el servidor en marcha o sin copia, no cambia nada', async () => {
    const live = await openDatabase(database, { snapshotDir: snapshots });
    live.prepare('SELECT 1 FROM users').get();
    await assert.rejects(run(true), /está en uso/);
    assert.equal(schemaVersion(database), NEWEST);
    assert.ok(!(await readdir(path.dirname(database))).some((name) => name.includes('restaurando')), 'sin restos');
    live.close();
    await rm(snapshots, { recursive: true });
    assert.equal(await run(true), 1);
    assert.match(output.join('\n'), /no hay ninguna copia/);
    assert.equal(schemaVersion(database), NEWEST);
  });
});
