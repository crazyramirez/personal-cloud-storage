import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { mergeEvents, parsePowerLog, readPowerLog, summarizePowerLog, undervoltageAt } from '../../src/system/power-log.ts';
import { ResourceMonitor } from '../../src/system/resources.ts';

const NOW = new Date('2026-12-09T10:00:00.000Z');
const entry = (message: unknown, iso: string): string => JSON.stringify({ __CURSOR: 's=1', __REALTIME_TIMESTAMP: String(Date.parse(iso) * 1000 + 456), MESSAGE: message });

describe('historial de tensión baja (pcloud-power-watch)', () => {
  it('reconoce los avisos del kernel y nada más', () => {
    assert.equal(undervoltageAt(entry('hwmon hwmon1: Undervoltage detected!', '2026-12-08T20:02:11.123Z')), '2026-12-08T20:02:11.123Z');
    assert.equal(undervoltageAt(entry('Under-voltage detected! (0x00050005)', '2026-12-08T20:02:11.000Z')), '2026-12-08T20:02:11.000Z', 'núcleos antiguos');
    assert.equal(undervoltageAt(entry('hwmon hwmon1: Voltage normalised', '2026-12-08T20:02:13.000Z')), null);
    assert.equal(undervoltageAt(entry([...Buffer.from('hwmon hwmon1: Undervoltage detected!')], '2026-12-08T20:02:14.000Z')), '2026-12-08T20:02:14.000Z', 'MESSAGE en bytes');
    assert.equal(undervoltageAt('no es json'), null);
    assert.equal(undervoltageAt(JSON.stringify({ MESSAGE: 'Undervoltage detected!' })), null, 'sin instante no cuenta');
  });

  it('une sin repetir, ordena y olvida lo de hace más de 30 días', () => {
    const saved = ['2026-11-01T00:00:00.000Z', '2026-12-08T20:02:11.123Z'];
    const found = ['2026-12-08T20:02:11.123Z', '2026-12-09T09:00:00.000Z', '2026-12-01T00:00:00.000Z'];
    assert.deepEqual(mergeEvents(saved, found, NOW), ['2026-12-01T00:00:00.000Z', '2026-12-08T20:02:11.123Z', '2026-12-09T09:00:00.000Z']);
  });

  it('resume los últimos 7 días para el panel', () => {
    assert.deepEqual(summarizePowerLog(['2026-11-20T00:00:00.000Z', '2026-12-05T00:00:00.000Z', '2026-12-08T20:02:11.123Z'], NOW), {
      days: 7,
      undervoltageCount: 2,
      lastUndervoltageAt: '2026-12-08T20:02:11.123Z',
    });
    assert.deepEqual(summarizePowerLog(['2026-11-20T00:00:00.000Z'], NOW), { days: 7, undervoltageCount: 0, lastUndervoltageAt: null });
  });

  it('el fichero: válido, vacío, roto o ausente', async () => {
    assert.deepEqual(parsePowerLog('{"undervoltage":["2026-12-08T20:02:11.123Z","basura",3]}'), ['2026-12-08T20:02:11.123Z']);
    assert.deepEqual(parsePowerLog('{"undervoltage":[]}'), []);
    assert.equal(parsePowerLog(''), null, 'un fichero vacío (corte de luz) no se toma por historial');
    assert.equal(parsePowerLog('{"otra":1}'), null);
    const dir = mkdtempSync(path.join(tmpdir(), 'pcloud-power-'));
    try {
      const file = path.join(dir, 'events.json');
      assert.equal(await readPowerLog(file, NOW), null, 'sin instalar');
      writeFileSync(file, '{"undervoltage":["2026-12-08T20:02:11.123Z"]}\n');
      assert.deepEqual(await readPowerLog(file, NOW), { days: 7, undervoltageCount: 1, lastUndervoltageAt: '2026-12-08T20:02:11.123Z' });
      // El panel lo recibe en /system/resources (el monitor usa la hora real: un aviso de hace 1 h).
      writeFileSync(file, `{"undervoltage":["${new Date(Date.now() - 3_600_000).toISOString()}"]}\n`);
      const monitor = new ResourceMonitor({ powerLogFile: file });
      await monitor.sample();
      const snap = await monitor.snapshot();
      assert.equal(snap.powerLog?.undervoltageCount, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
