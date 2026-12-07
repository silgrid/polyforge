// The host side of the AIHub workflow registry (polyforge#286 dev.31 REG-HOST): the lane set's third source (the
// project's installed public versions, read from the host's lane cache) and its name rules, a lane's pin, the
// cache (a fetch by content hash checked before it lands, least-recently-used eviction that spares pinned hashes, a
// killed download's leftovers swept) and this host's relaxation confirmations.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeWorkflowArchive, workflowArchiveHash, type WorkflowArchiveFile } from '../src/aihub/index.ts';
import {
  CodeShadowsBuiltin, LaneCache, bindingFor, pinnedLane, LaneHashMismatch, LaneSet, SourceBuiltin, SourcePublic, SourceWorkspace,
  confirmLaneRelaxations, installedLanes, laneCacheDir, laneDirHash, pinFor, pinText, readLaneConfirmations,
  relaxationKey, samePin, unconfirmedRelaxations, UserLanesDir, type InstalledLane,
} from '../src/workflow/index.ts';

const T = { timeout: 30_000 };
const repoWorkflows = new URL('../../../workflows', import.meta.url).pathname;

function tmp(): string {
  const d = fs.mkdtempSync(join(tmpdir(), 'reghost-'));
  test.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

/** The micro lane's files renamed to name (its archive form). */
function laneFiles(name: string, extra = ''): WorkflowArchiveFile[] {
  const src = join(repoWorkflows, 'micro');
  const out: WorkflowArchiveFile[] = [];
  for (const e of fs.readdirSync(src, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const rel = join(e.parentPath, e.name).slice(src.length + 1);
    let bytes: Uint8Array = fs.readFileSync(join(src, rel));
    if (rel === 'workflow.yaml') bytes = Buffer.from(Buffer.from(bytes).toString('utf8').replace(/^name: micro$/m, `name: ${name}`) + extra);
    out.push({ path: rel, bytes });
  }
  return out;
}

function writeLane(dir: string, files: WorkflowArchiveFile[]): void {
  for (const f of files) {
    fs.mkdirSync(join(dir, f.path, '..'), { recursive: true });
    fs.writeFileSync(join(dir, f.path), f.bytes);
  }
}

/** A fake AIHub archive route over the given archives; calls records every fetch. */
function fakeHub(archives: Buffer[]) {
  const byHash = new Map(archives.map((a) => [workflowArchiveHash(a), a]));
  const calls: string[] = [];
  return {
    calls,
    fetch: async (hash: string): Promise<Uint8Array> => {
      calls.push(hash);
      const a = byHash.get(hash);
      if (a === undefined) throw new Error('CORE-404 no archive ' + hash);
      return a;
    },
  };
}

test('three sources: built-in first, then the project installs, then the workspace user lanes; the name rules', T, async () => {
  const root = tmp();
  const cache = new LaneCache(join(root, 'lanes'));
  const pub = encodeWorkflowArchive(laneFiles('shared-lane'));
  const clash = encodeWorkflowArchive(laneFiles('develop'));
  const hub = fakeHub([pub, clash]);
  await cache.ensure(workflowArchiveHash(pub), 'shared-lane', hub.fetch);
  await cache.ensure(workflowArchiveHash(clash), 'develop', hub.fetch);
  const ws = join(root, 'ws');
  writeLane(join(ws, UserLanesDir, 'shared-lane'), laneFiles('shared-lane', '# a local edit\n'));
  writeLane(join(ws, UserLanesDir, 'mine'), laneFiles('mine'));
  const installed = installedLanes([
    { name: 'shared-lane', version: 3, content_hash: workflowArchiveHash(pub), status: 'active' },
    { name: 'develop', version: 1, content_hash: workflowArchiveHash(clash), status: 'active' },
    { name: 'gone', version: 2, content_hash: workflowArchiveHash(pub), status: 'deleted' },
  ], cache.root);
  assert.deepEqual(installed.map((l) => l.name), ['shared-lane', 'develop'], 'a deleted workflow is not selectable');
  const set = LaneSet.forWorkspace(repoWorkflows, ws, installed);

  assert.deepEqual(set.resolve('develop'), { dir: join(repoWorkflows, 'develop'), source: SourceBuiltin, ok: true }, 'a built-in name: the install is not selectable here');
  assert.equal(set.resolve('shared-lane').source, SourcePublic, 'the install wins over the user lane');
  assert.equal(set.resolve('shared-lane').dir, cache.dir(workflowArchiveHash(pub), 'shared-lane'));
  assert.equal(set.resolve('mine').source, SourceWorkspace);
  assert.equal(set.resolve('gone').ok, false);
  const loaded = set.load('shared-lane');
  assert.equal(loaded.error, null);
  assert.equal(loaded.lane?.name, 'shared-lane');

  const pubLanes = set.publicLanes();
  assert.deepEqual(pubLanes.map((l) => [l.name, l.shadowed, l.shadowedBy ?? '', l.version]), [['develop', true, SourceBuiltin, 1], ['shared-lane', false, '', 3]]);
  const user = set.userLanes();
  assert.deepEqual(user.map((l) => [l.name, l.shadowed, l.shadowedBy ?? '']), [['mine', false, ''], ['shared-lane', true, SourcePublic]]);
  assert.equal(user.find((l) => l.name === 'shared-lane')!.errors.some((e) => e.code === CodeShadowsBuiltin), false, 'shadowed by an install is a warning, not a contract error');
  const runnable = set.runnable().lanes.map((l) => l.name);
  assert.ok(runnable.includes('shared-lane') && runnable.includes('mine') && runnable.filter((n) => n === 'develop').length === 1, runnable.join(','));

  // pins as the bind writes them
  assert.deepEqual(pinFor(set, 'develop'), { source: SourceBuiltin, name: 'develop' });
  assert.deepEqual(pinFor(set, 'shared-lane'), { source: SourcePublic, name: 'shared-lane', version: 3, hash: workflowArchiveHash(pub) });
  assert.deepEqual(pinFor(set, 'mine'), { source: SourceWorkspace, name: 'mine', hash: laneDirHash(join(ws, UserLanesDir, 'mine')) });
  assert.equal(pinFor(set, 'nope'), null);
  assert.equal(pinText(pinFor(set, 'shared-lane')), 'public:shared-lane@v3');
  assert.ok(samePin(pinFor(set, 'shared-lane'), { source: 'public', name: 'shared-lane', version: 3, hash: workflowArchiveHash(pub) }));
  assert.ok(!samePin(pinFor(set, 'shared-lane'), { source: 'public', name: 'shared-lane', version: 2, hash: workflowArchiveHash(pub) }));

  // no installs: the two-source set is unchanged
  assert.equal(LaneSet.forWorkspace(repoWorkflows, ws).resolve('shared-lane').source, SourceWorkspace);
});

test('the archive hash is the lane directory hash: an installed lane pins the hash the cached directory carries', T, async () => {
  const files = laneFiles('hash-lane');
  const archive = encodeWorkflowArchive(files);
  const root = tmp();
  const cache = new LaneCache(join(root, 'lanes'));
  const dir = await cache.ensure(workflowArchiveHash(archive), 'hash-lane', fakeHub([archive]).fetch);
  assert.equal(laneDirHash(dir), workflowArchiveHash(archive));
  assert.equal(fs.statSync(join(dir, 'workflow.yaml')).mode & 0o777, 0o444, 'cached files are read-only');
});

test('cache: a hit never fetches, a miss fetches once by hash, a mismatched archive is refused and nothing lands', T, async () => {
  const root = tmp();
  const cache = new LaneCache(join(root, 'lanes'));
  const good = encodeWorkflowArchive(laneFiles('c1'));
  const hub = fakeHub([good]);
  const hash = workflowArchiveHash(good);
  const [a, b] = await Promise.all([cache.ensure(hash, 'c1', hub.fetch), cache.ensure(hash, 'c1', hub.fetch)]);
  assert.equal(a, b);
  assert.equal(hub.calls.length, 1, 'concurrent claims share one download');
  await cache.ensure(hash, 'c1', hub.fetch);
  assert.equal(hub.calls.length, 1, 'a hit does not fetch');

  const other = encodeWorkflowArchive(laneFiles('c2'));
  const wrongHash = 'sha256:' + 'ab'.repeat(32);
  const liar = async () => other;
  await assert.rejects(cache.ensure(wrongHash, 'c2', liar), (e: unknown) => e instanceof LaneHashMismatch && /hashes to sha256:/.test((e as Error).message));
  assert.equal(await cache.has(wrongHash, 'c2'), false);
  assert.deepEqual(fs.readdirSync(cache.root).filter((n) => n.startsWith('.tmp-')), [], 'the refused download left no temporary directory');
  await assert.rejects(cache.ensure('sha256:XYZ', 'c2', liar), /not a content hash/);
});

test('cache: least recently used entries go past the bound, a pinned hash never does; a killed download is swept', T, async () => {
  const root = tmp();
  const a = encodeWorkflowArchive(laneFiles('ev-a'));
  const b = encodeWorkflowArchive(laneFiles('ev-b'));
  const c = encodeWorkflowArchive(laneFiles('ev-c'));
  const hub = fakeHub([a, b, c]);
  const big = new LaneCache(join(root, 'lanes'));
  for (const [x, n] of [[a, 'ev-a'], [b, 'ev-b']] as const) await big.ensure(workflowArchiveHash(x), n, hub.fetch);
  // ev-a used longest ago, ev-b after it
  const past = new Date(Date.now() - 3_600_000);
  fs.utimesSync(join(big.root, workflowArchiveHash(a).slice(7)), past, past);
  const one = a.length + 64; // room for about one entry
  const small = new LaneCache(big.root, one);
  // pinned ev-a survives although oldest; ev-b goes to fit ev-c
  await small.ensure(workflowArchiveHash(c), 'ev-c', hub.fetch, [workflowArchiveHash(a)]);
  assert.equal(await small.has(workflowArchiveHash(a), 'ev-a'), true, 'pinned by an unfinished capsule: kept');
  assert.equal(await small.has(workflowArchiveHash(b), 'ev-b'), false, 'least recently used: evicted');
  assert.equal(await small.has(workflowArchiveHash(c), 'ev-c'), true, 'the entry just fetched is kept');
  // nothing pinned: the oldest goes first
  const gone = await small.evict(new Set([workflowArchiveHash(c)]));
  assert.deepEqual(gone, [workflowArchiveHash(a)]);

  // a kill -9 mid-download leaves a temporary directory only: swept, and the next ensure downloads again
  const stale = join(small.root, '.tmp-0123456789abcdef-x1');
  fs.mkdirSync(join(stale, 'ev-b'), { recursive: true });
  fs.writeFileSync(join(stale, 'ev-b', 'workflow.yaml'), 'half', { mode: 0o444 });
  assert.deepEqual(await small.sweepTemps(), ['.tmp-0123456789abcdef-x1']);
  assert.equal(fs.existsSync(stale), false);
  assert.equal(laneCacheDir(small.root, workflowArchiveHash(b), 'ev-b'), small.dir(workflowArchiveHash(b), 'ev-b'));
});

test('confirmations: per content hash, keys merged, a new looser key asks again, an unreadable record confirms nothing', T, async () => {
  const dir = tmp();
  const hash = 'sha256:' + 'cd'.repeat(32);
  const k1 = relaxationKey({ step: 'review', key: 'network', value: 'open' });
  assert.equal(k1, 'review.network=open');
  assert.deepEqual(await unconfirmedRelaxations(dir, hash, [k1]), [k1], 'no record: nothing confirmed');
  assert.deepEqual(await unconfirmedRelaxations(dir, hash, []), []);
  await confirmLaneRelaxations(dir, { hash, name: 'x', version: 2, keys: [{ step: 'review', key: 'network', value: 'open' }], by: 'alice' });
  assert.deepEqual(await unconfirmedRelaxations(dir, hash, [k1]), []);
  assert.deepEqual(await unconfirmedRelaxations(dir, 'sha256:' + 'ee'.repeat(32), [k1]), [k1], 'another version is not confirmed');
  assert.deepEqual(await unconfirmedRelaxations(dir, hash, [k1, 'fix.network=open']), ['fix.network=open']);
  await confirmLaneRelaxations(dir, { hash, name: 'x', version: 2, keys: ['fix.network=open'] });
  const rec = await readLaneConfirmations(dir);
  assert.equal(rec.length, 1);
  assert.deepEqual(rec[0]!.keys, ['fix.network=open', 'review.network=open']);
  fs.writeFileSync(join(dir, 'lane-confirmations.json'), '{not json');
  await assert.rejects(unconfirmedRelaxations(dir, hash, [k1]));
});

test('installedLanes: a malformed hash is skipped', T, () => {
  const rows = [{ name: 'a', version: 1, content_hash: 'md5:1', status: 'active' }];
  assert.deepEqual(installedLanes(rows, '/c') as InstalledLane[], []);
  assert.deepEqual(installedLanes(null, '/c'), []);
});

test('bindingFor: an installed public lane declaring exclusive: true binds exclusive with its pin (review R3)', T, async () => {
  const root = tmp();
  const cache = new LaneCache(join(root, 'lanes'));
  const ex = encodeWorkflowArchive(laneFiles('ex-lane').map((f) => f.path === 'workflow.yaml'
    ? { path: f.path, bytes: Buffer.from(Buffer.from(f.bytes).toString('utf8').replace(/^max_rewinds:/m, 'exclusive: true\nmax_rewinds:')) } : f));
  const plain = encodeWorkflowArchive(laneFiles('plain-lane'));
  const hub = fakeHub([ex, plain]);
  await cache.ensure(workflowArchiveHash(ex), 'ex-lane', hub.fetch);
  await cache.ensure(workflowArchiveHash(plain), 'plain-lane', hub.fetch);
  const set = LaneSet.forWorkspace(repoWorkflows, '', installedLanes([
    { name: 'ex-lane', version: 1, content_hash: workflowArchiveHash(ex), status: 'active' },
    { name: 'plain-lane', version: 1, content_hash: workflowArchiveHash(plain), status: 'active' },
  ], cache.root));
  assert.deepEqual(bindingFor(set, 'ex-lane'), { pin: { source: 'public', name: 'ex-lane', version: 1, hash: workflowArchiveHash(ex) }, exclusive: true });
  assert.equal(bindingFor(set, 'plain-lane').exclusive, false);
  assert.deepEqual(bindingFor(set, 'integrate'), { pin: { source: 'builtin', name: 'integrate' }, exclusive: false }, 'the shipped integrate lane runs one batch per branch, not per project');
  assert.deepEqual(bindingFor(set, 'nope'), { pin: null, exclusive: false });
});

test('pinnedLane: a pin reads the version it names — v1 while the project installs v2; a pin a host cannot carry reads nothing (review S2)', T, async () => {
  const root = tmp();
  const cache = new LaneCache(join(root, 'lanes'));
  const v1 = encodeWorkflowArchive(laneFiles('pub', 'acceptance: none\n'));
  const v2 = encodeWorkflowArchive(laneFiles('pub'));
  const hub = fakeHub([v1, v2]);
  for (const a of [v1, v2]) await cache.ensure(workflowArchiveHash(a), 'pub', hub.fetch);
  const set = LaneSet.forWorkspace(repoWorkflows, '', installedLanes([{ name: 'pub', version: 2, content_hash: workflowArchiveHash(v2), status: 'active' }], cache.root));
  const dirOf = (n: string, h: string) => cache.dir(h, n);
  assert.equal(set.load('pub').lane?.requiresAcceptance(), true, 'by name: the installed v2');
  const l1 = pinnedLane(set, 'pub', { source: 'public', name: 'pub', version: 1, hash: workflowArchiveHash(v1) }, dirOf);
  assert.equal(l1?.requiresAcceptance(), false, 'by pin: v1');
  assert.equal(pinnedLane(set, 'pub', { source: 'public', name: 'pub', version: 1, hash: workflowArchiveHash(v1) }, () => null), null, 'not cached: unknown');
  assert.equal(pinnedLane(set, 'develop', { source: 'public', name: 'develop', version: 1, hash: workflowArchiveHash(v1) }, dirOf), null, 'a built-in name: not selectable');
  assert.equal(pinnedLane(set, 'develop', { source: 'builtin', name: 'develop' }, dirOf)?.name, 'develop');
  assert.equal(pinnedLane(set, 'pub', { source: 'builtin', name: 'pub' }, dirOf), null, 'a built-in pin this release lacks');
});
