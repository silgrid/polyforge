// carries: apps/client/src/main/remote-workstations.ts
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { chmod, chown, link, mkdir, mkdtemp, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  LAST_WORKSTATION_FILE, REMOTE_KEYS_DIR, REMOTE_LIST_FILE, RemoteWorkstations,
} from '../src/main/remote-workstations.ts';
import type { StoreFs } from '../src/main/remote-workstations.ts';
import { WORKSTATION_COPY } from '../src/shared/workstation-copy.ts';
import { hostCa } from '../src/main/host-trust.ts';
import { ipLeaf, otherRoot, root } from './host-trust-certs.ts';

const { err } = WORKSTATION_COPY;
const profile = () => mkdtemp(join(tmpdir(), 'remote-workstations-'));
const install = { scheme: 'https' as const, host: 'office.example.com', port: 8443, dataDir: '~/polyforge/data', workspaceDir: '~/polyforge/workspace' };
const listed = async (dir: string) => JSON.parse(await readFile(join(dir, REMOTE_LIST_FILE), 'utf8'));
const mode = async (path: string) => (await stat(path)).mode & 0o777;

async function added(store: RemoteWorkstations, input: Parameters<RemoteWorkstations['add']>[0]) {
  const result = await store.add(input);
  assert.ok(result.ok, JSON.stringify(result));
  return result.record;
}

test('adding saves the list (0600, no key) and one key file per host (0600 in a 0700 directory, format byte 0)', async () => {
  const dir = await profile();
  const store = new RemoteWorkstations(dir);
  assert.deepEqual(await store.load(), {});
  assert.deepEqual(store.list(), []);
  const office = await added(store, { name: ' 办公室 Linux ', origin: 'https://Office.Example.com:8443/', key: 'k-1 secret', install });
  const lan = await added(store, { name: '实验室', origin: 'http://10.0.0.5:30141', key: '密钥 two' });
  assert.match(office.id, /^r-[0-9a-f]{16}$/);
  assert.deepEqual(office, { id: office.id, name: '办公室 Linux', origin: 'https://office.example.com:8443', install });
  assert.deepEqual(store.list(), [office, { id: lan.id, name: '实验室', origin: 'http://10.0.0.5:30141' }]);
  assert.deepEqual(await listed(dir), { schema: 1, workstations: store.list() });
  const text = await readFile(join(dir, REMOTE_LIST_FILE), 'utf8');
  assert.ok(!text.includes('k-1 secret') && !text.includes('密钥 two'));
  assert.equal(await mode(join(dir, REMOTE_LIST_FILE)), 0o600);
  assert.equal(await mode(join(dir, REMOTE_KEYS_DIR)), 0o700);
  assert.deepEqual((await readdir(join(dir, REMOTE_KEYS_DIR))).sort(), [office.id, lan.id].sort());
  const bytes = await readFile(join(dir, REMOTE_KEYS_DIR, lan.id));
  assert.equal(bytes[0], 0);
  assert.equal(bytes.subarray(1).toString('utf8'), '密钥 two');
  assert.equal(await mode(join(dir, REMOTE_KEYS_DIR, lan.id)), 0o600);
  assert.equal(await store.readKey(office.id), 'k-1 secret');
  // No temporary file stays behind.
  assert.deepEqual((await readdir(dir)).sort(), [REMOTE_KEYS_DIR, REMOTE_LIST_FILE]);

  const again = new RemoteWorkstations(dir);
  assert.deepEqual(await again.load(), {});
  assert.deepEqual(again.list(), store.list());
  assert.equal(await again.readKey(lan.id), '密钥 two');
});

test('names and addresses are unique, never this Mac\'s, and checked by the page\'s rules', async () => {
  const dir = await profile();
  const store = new RemoteWorkstations(dir);
  await store.load();
  await added(store, { name: '办公室', origin: 'https://office.example.com', key: 'key' });
  for (const [input, field, message, code] of [
    [{ name: '办公室', origin: 'https://other.example.com', key: 'key' }, 'name', err.nameTaken, 'duplicate'],
    [{ name: '本机', origin: 'https://other.example.com', key: 'key' }, 'name', err.nameTaken, 'duplicate'],
    [{ name: '  ', origin: 'https://other.example.com', key: 'key' }, 'name', err.name, 'invalid'],
    [{ name: '另一台', origin: 'https://OFFICE.example.com:443/', key: 'key' }, 'address', err.duplicate, 'duplicate'],
    [{ name: '另一台', origin: 'http://127.0.0.1:30143', key: 'key' }, 'address', err.isLocal, 'duplicate'],
    [{ name: '另一台', origin: 'https://other.example.com/app/', key: 'key' }, 'address', err.root, 'invalid'],
    [{ name: '另一台', origin: 'https://other.example.com', key: '   ' }, 'key', err.key, 'invalid'],
    [{ name: '另一台', origin: 'https://other.example.com', key: 'a\u0007b' }, 'key', err.keyChars, 'invalid'],
  ] as const) {
    assert.deepEqual(await store.add(input), { ok: false, code, field, message }, JSON.stringify(input));
  }
  assert.equal(store.list().length, 1);
});

test('concurrent adds run one after the other: the second with the same name is refused', async () => {
  const dir = await profile();
  const store = new RemoteWorkstations(dir);
  await store.load();
  const results = await Promise.all([
    store.add({ name: '同名', origin: 'https://a.example.com', key: 'a' }),
    store.add({ name: '同名', origin: 'https://b.example.com', key: 'b' }),
    store.add({ name: '第三台', origin: 'https://a.example.com', key: 'c' }),
  ]);
  assert.deepEqual(results.map(result => result.ok ? 'ok' : result.code), ['ok', 'duplicate', 'duplicate']);
  assert.equal((await listed(dir)).workstations.length, 1);
  assert.equal((await readdir(join(dir, REMOTE_KEYS_DIR))).length, 1);
});

test('updating keeps the id; a new address drops the install parameters; an empty key keeps the saved one', async () => {
  const dir = await profile();
  const store = new RemoteWorkstations(dir);
  await store.load();
  const office = await added(store, { name: '办公室', origin: 'https://office.example.com:8443', key: 'old', install });
  const other = await added(store, { name: '别处', origin: 'https://other.example.com', key: 'other' });
  assert.deepEqual(await store.update(office.id, { name: '别处' }), { ok: false, code: 'duplicate', field: 'name', message: err.nameTaken });
  assert.deepEqual(await store.update(office.id, { origin: other.origin }), { ok: false, code: 'duplicate', field: 'address', message: err.duplicate });
  const renamed = await store.update(office.id, { name: '总部', key: '' });
  assert.deepEqual(renamed, { ok: true, record: { ...office, name: '总部' } });
  assert.equal(await store.readKey(office.id), 'old');
  const rekeyed = await store.update(office.id, { key: 'new key' });
  assert.ok(rekeyed.ok);
  assert.equal(await store.readKey(office.id), 'new key');
  const moved = await store.update(office.id, { origin: 'https://office.example.com:9443' });
  assert.deepEqual(moved, { ok: true, record: { id: office.id, name: '总部', origin: 'https://office.example.com:9443' } });
  assert.deepEqual((await listed(dir)).workstations[0], { id: office.id, name: '总部', origin: 'https://office.example.com:9443' });
  assert.equal((await store.update('r-0000000000000000', { name: 'x' })).ok, false);
});

test('the installer\'s move of an HTTP host to HTTPS on the same host and port keeps its install parameters, as HTTPS, with the CA', async () => {
  const dir = await profile();
  const store = new RemoteWorkstations(dir);
  await store.load();
  const ca = hostCa(root.pem)!.pem;
  const http = { ...install, scheme: 'http' as const, port: 8080 };
  const office = await added(store, { name: '办公室', origin: 'http://office.example.com:8080', key: 'k', install: http, proxy: 'direct' });
  const moved = await store.update(office.id, { origin: 'https://office.example.com:8080', ca });
  assert.deepEqual(moved, { ok: true, record: { id: office.id, name: '办公室', origin: 'https://office.example.com:8080',
    install: { ...http, scheme: 'https' }, proxy: 'direct', ca } });
  assert.equal(await store.readKey(office.id), 'k');
  // Port 80 keeps its number over HTTPS.
  const lab = await added(store, { name: '实验室', origin: 'http://10.0.0.5', key: 'k', install: { ...http, host: '10.0.0.5', port: 80 } });
  assert.deepEqual(await store.update(lab.id, { origin: 'https://10.0.0.5:80' }), { ok: true, record: { id: lab.id, name: '实验室',
    origin: 'https://10.0.0.5:80', install: { ...http, scheme: 'https', host: '10.0.0.5', port: 80 } } });
  // Another host or port is another host: its install parameters go.
  const third = await added(store, { name: '别处', origin: 'http://other.example.com:8080', key: 'k', install: { ...http, host: 'other.example.com' } });
  assert.deepEqual(await store.update(third.id, { origin: 'https://other.example.com:8443' }),
    { ok: true, record: { id: third.id, name: '别处', origin: 'https://other.example.com:8443' } });
  const again = new RemoteWorkstations(dir);
  assert.deepEqual(await again.load(), {});
  assert.equal(again.list().length, 3);
});

test('each host\'s proxy mode and an HTTPS host\'s CA are saved with it, read back at start, and checked', async () => {
  const dir = await profile();
  const store = new RemoteWorkstations(dir);
  await store.load();
  const ca = hostCa(root.pem)!.pem;
  const network = { code: 'invalid', field: 'address', message: err.network };
  // Added through its system proxy (no field), with the CA the SSH install read.
  const office = await added(store, { name: '办公室', origin: 'https://office.example.com:8443', key: 'k', install, ca });
  assert.deepEqual(office, { id: office.id, name: '办公室', origin: 'https://office.example.com:8443', install, ca });
  const lab = await added(store, { name: '实验室', origin: 'http://10.0.0.5:30141', key: 'k', proxy: 'direct' });
  assert.deepEqual(lab, { id: lab.id, name: '实验室', origin: 'http://10.0.0.5:30141', proxy: 'direct' });
  // A CA only on HTTPS, and only a CA certificate; a proxy mode only system or direct.
  for (const input of [{ origin: 'http://10.0.0.6', ca }, { origin: 'https://10.0.0.6', ca: ipLeaf.pem }, { origin: 'https://10.0.0.6', ca: 'x' },
    { origin: 'https://10.0.0.6', proxy: 'pac' }]) {
    assert.deepEqual(await store.add({ name: '别处', key: 'k', ...input } as Parameters<RemoteWorkstations['add']>[0]), { ok: false, ...network });
  }
  // 直连 on and off: saved as the field, then none.
  assert.deepEqual(await store.update(office.id, { proxy: 'direct' }), { ok: true, record: { ...office, proxy: 'direct' } });
  assert.deepEqual((await listed(dir)).workstations[0], { ...office, proxy: 'direct' });
  assert.deepEqual(await store.update(office.id, { proxy: 'system' }), { ok: true, record: office });
  assert.deepEqual((await listed(dir)).workstations[0], office);
  assert.deepEqual(await store.update(office.id, { proxy: 'auto' as 'direct' }), { ok: false, ...network });
  // A CA read again replaces the saved one; a name or key change keeps both.
  const other = hostCa(otherRoot.pem)!.pem;
  assert.deepEqual(await store.update(office.id, { ca: other }), { ok: true, record: { ...office, ca: other } });
  assert.deepEqual(await store.update(lab.id, { ca: other }), { ok: false, ...network });
  assert.deepEqual(await store.update(lab.id, { name: '实验室 2', key: 'k2' }), { ok: true, record: { ...lab, name: '实验室 2' } });
  // Read back at start as saved.
  const again = new RemoteWorkstations(dir);
  await again.load();
  assert.deepEqual(again.list(), [{ ...office, ca: other }, { ...lab, name: '实验室 2' }]);
  // A new address describes another host: its CA goes, as its install parameters do; the proxy mode stays.
  await again.update(office.id, { proxy: 'direct' });
  assert.deepEqual(await again.update(office.id, { origin: 'https://office.example.com:9443' }),
    { ok: true, record: { id: office.id, name: '办公室', origin: 'https://office.example.com:9443', proxy: 'direct' } });
  // A list a later or damaged app wrote with other values is not taken.
  for (const row of [{ proxy: 'system' }, { proxy: 'pac' }, { ca: 'x' }, { ca: ipLeaf.pem }, { ca: hostCa(root.pem)!.pem.replace('\n', '\r\n') }]) {
    const damaged = await profile();
    await writeFile(join(damaged, REMOTE_LIST_FILE), JSON.stringify({ schema: 1, workstations: [{ ...office, ...row }] }), { mode: 0o600 });
    const store2 = new RemoteWorkstations(damaged);
    const loaded = await store2.load();
    assert.ok(loaded.invalid, JSON.stringify(row));
    assert.deepEqual(store2.list(), []);
  }
});

test('removing writes the list first, then deletes the key; an unknown id changes nothing', async () => {
  const dir = await profile();
  const store = new RemoteWorkstations(dir);
  await store.load();
  const office = await added(store, { name: '办公室', origin: 'https://office.example.com', key: 'k' });
  assert.equal(await store.remove('r-0000000000000000'), false);
  assert.equal(await store.remove(office.id), true);
  assert.deepEqual(await listed(dir), { schema: 1, workstations: [] });
  assert.deepEqual(await readdir(join(dir, REMOTE_KEYS_DIR)), []);
  await assert.rejects(store.readKey(office.id));
});

test('a failed rename leaves the previous list and no temporary file; a failed list write removes the new key', async () => {
  const dir = await profile();
  let failRenames = false;
  const flaky: StoreFs = { ...fs, rename: async (from, to) => {
    if (failRenames && String(to).endsWith(REMOTE_LIST_FILE)) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return fs.rename(from, to);
  } };
  const store = new RemoteWorkstations(dir, flaky);
  await store.load();
  const office = await added(store, { name: '办公室', origin: 'https://office.example.com', key: 'k' });
  const before = await readFile(join(dir, REMOTE_LIST_FILE), 'utf8');
  failRenames = true;
  await assert.rejects(store.add({ name: '第二台', origin: 'https://second.example.com', key: 'k2' }), /disk full/);
  assert.equal(await readFile(join(dir, REMOTE_LIST_FILE), 'utf8'), before);
  assert.deepEqual(store.list(), [office]);
  assert.deepEqual(await readdir(join(dir, REMOTE_KEYS_DIR)), [office.id]);
  assert.deepEqual((await readdir(dir)).sort(), [REMOTE_KEYS_DIR, REMOTE_LIST_FILE]);
  await assert.rejects(store.remove(office.id), /disk full/);
  assert.deepEqual(store.list(), [office]);
  assert.equal(await store.readKey(office.id), 'k');
  // The queue keeps working after a failure.
  failRenames = false;
  assert.ok((await store.add({ name: '第二台', origin: 'https://second.example.com', key: 'k2' })).ok);
});

test('at start, keys of hosts no longer listed are removed (a crash between the two writes)', async () => {
  const dir = await profile();
  const store = new RemoteWorkstations(dir);
  await store.load();
  const office = await added(store, { name: '办公室', origin: 'https://office.example.com', key: 'k' });
  await writeFile(join(dir, REMOTE_KEYS_DIR, 'r-1111111111111111'), Buffer.from([0, 0x6b]), { mode: 0o600 });
  await writeFile(join(dir, REMOTE_KEYS_DIR, `${office.id}.0123456789abcdef`), 'pending', { mode: 0o600 });
  await new RemoteWorkstations(dir).load();
  assert.deepEqual(await readdir(join(dir, REMOTE_KEYS_DIR)), [office.id]);
});

test('a damaged list is set aside and the app starts with none, keeping every key for a manual repair', async () => {
  const cases: [string, (path: string) => Promise<void>][] = [
    ['not JSON', path => writeFile(path, '{', { mode: 0o600 })],
    ['another schema', path => writeFile(path, JSON.stringify({ schema: 2, workstations: [] }), { mode: 0o600 })],
    ['a bad row', path => writeFile(path, JSON.stringify({ schema: 1, workstations: [{ id: 'r-1', name: 'x', origin: 'https://x.example' }] }), { mode: 0o600 })],
    ['a row with a key', path => writeFile(path, JSON.stringify({ schema: 1, workstations: [
      { id: 'r-1111111111111111', name: 'x', origin: 'https://x.example', key: 'k' }] }), { mode: 0o600 })],
    ['two rows with one address', path => writeFile(path, JSON.stringify({ schema: 1, workstations: [
      { id: 'r-1111111111111111', name: 'x', origin: 'https://x.example' }, { id: 'r-2222222222222222', name: 'y', origin: 'https://x.example' }] }), { mode: 0o600 })],
    ['mode 0644', async path => { await writeFile(path, JSON.stringify({ schema: 1, workstations: [] })); await chmod(path, 0o644); }],
    ['a symbolic link', async path => { await writeFile(`${path}.target`, JSON.stringify({ schema: 1, workstations: [] }), { mode: 0o600 }); await symlink(`${path}.target`, path); }],
    ['two links', async path => { await writeFile(path, JSON.stringify({ schema: 1, workstations: [] }), { mode: 0o600 }); await link(path, `${path}.second`); }],
  ];
  for (const [label, make] of cases) {
    const dir = await profile();
    await mkdir(join(dir, REMOTE_KEYS_DIR), { mode: 0o700 });
    await writeFile(join(dir, REMOTE_KEYS_DIR, 'r-1111111111111111'), Buffer.from([0, 0x6b]), { mode: 0o600 });
    await make(join(dir, REMOTE_LIST_FILE));
    const store = new RemoteWorkstations(dir, fs, () => new Date('2026-12-01T08:00:00.123Z'));
    const invalid = join(dir, `${REMOTE_LIST_FILE}.invalid-2026-12-01T08-00-00-123Z`);
    assert.deepEqual(await store.load(), { invalid }, label);
    assert.deepEqual(store.list(), [], label);
    await assert.rejects(stat(join(dir, REMOTE_LIST_FILE)), { code: 'ENOENT' }, label);
    await fs.lstat(invalid);
    assert.deepEqual(await readdir(join(dir, REMOTE_KEYS_DIR)), ['r-1111111111111111'], label);
  }
});

test('a key file that is not a private regular file of this user is refused', async () => {
  const dir = await profile();
  const store = new RemoteWorkstations(dir);
  await store.load();
  const office = await added(store, { name: '办公室', origin: 'https://office.example.com', key: 'k' });
  const path = join(dir, REMOTE_KEYS_DIR, office.id);
  const restore = () => writeFile(path, Buffer.from([0, 0x6b]), { mode: 0o600 });
  const cases: [string, () => Promise<void>][] = [
    ['mode 0644', () => chmod(path, 0o644)],
    ['format 1', () => writeFile(path, Buffer.from([1, 0x6b]))],
    ['an empty key', () => writeFile(path, Buffer.from([0, 0x20]))],
    ['too long', () => writeFile(path, Buffer.concat([Buffer.from([0]), Buffer.alloc(4097, 0x6b)]))],
    ['a symbolic link', async () => { await fs.rm(path); await writeFile(`${path}.target`, Buffer.from([0, 0x6b]), { mode: 0o600 }); await symlink(`${path}.target`, path); }],
    ['two links', async () => { await link(path, `${dir}/second-link`); }],
    ...(process.getuid?.() === 0 ? [['another owner', () => chown(path, 4321, 4321)] as [string, () => Promise<void>]] : []),
  ];
  for (const [label, make] of cases) {
    await fs.rm(path, { force: true });
    await fs.rm(`${path}.target`, { force: true });
    await fs.rm(`${dir}/second-link`, { force: true });
    await restore();
    assert.equal(await store.readKey(office.id), 'k', label);
    await make();
    await assert.rejects(store.readKey(office.id), Error, label);
  }
  await chmod(join(dir, REMOTE_KEYS_DIR), 0o755);
  await fs.rm(path, { force: true });
  await restore();
  await assert.rejects(store.readKey(office.id), /key directory/);
});

test('the last shown host is saved for the next start; anything that is not an id reads as none', async () => {
  const dir = await profile();
  const store = new RemoteWorkstations(dir);
  assert.equal(await store.readLast(), undefined);
  await store.saveLast('local');
  assert.equal(await store.readLast(), 'local');
  await store.saveLast('r-0123456789abcdef');
  assert.equal(await store.readLast(), 'r-0123456789abcdef');
  assert.equal(await mode(join(dir, LAST_WORKSTATION_FILE)), 0o600);
  await writeFile(join(dir, LAST_WORKSTATION_FILE), '../etc/passwd');
  assert.equal(await store.readLast(), undefined);
});
