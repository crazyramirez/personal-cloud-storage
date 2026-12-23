import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { NameIndex, parseIndex, scanInChildProcess, scanTree, SearchIndex, serializeIndex, type IndexData } from '../../src/storage/search-index.ts';
import { searchTokens, searchTree } from '../../src/storage/search.ts';
import { createHarness, type Harness } from '../support/harness.ts';

describe('índice de nombres para la búsqueda (ADR-0029)', () => {
  let h: Harness;

  before(async () => {
    h = await createHarness();
    const d = h.dataRoot;
    await mkdir(path.join(d, 'Fotos', 'Viaje 2026', 'Playa'), { recursive: true });
    await mkdir(path.join(d, 'Documentos', 'Canciones'), { recursive: true });
    await writeFile(path.join(d, 'Fotos', 'viaje-portada.jpg'), 'jpg!');
    await writeFile(path.join(d, 'Fotos', 'Viaje 2026', 'Playa', 'atardecer en la playa.jpg'), 'x');
    await writeFile(path.join(d, 'Documentos', 'Canciones', 'canción de verano.mp3'), 'mp3');
    await writeFile(path.join(d, 'Documentos', 'presupuesto viaje.pdf'), 'pdf');
  });

  after(async () => {
    await h.dispose();
  });

  const find = (index: NameIndex, dir: string[], q: string): string[] | null => index.find(dir, searchTokens(q))?.map((segments) => `/${segments.join('/')}`) ?? null;

  it('recorre todo sin la carpeta interna y se guarda y se lee igual', async () => {
    const data = await scanTree(h.dataRoot, { now: () => new Date('2026-11-24T10:00:00.000Z') });
    assert.equal(data.names.length, 9);
    assert.ok(!data.names.some((name) => name.startsWith('.pcloud')));
    const again = parseIndex(serializeIndex(data));
    assert.deepEqual(again, data);
    assert.equal(parseIndex('{"format":99}'), null, 'otra versión: se ignora');
    assert.equal(parseIndex('no es json'), null);
    assert.equal(parseIndex(JSON.stringify({ format: 1, builtAt: 'x', names: ['a'], parents: [3], kinds: [0] })), null, 'incoherente');
  });

  it('busca en todo el árbol o dentro de una carpeta, sin mayúsculas ni acentos, lo cercano primero', async () => {
    const index = new NameIndex(await scanTree(h.dataRoot));
    assert.deepEqual(find(index, [], 'VIAJE'), ['/Fotos/Viaje 2026', '/Documentos/presupuesto viaje.pdf', '/Fotos/viaje-portada.jpg']);
    assert.deepEqual(find(index, ['Fotos'], 'viaje'), ['/Fotos/Viaje 2026', '/Fotos/viaje-portada.jpg']);
    assert.deepEqual(find(index, [], 'cancion'), ['/Documentos/Canciones', '/Documentos/Canciones/canción de verano.mp3']);
    assert.deepEqual(find(index, [], 'playa atardecer'), ['/Fotos/Viaje 2026/Playa/atardecer en la playa.jpg']);
    assert.deepEqual(find(index, ['Fotos', 'Viaje 2026'], 'viaje'), [], 'la propia carpeta no cuenta');
    assert.equal(find(index, ['No-indexada'], 'x'), null, 'carpeta que no está en el índice');
  });

  it('con índice: no devuelve lo que ya no existe y sí lo creado desde la web después', async () => {
    const index = new NameIndex(await scanTree(h.dataRoot));
    await rm(path.join(h.dataRoot, 'Fotos', 'viaje-portada.jpg'));
    await mkdir(path.join(h.dataRoot, 'Nueva', 'Sub'), { recursive: true });
    await writeFile(path.join(h.dataRoot, 'Nueva', 'Sub', 'viaje nuevo.txt'), 'n');
    // El recorrido en directo no llega a nada (presupuesto 0): solo cuenta el índice + lo añadido.
    const source = { state: 'ready' as const, builtAt: index.builtAt, find: (seg: readonly string[], tok: readonly string[]) => index.find(seg, tok), added: new Set(['/Nueva/Sub/viaje nuevo.txt']) };
    const result = await searchTree(h.dataRoot, '/', 'viaje', { index: source, budgetMs: 0 });
    assert.deepEqual(result.results.map((item) => item.path).sort(), ['/Documentos/presupuesto viaje.pdf', '/Fotos/Viaje 2026', '/Nueva/Sub/viaje nuevo.txt']);
    assert.equal(result.truncated, null, 'el índice cubre todo');
    assert.deepEqual(result.index, { state: 'ready', builtAt: index.builtAt });
    // Una carpeta creada después del índice: se busca en directo.
    const inNew = await searchTree(h.dataRoot, '/Nueva', 'viaje', { index: { ...source, added: new Set() } });
    assert.deepEqual(inNew.results.map((item) => item.path), ['/Nueva/Sub/viaje nuevo.txt']);
    await writeFile(path.join(h.dataRoot, 'Fotos', 'viaje-portada.jpg'), 'jpg!');
  });

  it('un candidato del índice que ahora es un enlace o sale del volumen no se muestra', async () => {
    const data: IndexData = { builtAt: '2026-11-24T10:00:00.000Z', names: ['..', 'viaje.txt'], parents: [-1, 0], kinds: [1, 0] };
    const index = new NameIndex(data);
    const result = await searchTree(h.dataRoot, '/', 'viaje', { index: { state: 'ready', builtAt: data.builtAt, find: (seg, tok) => index.find(seg, tok), added: new Set() }, budgetMs: 0 });
    assert.ok(!result.results.some((item) => item.path.includes('..')));
  });

  it('servicio: genera, guarda en la caché del disco, recarga al arrancar y recuerda lo cambiado', async () => {
    let scans = 0;
    const scanner = async (root: string): Promise<IndexData> => {
      scans += 1;
      return scanTree(root);
    };
    const service = new SearchIndex({ gate: h.gate, scanner, startDelayMs: 0, settleMs: 60_000 });
    assert.equal(service.state, 'none');
    await service.tick();
    assert.equal(scans, 1);
    assert.equal(service.state, 'ready');
    const saved = await readFile(path.join(h.root, '.pcloud', 'cache', 'search', 'index-v1.json'), 'utf8');
    assert.ok(parseIndex(saved) !== null, 'guardado en .pcloud/cache del disco de datos');

    // Otro arranque: carga lo guardado y no vuelve a recorrer (es reciente).
    let again = 0;
    const second = new SearchIndex({ gate: h.gate, scanner: async () => (again++, scanTree(h.dataRoot)) });
    await second.tick();
    assert.equal(again, 0);
    assert.equal(second.state, 'ready');

    // Cambios desde la web: se recuerdan hasta el siguiente recorrido.
    second.touched(['/Fotos/nueva.jpg', '../fuera']);
    assert.deepEqual([...second.added], ['/Fotos/nueva.jpg']);
    await second.rebuild();
    assert.equal(again, 1);
    assert.deepEqual([...second.added], []);
    second.stop();
    service.stop();
  });

  it('servicio: sin disco no recorre ni guarda nada; si el disco cambia durante el recorrido, se descarta', async () => {
    let scans = 0;
    const service = new SearchIndex({
      gate: h.gate,
      scanner: async (root) => {
        scans += 1;
        h.gate.disconnect(); // el disco desaparece a mitad
        return scanTree(root);
      },
    });
    h.gate.disconnect();
    await service.tick();
    assert.equal(scans, 0, 'sin disco no se intenta');
    h.gate.reconnect();
    await rm(path.join(h.root, '.pcloud', 'cache', 'search'), { recursive: true, force: true });
    await service.rebuild();
    assert.equal(scans, 1);
    assert.equal(service.state, 'none', 'resultado descartado');
    h.gate.reconnect();
    service.stop();
  });

  it('renombrar o mover desde la web: el índice lo traslada al instante, sin recorrer', async () => {
    let scans = 0;
    const service = new SearchIndex({ gate: h.gate, scanner: async (root) => (scans++, scanTree(root)), settleMs: 0, minGapMs: 0 });
    await service.rebuild();
    scans = 0;
    service.relocated('/Fotos', '/Álbum');
    service.relocated('/Álbum/Viaje 2026', '/Archivo/Viaje 2026');
    const paths = (dir: string[], q: string): string[] => (service.find(dir, searchTokens(q)) ?? []).map((s) => '/' + s.join('/'));
    assert.deepEqual(paths([], 'playa'), ['/Archivo/Viaje 2026/Playa', '/Archivo/Viaje 2026/Playa/atardecer en la playa.jpg']);
    assert.deepEqual(paths(['Álbum'], 'viaje'), ['/Álbum/viaje-portada.jpg'], 'buscar en la carpeta con su nombre nuevo');
    assert.deepEqual(paths(['Archivo'], 'atardecer'), ['/Archivo/Viaje 2026/Playa/atardecer en la playa.jpg']);
    assert.equal(scans, 0, 'sin recorrer el disco');
    service.stop();
  });

  it('renombrar traslada también lo creado después del índice, y un archivo renombrado se encuentra', async () => {
    const service = new SearchIndex({ gate: h.gate, scanner: async (root) => scanTree(root) });
    await service.rebuild();
    service.touched(['/Nueva', '/Nueva/Sub/apuntes.txt']); // creada desde la web
    service.relocated('/Nueva', '/Trabajo');
    service.relocated('/Documentos/presupuesto viaje.pdf', '/Documentos/factura.pdf');
    assert.deepEqual([...service.added].sort(), ['/Documentos/factura.pdf', '/Trabajo', '/Trabajo/Sub/apuntes.txt']);
    service.stop();
  });

  it('miles de renombrados no hacen lenta la búsqueda (cada uno cuesta lo mismo que sin ellos)', async () => {
    const names = ['origen', 'destino'];
    const parents = [-1, -1];
    const kinds = [1, 1];
    for (let i = 0; i < 60_000; i++) {
      names.push(i < 2_000 ? `carpeta ${i}` : `img_${i}.jpg`);
      parents.push(i < 2_000 ? 0 : 2 + (i % 2_000));
      kinds.push(i < 2_000 ? 1 : 0);
    }
    const service = new SearchIndex({ gate: h.gate, scanner: async () => ({ builtAt: new Date().toISOString(), names, parents, kinds }) });
    await service.rebuild();
    for (let i = 0; i < 2_000; i++) service.relocated(`/origen/carpeta ${i}`, `/destino/carpeta ${i}`);
    const started = performance.now();
    const found = service.find(['destino'], searchTokens('img')) ?? [];
    assert.equal(found.length, 20_000, 'tope de coincidencias');
    assert.equal(service.find(['origen'], searchTokens('img'))?.length, 0);
    assert.ok(performance.now() - started < 1_500, `tardó ${Math.round(performance.now() - started)} ms`);
    service.stop();
  });

  it('una carpeta que el índice situaría dentro de sí misma no lo bloquea: se vuelve a recorrer', async () => {
    const index = new NameIndex({ builtAt: '2026-11-24T10:00:00.000Z', names: ['A', 'B'], parents: [-1, 0], kinds: [1, 1] });
    // En el disco B ya no estaba dentro de A (se movió por otro lado) y A se mueve dentro de B.
    assert.equal(index.relocate(['A'], ['A', 'B', 'A']), 'stale');
    assert.deepEqual(find(index, [], 'b'), ['/A/B']);
    assert.equal(index.relocate(['No está'], ['X']), 'unknown');
  });

  it('diario de la carpeta de red: lo nuevo y lo renombrado entran al momento, sin recorrer el disco', async () => {
    let scans = 0;
    const since: string[] = [];
    let complete = true;
    const service = new SearchIndex({
      gate: h.gate,
      scanner: async (root) => (scans++, scanTree(root)),
      settleMs: 0,
      minGapMs: 0,
      changes: (from) => {
        since.push(from);
        if (since.length > 1) return { changes: [], complete };
        return {
          changes: [
            { path: '/DEV_Backup_Studio/PC/nuevo viaje.txt', at: '2098-01-01T00:00:00.000Z' },
            { path: '/Álbumes', from: '/Fotos', at: '2099-01-01T00:00:00.000Z' },
          ],
          complete,
        };
      },
      startDelayMs: 3_600_000,
    });
    service.pollChanges();
    assert.deepEqual(since, [], 'sin índice no se lee el diario: se leerá desde su hora');
    await service.rebuild();
    scans = 0;
    service.pollChanges();
    assert.ok(service.added.has('/DEV_Backup_Studio/PC/nuevo viaje.txt'));
    assert.deepEqual(service.find(['Álbumes'], searchTokens('atardecer'))?.length, 1, 'la carpeta renombrada por la red conserva su contenido');
    assert.equal(since[0], service.builtAt, 'desde que se empezó el índice');
    service.pollChanges();
    assert.equal(since[1], '2099-01-01T00:00:00.000Z', 'después, desde lo último leído');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(scans, 0, 'usar la carpeta de red no obliga a recorrer el disco');
    complete = false; // hubo más cambios de los que se guardan
    service.pollChanges();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(scans, 1);
    // Lo creado desde la web no obliga a recorrer; copiar o restaurar una carpeta, sí.
    const web = new SearchIndex({ gate: h.gate, scanner: async (root) => (scans++, scanTree(root)), settleMs: 0, minGapMs: 0, startDelayMs: 3_600_000 });
    await web.rebuild();
    scans = 0;
    web.touched(['/Fotos/subida.jpg']);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(scans, 0);
    web.touched(['/Copia de Fotos'], { rescan: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(scans, 1);
    service.stop();
    web.stop();
  });

  it('entre recorridos pasa un tiempo proporcional a lo que tardan, también con cambios continuos o fallos', async () => {
    let now = Date.parse('2026-12-01T00:00:00Z');
    const MIN = 60_000;
    const starts: number[] = [];
    let fail = false;
    const service = new SearchIndex({
      gate: h.gate,
      now: () => now,
      scanner: async (root) => {
        starts.push(now);
        now += 6 * MIN; // el recorrido dura 6 minutos
        if (fail) throw new Error('fallo');
        return scanTree(root, { now: () => new Date(now - 6 * MIN) });
      },
    });
    const hours = async (count: number): Promise<number> => {
      starts.length = 0;
      for (const until = now + count * 60 * MIN; now < until; now += 5 * MIN) {
        service.touched(['/x'], { rescan: true });
        await service.tick();
      }
      return starts.length;
    };
    await service.tick();
    assert.ok((await hours(24)) <= 4, 'con 6 min por recorrido, no más de uno cada 6 h');
    fail = true;
    assert.ok((await hours(48)) <= 5, 'si falla, cada vez espera más');
    service.stop();
  });

  it('al cargar el índice guardado se renueva si hubo cambios desde la web que solo estaban en memoria', async () => {
    const first = new SearchIndex({ gate: h.gate, scanner: async (root) => scanTree(root) });
    await first.rebuild();
    first.stop();
    let scans = 0;
    const asked: string[] = [];
    const second = new SearchIndex({ gate: h.gate, scanner: async (root) => (scans++, scanTree(root)), webChangedSince: (since) => (asked.push(since), true) });
    await second.tick();
    assert.deepEqual(asked, [first.builtAt]);
    assert.equal(scans, 1);
    second.stop();
  });

  it('el proceso aparte de verdad: recorre y devuelve el mismo índice', async () => {
    const data = await scanInChildProcess(h.dataRoot, new AbortController().signal);
    const direct = await scanTree(h.dataRoot);
    assert.deepEqual([...data.names].sort(), [...direct.names].sort());
  });
});
