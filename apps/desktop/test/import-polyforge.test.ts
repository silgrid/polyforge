// carries: apps/desktop/src/main/import-polyforge.ts
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEV_PRODUCT_NAME } from '../scripts/client-identity.mjs';
import { DEV_CLIENT_NAME, IMPORT_MARKER, importFromPolyforge, importOffer, skipImport } from '../src/main/import-polyforge.ts';

type Ctx = { after(fn: () => void): void };

function pair(t: Ctx) {
  const appData = mkdtempSync(join(tmpdir(), 'pf-import-'));
  t.after(() => rmSync(appData, { recursive: true, force: true }));
  const userData = join(appData, DEV_PRODUCT_NAME);
  const source = join(appData, 'Polyforge');
  mkdirSync(userData, { mode: 0o700 });
  return { appData, userData, source };
}

function seed(source: string) {
  mkdirSync(join(source, 'ssh'), { recursive: true, mode: 0o700 });
  mkdirSync(join(source, 'remote-workstation-keys'), { recursive: true, mode: 0o700 });
  writeFileSync(join(source, 'remote-workstations.json'), '{"schema":1,"workstations":[{"id":"r-0123456789abcdef","name":"a","origin":"https://a.example"}]}\n', { mode: 0o600 });
  writeFileSync(join(source, 'remote-workstation-keys', 'r-0123456789abcdef'), Buffer.concat([Buffer.from([0]), Buffer.from('secret-key')]), { mode: 0o600 });
  writeFileSync(join(source, 'ssh', 'id_ed25519'), 'PRIVATE\n', { mode: 0o600 });
  writeFileSync(join(source, 'ssh', 'known_hosts'), 'box ssh-ed25519 AAAA\n', { mode: 0o600 });
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const name of readdirSync(join(dir, rel)).sort()) {
      const next = rel ? `${rel}/${name}` : name;
      const st = statSync(join(dir, next));
      if (st.isDirectory()) { out[`${next}/`] = (st.mode & 0o777).toString(8); walk(next); }
      else out[next] = `${(st.mode & 0o777).toString(8)}:${st.mtimeMs}:${readFileSync(join(dir, next)).toString('base64')}`;
    }
  };
  walk('');
  return out;
}

test('the dev client name matches the identity that names its userData directory', () => {
  assert.equal(DEV_CLIENT_NAME, DEV_PRODUCT_NAME);
});

test('a dev start with source data offers once, copies the whitelist and leaves the source unchanged', async t => {
  const p = pair(t); seed(p.source);
  const before = snapshot(p.source);
  assert.deepEqual(await importOffer({ ...p, appName: DEV_PRODUCT_NAME }),
    { available: true, source: p.source, hosts: 1 });
  const copied = await importFromPolyforge({ appData: p.appData, userData: p.userData });
  assert.deepEqual(copied, { ok: true, hosts: 1, copied: [
    'remote-workstations.json', 'remote-workstation-keys/r-0123456789abcdef', 'ssh/id_ed25519', 'ssh/known_hosts'] });
  assert.deepEqual(snapshot(p.source), before);
  assert.equal(readFileSync(join(p.userData, 'remote-workstations.json'), 'utf8'), readFileSync(join(p.source, 'remote-workstations.json'), 'utf8'));
  assert.equal(readFileSync(join(p.userData, 'ssh', 'known_hosts'), 'utf8'), 'box ssh-ed25519 AAAA\n');
  assert.equal(statSync(join(p.userData, 'ssh')).mode & 0o777, 0o700);
  assert.equal(statSync(join(p.userData, 'ssh', 'known_hosts')).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(join(p.userData, IMPORT_MARKER), 'utf8')).choice, 'imported');
  assert.deepEqual(await importOffer({ ...p, appName: DEV_PRODUCT_NAME }), { available: false });
});

test('the offer needs source data, the dev client and an empty target', async t => {
  const empty = pair(t);
  assert.deepEqual(await importOffer({ ...empty, appName: DEV_PRODUCT_NAME }), { available: false });
  const release = pair(t); seed(release.source);
  assert.deepEqual(await importOffer({ ...release, appName: 'Polyforge' }), { available: false });
  const occupied = pair(t); seed(occupied.source);
  writeFileSync(join(occupied.userData, 'remote-workstations.json'), '{}\n', { mode: 0o600 });
  assert.deepEqual(await importOffer({ ...occupied, appName: DEV_PRODUCT_NAME }), { available: false });
  assert.equal(readdirSync(occupied.userData).includes(IMPORT_MARKER), false);
});

test('skip writes the marker without touching the source or copying files', async t => {
  const p = pair(t); seed(p.source);
  const before = snapshot(p.source);
  await skipImport(p.userData);
  assert.deepEqual(readdirSync(p.userData), [IMPORT_MARKER]);
  assert.equal(JSON.parse(readFileSync(join(p.userData, IMPORT_MARKER), 'utf8')).choice, 'skipped');
  assert.deepEqual(snapshot(p.source), before);
  assert.deepEqual(await importOffer({ ...p, appName: DEV_PRODUCT_NAME }), { available: false });
});

test('a failed copy leaves the target as it was, writes no marker and keeps the source unchanged', async t => {
  const p = pair(t); seed(p.source);
  rmSync(join(p.source, 'remote-workstations.json'));
  mkdirSync(join(p.source, 'remote-workstations.json'));
  writeFileSync(join(p.userData, 'unrelated'), 'keep\n', { mode: 0o600 });
  const before = snapshot(p.source);
  const result = await importFromPolyforge({ appData: p.appData, userData: p.userData });
  assert.equal(result.ok, false);
  assert.deepEqual(snapshot(p.source), before);
  assert.deepEqual(readdirSync(p.userData).sort(), ['unrelated']);
});
