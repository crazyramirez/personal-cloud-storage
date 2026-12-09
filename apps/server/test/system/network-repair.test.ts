/**
 * deploy/linux/network/pcloud-network-repair.sh (ADR-0034): la red se repara sola al arrancar si un
 * corte de luz deja vacíos los ficheros de netplan. Se ejecuta el script de verdad dentro de una
 * raíz temporal (PCLOUD_NETWORK_REPAIR_ROOT: sin root, sin cambiar dueños, sin netplan generate).
 * Solo Linux: necesita bash y coreutils de GNU.
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const linuxOnly = { skip: process.platform !== 'linux' ? 'requiere Linux' : false };
const SCRIPT = fileURLToPath(new URL('../../../../deploy/linux/network/pcloud-network-repair.sh', import.meta.url));
const SECRET = 'clave-wifi-que-nunca-sale';
const SEED = `network:\r\n  version: 2\r\n  renderer: NetworkManager\r\n  wifis:\r\n    wlan0:\r\n      dhcp4: true\r\n      regulatory-domain: "ES"\r\n      access-points:\r\n        "MiWifi":\r\n          password: "${SECRET}"\r\n      optional: true\r\n`;
const NM_FILE = `network:\n  version: 2\n  wifis:\n    NM-1234:\n      renderer: NetworkManager\n      match:\n        name: "wlan0"\n      access-points:\n        "MiWifi":\n          auth:\n            password: "${SECRET}"\n`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), 'pcloud-net-'));
  roots.push(root);
  mkdirSync(path.join(root, 'etc/netplan'), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    writeFileSync(path.join(root, name), content, { mode: 0o600 });
  }
  return root;
}

function run(root: string, ...args: string[]): string {
  const result = spawnSync('bash', [SCRIPT, ...args], { env: { ...process.env, PCLOUD_NETWORK_REPAIR_ROOT: root }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout + result.stderr;
}

const netplan = (root: string): string[] => readdirSync(path.join(root, 'etc/netplan')).sort();
const backups = (root: string): string[] => {
  const base = path.join(root, 'var/backups/pcloud-netplan');
  if (!existsSync(base)) return [];
  return readdirSync(base).flatMap((stamp) => readdirSync(path.join(base, stamp))).sort();
};
const log = (root: string): string => {
  const file = path.join(root, 'var/log/pcloud-network-repair.log');
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
};

describe('reparación de la red al arrancar (pcloud-network-repair.sh)', linuxOnly, () => {
  it('el incidente: solo quedan 90-NM-*.yaml vacíos → restaura 50-cloud-init.yaml y aparta los vacíos', () => {
    const root = makeRoot({
      'etc/netplan/90-NM-aaaa.yaml': '',
      'etc/netplan/90-NM-bbbb.yaml': '\0\0\0\n',
      'boot/firmware/network-config': SEED,
    });
    const output = run(root);
    assert.deepEqual(netplan(root), ['50-cloud-init.yaml']);
    const target = path.join(root, 'etc/netplan/50-cloud-init.yaml');
    assert.equal(readFileSync(target, 'utf8'), SEED.replaceAll('\r', ''), 'copia exacta, sin retornos de carro');
    assert.equal(statSync(target).mode & 0o777, 0o600);
    assert.deepEqual(backups(root), ['90-NM-aaaa.yaml', '90-NM-bbbb.yaml']);
    assert.match(log(root), /restaurado .*50-cloud-init\.yaml .*interfaces: wlan0/);
    assert.match(log(root), /apartado 90-NM-aaaa\.yaml/);
    assert.ok(!output.includes(SECRET) && !log(root).includes(SECRET), 'la contraseña del Wi-Fi no sale nunca');
    assert.ok(!output.includes('MiWifi') && !log(root).includes('MiWifi'), 'ni el nombre de la red');
  });

  it('es idempotente: la segunda vez no cambia nada', () => {
    const root = makeRoot({ 'etc/netplan/90-NM-aaaa.yaml': '', 'boot/firmware/network-config': SEED });
    run(root);
    const before = log(root);
    const output = run(root);
    assert.deepEqual(netplan(root), ['50-cloud-init.yaml']);
    assert.equal(log(root), before);
    assert.match(output, /red configurada en netplan: 50-cloud-init\.yaml \(wlan0\)/);
  });

  it('--dry-run solo dice lo que haría', () => {
    const root = makeRoot({ 'etc/netplan/90-NM-aaaa.yaml': '', 'boot/firmware/network-config': SEED });
    const output = run(root, '--dry-run');
    assert.deepEqual(netplan(root), ['90-NM-aaaa.yaml']);
    assert.deepEqual(backups(root), []);
    assert.equal(log(root), '');
    assert.match(output, /DRY-RUN: se apartaría 90-NM-aaaa\.yaml/);
    assert.match(output, /DRY-RUN: se restauraría/);
  });

  it('con un perfil de red bueno no restaura nada (pero aparta los vacíos)', () => {
    const root = makeRoot({ 'etc/netplan/90-NM-aaaa.yaml': NM_FILE, 'etc/netplan/90-NM-bbbb.yaml': '', 'boot/firmware/network-config': SEED });
    const output = run(root);
    assert.deepEqual(netplan(root), ['90-NM-aaaa.yaml']);
    assert.equal(readFileSync(path.join(root, 'etc/netplan/90-NM-aaaa.yaml'), 'utf8'), NM_FILE);
    assert.deepEqual(backups(root), ['90-NM-bbbb.yaml']);
    assert.ok(!output.includes(SECRET));
  });

  it('red configurada fuera de netplan (perfil de NetworkManager): no se toca', () => {
    const root = makeRoot({
      'etc/netplan/90-NM-aaaa.yaml': '',
      'etc/NetworkManager/system-connections/casa.nmconnection': `[connection]\nid=casa\ntype=wifi\n\n[wifi-security]\npsk=${SECRET}\n`,
      'boot/firmware/network-config': SEED,
    });
    const output = run(root);
    assert.deepEqual(netplan(root), []);
    assert.match(output, /fuera de netplan \(NetworkManager: casa\.nmconnection\)/);
    assert.ok(!output.includes(SECRET));
  });

  it('sin configuración de primer arranque: avisa y no inventa nada', () => {
    const root = makeRoot({ 'etc/netplan/90-NM-aaaa.yaml': '' });
    run(root);
    assert.deepEqual(netplan(root), []);
    assert.match(log(root), /AVISO: ningún fichero de netplan define wlan0 ni eth0/);
  });

  it('un 50-cloud-init.yaml que no define red se guarda antes de sustituirlo', () => {
    const root = makeRoot({ 'etc/netplan/50-cloud-init.yaml': 'network:\n  version: 2\n', 'boot/firmware/network-config': SEED });
    run(root);
    assert.deepEqual(netplan(root), ['50-cloud-init.yaml']);
    assert.equal(readFileSync(path.join(root, 'etc/netplan/50-cloud-init.yaml'), 'utf8'), SEED.replaceAll('\r', ''));
    assert.deepEqual(backups(root), ['50-cloud-init.yaml']);
  });

  it('un sistema sin netplan: nada que hacer', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pcloud-net-'));
    roots.push(root);
    assert.match(run(root), /no usa netplan/);
  });
});
