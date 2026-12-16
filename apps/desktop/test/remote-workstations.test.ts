// carries: apps/desktop/src/main/remote-workstations.ts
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
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';

const { err } = WORKSTATION_COPY;
const profile = () => mkdtemp(join(tmpdir(), 'remote-workstations-'));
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
  const office = await added(store, { name: ' 办公室 Linux ', origin: 'https://office.example.com:8443', key: 'k-1 secret' });
  const lan = await added(store, { name: '实验室', origin: 'http://10.0.0.5:30141', key: '密钥 two' });
  assert.match(office.id, /^r-[0-9a-f]{16}$/);
  assert.deepEqual(office, { id: office.id, name: '办公室 Linux', origin: 'https://office.example.com:8443' });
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

test('concurrent adds run one after the other: each saves its own host and a repeated origin is refused', async () => {
  const dir = await profile();
  const store = new RemoteWorkstations(dir);
  await store.load();
  const results = await Promise.all([
    store.add({ name: '同名', origin: 'https://a.example.com', key: 'a' }),
    store.add({ name: '同名', origin: 'https://b.example.com', key: 'b' }),
    store.add({ name: '第三台', origin: 'https://a.example.com', key: 'c' }),
  ]);
  // Names stay the page's rule (index.ts addHost); the store serializes writes and refuses another row at one address.
  assert.deepEqual(results.map(result => result.ok), [true, true, false]);
  assert.deepEqual(results[2], { ok: false, code: 'duplicate', field: 'address', message: `已添加这个连接地址。` });
  assert.equal((await listed(dir)).workstations.length, 2);
  assert.equal((await readdir(join(dir, REMOTE_KEYS_DIR))).length, 2);
});

test('updating keeps the id; an empty key keeps the saved one', async () => {
  const dir = await profile();
  const store = new RemoteWorkstations(dir);
  await store.load();
  const office = await added(store, { name: '办公室', origin: 'https://office.example.com:8443', key: 'old' });
  await added(store, { name: '别处', origin: 'https://other.example.com', key: 'other' });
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

test('updating a host to another host\'s origin is refused and changes neither row', async () => {
  const dir = await profile();
  const store = new RemoteWorkstations(dir);
  await store.load();
  const office = await added(store, { name: '办公室', origin: 'https://office.example.com:8443', key: 'old' });
  const other = await added(store, { name: '别处', origin: 'https://other.example.com', key: 'other' });
  const before = { list: await listed(dir), keys: (await readdir(join(dir, REMOTE_KEYS_DIR))).sort() };
  const refused = await store.update(office.id, { origin: other.origin, key: 'new key' });
  assert.deepEqual(refused, { ok: false, code: 'duplicate', field: 'address', message: `已添加这个连接地址。` });
  assert.deepEqual(await listed(dir), before.list);
  assert.deepEqual((await readdir(join(dir, REMOTE_KEYS_DIR))).sort(), before.keys);
  assert.equal(await store.readKey(office.id), 'old');
  // Its own address is not a duplicate of itself.
  assert.ok((await store.update(office.id, { origin: office.origin, name: '总部' })).ok);
});

test('each host\'s proxy mode is saved with it, read back at start, and checked', async () => {
  const dir = await profile();
  const store = new RemoteWorkstations(dir);
  await store.load();
  // Added through its system proxy (no field).
  const office = await added(store, { name: '办公室', origin: 'https://office.example.com:8443', key: 'k' });
  assert.deepEqual(office, { id: office.id, name: '办公室', origin: 'https://office.example.com:8443' });
  const lab = await added(store, { name: '实验室', origin: 'http://10.0.0.5:30141', key: 'k', proxy: 'direct' });
  assert.deepEqual(lab, { id: lab.id, name: '实验室', origin: 'http://10.0.0.5:30141', proxy: 'direct' });
  // 直连 on and off: saved as the field, then none.
  assert.deepEqual(await store.update(office.id, { proxy: 'direct' }), { ok: true, record: { ...office, proxy: 'direct' } });
  assert.deepEqual((await listed(dir)).workstations[0], { ...office, proxy: 'direct' });
  assert.deepEqual(await store.update(office.id, { proxy: 'system' }), { ok: true, record: office });
  assert.deepEqual((await listed(dir)).workstations[0], office);
  // A name or key change keeps the proxy mode.
  assert.deepEqual(await store.update(lab.id, { name: '实验室 2', key: 'k2' }), { ok: true, record: { ...lab, name: '实验室 2' } });
  // Read back at start as saved.
  const again = new RemoteWorkstations(dir);
  await again.load();
  assert.deepEqual(again.list(), [office, { ...lab, name: '实验室 2' }]);
  // A new address keeps the proxy mode.
  await again.update(office.id, { proxy: 'direct' });
  assert.deepEqual(await again.update(office.id, { origin: 'https://office.example.com:9443' }),
    { ok: true, record: { id: office.id, name: '办公室', origin: 'https://office.example.com:9443', proxy: 'direct' } });
});

test('a pinned certificate round-trips with its host, survives a move, and a readdress replaces it', async () => {
  const dir = await profile();
  const store = new RemoteWorkstations(dir);
  await store.load();
  const office = await added(store, { name: '办公室', origin: 'https://office.example.com:8443', key: 'k', cert: 'fixture-pem' });
  assert.deepEqual(office, { id: office.id, name: '办公室', origin: 'https://office.example.com:8443', cert: 'fixture-pem' });
  assert.deepEqual((await listed(dir)).workstations, [office]);
  // Read back at start as saved.
  const again = new RemoteWorkstations(dir);
  await again.load();
  assert.deepEqual(again.list(), [office]);
  // A move keeps the pin (the same certificate under a new address).
  const moved = await again.update(office.id, { origin: 'https://office.example.com:9443' });
  assert.deepEqual(moved, { ok: true, record: { ...office, origin: 'https://office.example.com:9443' } });
  // A readdress with a rotated certificate replaces it.
  const rotated = await again.update(office.id, { cert: 'rotated-pem' });
  assert.deepEqual(rotated, { ok: true, record: { ...moved.record, cert: 'rotated-pem' } });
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
  await assert.rejects(store.add({ name: '第二台', origin: 'https://second.example.com', key: 'k2' }), /no space left on device/);
  assert.equal(await readFile(join(dir, REMOTE_LIST_FILE), 'utf8'), before);
  assert.deepEqual(store.list(), [office]);
  assert.deepEqual(await readdir(join(dir, REMOTE_KEYS_DIR)), [office.id]);
  assert.deepEqual((await readdir(dir)).sort(), [REMOTE_KEYS_DIR, REMOTE_LIST_FILE]);
  await assert.rejects(store.remove(office.id), /no space left on device/);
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
