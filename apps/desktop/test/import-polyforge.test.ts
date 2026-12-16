// carries: apps/desktop/src/main/import-polyforge.ts
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEV_PRODUCT_NAME } from '../scripts/client-identity.mjs';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';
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
    'remote-workstation-keys/r-0123456789abcdef', 'ssh/id_ed25519', 'ssh/known_hosts', 'remote-workstations.json'] });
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

function marker(userData: string, choice: string) {
  mkdirSync(userData, { recursive: true, mode: 0o700 });
  writeFileSync(join(userData, IMPORT_MARKER),
    `${JSON.stringify({ schema: 1, source: 'Polyforge', choice, at: '2026-12-16T00:00:00.000Z' })}\n`, { mode: 0o600 });
}
function seedTwoHosts(source: string) {
  mkdirSync(join(source, 'ssh'), { recursive: true, mode: 0o700 });
  mkdirSync(join(source, 'remote-workstation-keys'), { recursive: true, mode: 0o700 });
  writeFileSync(join(source, 'remote-workstations.json'), JSON.stringify({ schema: 1, workstations: [
    { id: 'r-0123456789abcdef', name: 'a', origin: 'https://a.example' },
    { id: 'r-fedcba9876543210', name: 'b', origin: 'https://b.example' },
  ] }) + '\n', { mode: 0o600 });
  for (const id of ['r-0123456789abcdef', 'r-fedcba9876543210']) {
    writeFileSync(join(source, 'remote-workstation-keys', id), Buffer.concat([Buffer.from([0]), Buffer.from(`key-${id}`)]), { mode: 0o600 });
  }
  writeFileSync(join(source, 'ssh', 'id_ed25519'), 'PRIVATE\n', { mode: 0o600 });
  writeFileSync(join(source, 'ssh', 'known_hosts'), 'box ssh-ed25519 AAAA\n', { mode: 0o600 });
}
test('run refuses an unavailable offer and writes nothing', async t => {
  for (const label of ['imported', 'skipped'] as const) {
    const p = pair(t); seed(p.source); marker(p.userData, label);
    const before = snapshot(p.userData);
    assert.equal((await importFromPolyforge({ appData: p.appData, userData: p.userData })).ok, false, label);
    assert.deepEqual(snapshot(p.userData), before, label);
  }
  const occupied = pair(t); seed(occupied.source);
  mkdirSync(join(occupied.userData, 'ssh'), { mode: 0o700 });
  writeFileSync(join(occupied.userData, 'ssh', 'id_ed25519'), 'DEV OWN\n', { mode: 0o600 });
  const occupiedBefore = snapshot(occupied.userData);
  assert.deepEqual(await importOffer({ ...occupied, appName: DEV_PRODUCT_NAME }), { available: false });
  assert.equal((await importFromPolyforge({ appData: occupied.appData, userData: occupied.userData })).ok, false);
  assert.deepEqual(snapshot(occupied.userData), occupiedBefore);
  const missing = pair(t);
  assert.equal((await importFromPolyforge({ appData: missing.appData, userData: missing.userData })).ok, false);
  assert.deepEqual(readdirSync(missing.userData), []);
  // A target outside the dev userData directory is refused before any write.
  const wrongDir = pair(t); seed(wrongDir.source);
  const other = join(wrongDir.appData, 'elsewhere');
  mkdirSync(other, { mode: 0o700 });
  assert.equal((await importFromPolyforge({ appData: wrongDir.appData, userData: other })).ok, false);
  assert.deepEqual(readdirSync(other), []);
});
test('an interrupted import stays offered, resumes missing files, copies the list last and counts target hosts', async t => {
  const p = pair(t); seedTwoHosts(p.source);
  marker(p.userData, 'importing');
  mkdirSync(join(p.userData, 'ssh'), { mode: 0o700 });
  // A partial copy from the interrupted attempt: this file must stay as it was, not be overwritten.
  writeFileSync(join(p.userData, 'ssh', 'known_hosts'), 'PARTIAL\n', { mode: 0o600 });
  assert.deepEqual(await importOffer({ ...p, appName: DEV_PRODUCT_NAME }), { available: true, source: p.source, hosts: 2 });
  const result = await importFromPolyforge({ appData: p.appData, userData: p.userData });
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.hosts, 2);
  assert.deepEqual(result.copied, [
    'remote-workstation-keys/r-0123456789abcdef', 'remote-workstation-keys/r-fedcba9876543210',
    'ssh/id_ed25519', 'remote-workstations.json']);
  assert.equal(readFileSync(join(p.userData, 'ssh', 'known_hosts'), 'utf8'), 'PARTIAL\n');
  assert.equal(JSON.parse(readFileSync(join(p.userData, IMPORT_MARKER), 'utf8')).choice, 'imported');
  assert.deepEqual(await importOffer({ ...p, appName: DEV_PRODUCT_NAME }), { available: false });
});
test('host count comes from the target list even when the list was skipped', async t => {
  const p = pair(t); seedTwoHosts(p.source);
  marker(p.userData, 'importing');
  // The target already has a list with one host; resume skips it and reports that host count, not the source's two.
  writeFileSync(join(p.userData, 'remote-workstations.json'),
    '{"schema":1,"workstations":[{"id":"r-0123456789abcdef","name":"only","origin":"https://a.example"}]}\n', { mode: 0o600 });
  const result = await importFromPolyforge({ appData: p.appData, userData: p.userData });
  assert.ok(result.ok);
  assert.equal(result.hosts, 1);
  assert.equal(result.copied.includes('remote-workstations.json'), false);
  // A source with SSH files only has no host list: the count is zero, not an error.
  const sshOnly = pair(t);
  mkdirSync(join(sshOnly.source, 'ssh'), { recursive: true, mode: 0o700 });
  writeFileSync(join(sshOnly.source, 'ssh', 'known_hosts'), 'box ssh-ed25519 AAAA\n', { mode: 0o600 });
  const count0 = await importFromPolyforge({ appData: sshOnly.appData, userData: sshOnly.userData });
  assert.ok(count0.ok);
  assert.equal(count0.hosts, 0);
});
test('a failed resumed import keeps the importing marker and partial files, and a retry completes', async t => {
  const p = pair(t); seedTwoHosts(p.source);
  marker(p.userData, 'importing');
  mkdirSync(join(p.userData, 'ssh'), { mode: 0o700 });
  writeFileSync(join(p.userData, 'ssh', 'id_ed25519'), 'PARTIAL\n', { mode: 0o600 });
  rmSync(join(p.source, 'remote-workstations.json'));
  mkdirSync(join(p.source, 'remote-workstations.json'));
  const failed = await importFromPolyforge({ appData: p.appData, userData: p.userData });
  assert.equal(failed.ok, false);
  assert.equal(JSON.parse(readFileSync(join(p.userData, IMPORT_MARKER), 'utf8')).choice, 'importing');
  assert.equal(readFileSync(join(p.userData, 'ssh', 'id_ed25519'), 'utf8'), 'PARTIAL\n');
  assert.equal(readdirSync(p.userData).includes('remote-workstation-keys'), false);
  assert.equal(readdirSync(join(p.userData, 'ssh')).includes('known_hosts'), false);
  // Once the source is readable again the same importing marker lets the run finish.
  rmSync(join(p.source, 'remote-workstations.json'), { recursive: true });
  writeFileSync(join(p.source, 'remote-workstations.json'),
    '{"schema":1,"workstations":[{"id":"r-0123456789abcdef","name":"a","origin":"https://a.example"}]}\n', { mode: 0o600 });
  const retried = await importFromPolyforge({ appData: p.appData, userData: p.userData });
  assert.ok(retried.ok);
  assert.equal(retried.hosts, 1);
  assert.equal(JSON.parse(readFileSync(join(p.userData, IMPORT_MARKER), 'utf8')).choice, 'imported');
});
test('resuming with an existing target identity skips the whole SSH group and reports a notice', async t => {
  const p = pair(t); seedTwoHosts(p.source);
  marker(p.userData, 'importing');
  mkdirSync(join(p.userData, 'ssh'), { mode: 0o700 });
  writeFileSync(join(p.userData, 'ssh', 'id_ed25519'), 'DEV OWN\n', { mode: 0o600 });
  const result = await importFromPolyforge({ appData: p.appData, userData: p.userData });
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(result.hosts, 2);
  assert.equal(result.notice, WORKSTATION_COPY.importHosts.sshSkipped);
  assert.equal(result.notice, 'Polyforge Dev 已有自己的 SSH 密钥，已跳过 SSH 相关文件；已保存主机下次管理时需重新建立 SSH 登录。');
  assert.deepEqual(result.copied, [
    'remote-workstation-keys/r-0123456789abcdef', 'remote-workstation-keys/r-fedcba9876543210',
    'remote-workstations.json']);
  assert.equal(readFileSync(join(p.userData, 'ssh', 'id_ed25519'), 'utf8'), 'DEV OWN\n');
  assert.deepEqual(readdirSync(join(p.userData, 'ssh')), ['id_ed25519']);
  assert.equal(JSON.parse(readFileSync(join(p.userData, IMPORT_MARKER), 'utf8')).choice, 'imported');
});
