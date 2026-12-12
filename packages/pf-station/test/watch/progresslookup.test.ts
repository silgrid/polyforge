// progresslookup.test.ts — the caller half of the cross-machine query face (polyforge#286 dev.29 E3). Go:
// internal/polyforge/daemon/progresslookup_test.go (its 15 Tests) and landing_lock_projection_test.go
// TestLandingLockRemotePartialSnapshot — the fixed remote decision order: local hits never depend on aihub,
// queued/terminal work items answer only hub data or the pointer, a remote holder's snapshot carries holder_machine,
// every typed branch surfaces instead of fabricating stale data (Q3: a stale or unanswering holder with landing-lock
// evidence answers the lock-only partial snapshot), and the remote-snapshot cache (A3). Go drives the watch and
// artifact routes over the daemon's socket; here through the station Router (fixtures' station). Go's direct
// maybeRemoteSnapshot / remoteSnapCache calls call the TS exports. Go's step-process UDS peer is a step token.
// Not ported: TestRemoteFacesRefuseStepProcess's POST /messages/{id}/analyze leg — the TS station cut that row
// (cut-list D2); the case pins the cut instead.

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { GoRawJSON } from '../../../kernel/src/index.ts';
import { api, decode, marshal, protocol } from '../../../contract/index.ts';
import { AihubError } from '@polyforge/hub';
import { PfError } from '@polyforge/kernel';
import type { runtime } from '@polyforge/pf-engine/seams';
import { STATION_ROUTES } from '../../../../apps/station/src/engine/station.ts';
import type { WatchHubContext, WatchCtx, WatchFace } from '../../src/watch/index.ts';
import { RemoteSnapCache, maybeRemoteSnapshot, remoteSnapCap, remoteSnapTTL } from '../../src/watch/progresslookup.ts';
import { T, dec, fakeCell, fakeHub, fakeRT, jobInfo, json, station, stepIdentity, tempDir, testFns, workItem } from './fixtures.ts';

type TestCtx = { after(fn: () => unknown): void };

/** Go fakeFace: the Cell's signed machine face; progressQuery counts its calls and answers ans, or throws err. */
class FakeFace implements WatchFace {
  calls = 0;
  lastWI = '';
  lastRel = '';
  ans: api.QueryAnswerBody | null = null;
  err: Error | null = null;

  async inbox(): Promise<api.MachineInbox> {
    return { queries: null, messages: null };
  }

  async answerQuery(): Promise<void> {}

  async progressQuery(wi: string, artifactPath: string): Promise<api.QueryAnswerBody> {
    this.calls++;
    this.lastWI = wi;
    this.lastRel = artifactPath;
    if (this.err !== null) throw this.err;
    if (this.ans === null) throw new Error('fakeFace: no answer scripted');
    return this.ans;
  }
}

/**
 * Go newTestDaemon (+ enableFace when face): one Cell (machine m-test) over a mutable hub record list (Go td.hub's
 * status/updatedAt/slugs maps) and a mutable job list (Go submitClaim adds one). TS fakeHub answers CORE-404 for an
 * id it has no record of, where Go's fake answers a running one: a case names every record it reads.
 */
interface Rig {
  cell: WatchHubContext;
  items: api.WorkItem[];
  jobs: runtime.JobInfo[];
  face: FakeFace;
}

function rig(opts: { face?: boolean; hub?: WatchHubContext['hub'] } = {}): Rig {
  const items: api.WorkItem[] = [];
  const jobs: runtime.JobInfo[] = [];
  const face = new FakeFace();
  const cell = fakeCell({
    machineID: 'm-test',
    rt: fakeRT(jobs),
    hub: opts.hub ?? fakeHub(items),
    statusJobs: async () => jobs.map((j) => ({ work_item_id: j.workItem, slug: j.slug, status: j.state })),
    face: () => (opts.face === true ? face : null),
    faceAvailable: () => opts.face === true,
  });
  return { cell, items, jobs, face };
}

/** Go setHub (and td.hub.status[wi] = status): wi's record at aihub, created on first use. */
function setHub(r: Rig, wi: string, status: string, updatedAt = '', slug = ''): api.WorkItem {
  let it = r.items.find((i) => i.id === wi);
  if (it === undefined) r.items.push((it = workItem({ id: wi })));
  it.status = status;
  it.updated_at = updatedAt;
  if (slug !== '') it.slug = slug;
  return it;
}

/** Go submitClaim: wi becomes a live local job with its own capsule directory. */
async function submitClaim(t: TestCtx, r: Rig, wi: string): Promise<string> {
  const capsuleDir = join(await tempDir(t), wi);
  await mkdir(capsuleDir, { recursive: true });
  r.jobs.push(jobInfo({ workItem: wi, capsuleDir }));
  return capsuleDir;
}

/** Go testSnapshot: the holder's snapshot of wi. */
function testSnapshot(wi: string): protocol.WatchSnapshot {
  return { work_item: wi, slug: 'proj#1', known: true, hub_status: 'running', events: null, last_seq: 0 };
}

/** The face's answer relaying the holder m-holder's snapshot of wi (Go json.Marshal(testSnapshot(wi))). */
function holderAnswer(wi: string): api.QueryAnswerBody {
  return { holder_machine: 'm-holder', snapshot: new GoRawJSON(marshal(protocol.WatchSnapshot, testSnapshot(wi))) };
}

/** A settable clock (Go remoteCacheDaemon's: time.Unix(1_700_000_000, 0) and advance). */
function clock(): { now: () => Date; advance(ms: number): void } {
  let at = 1_700_000_000_000;
  return { now: () => new Date(at), advance: (ms) => void (at += ms) };
}

/** Go remoteCacheDaemon: a Cell whose face answers wi's holder snapshot, whose station runs on the returned clock, and whose hub says wi is running. */
function remoteCacheStation(wi: string): { r: Rig; st: ReturnType<typeof station>; advance(ms: number): void } {
  const r = rig({ face: true });
  r.face.ans = holderAnswer(wi);
  setHub(r, wi, 'running');
  const c = clock();
  return { r, st: station(r.cell, { now: c.now }), advance: c.advance };
}

/** Go pollRemote / td.client.WatchSnapshot: one watcher poll of wi; it answers the snapshot. */
async function poll(st: ReturnType<typeof station>, wi: string, after = 0): Promise<protocol.WatchSnapshot> {
  const res = await st.get(`/jobs/${wi}/watch?after=${after}`);
  assert.equal(res.status, 200, `poll ${wi}: ${dec(res.body ?? new Uint8Array())}`);
  return json(res) as protocol.WatchSnapshot;
}

/** The request context of a direct call (Go td.Daemon.maybeRemoteSnapshot). */
function ctxOf(cell: WatchHubContext): WatchCtx {
  return { cell, fns: testFns(), now: () => new Date() };
}

const newSnaps = () => new RemoteSnapCache(remoteSnapTTL, remoteSnapCap);

/** The route's answer decoded as Go's json.Unmarshal into api.ArtifactAnswer (content from base64). */
function artifactOf(res: { body?: Uint8Array }): api.ArtifactAnswer {
  return decode(api.ArtifactAnswer, dec(res.body ?? new Uint8Array()));
}

const text = (b: Uint8Array | string | null | undefined) => (b === null || b === undefined ? '' : Buffer.from(b as Uint8Array).toString('utf8'));

/** Go's step-origin refusal of path for a step of work item wi_st (the UDS pid replaced by the dispatch). */
const stepRefusal = (path: string) =>
  `GET ${path} refused: the caller (step build, spawn 3) belongs to the step process tree of work item wi_st — a step agent must never drive the daemon; only a human session may`;

test('TestWatchRouteRemoteSnapshotCarriesHolder', T, async () => {
  const r = rig({ face: true });
  r.face.ans = holderAnswer('wi_remote');
  setHub(r, 'wi_remote', 'running');
  const snap = await poll(station(r.cell), 'wi_remote');
  assert.ok(snap.holder_machine === 'm-holder' && snap.work_item === 'wi_remote', `relayed snapshot: ${JSON.stringify(snap)}`);
});

test('TestWatchRouteUnknownWIAnswers404', T, async () => {
  const r = rig(); // no record of wi_missing: aihub answers CORE-404
  const res = await station(r.cell).get('/jobs/wi_missing/watch?after=0');
  assert.equal(res.status, 404, 'an unknown WI must be refused, not answered with an empty snapshot');
  assert.deepEqual(json(res), { code: 'CORE-404', detail: 'work item wi_missing is unknown or unreadable at aihub' });
});

test('TestMaybeRemoteTypedBranches', T, async () => {
  for (const code of ['CORE-504', 'CORE-410', 'CORE-501', 'CORE-503']) {
    const r = rig({ face: true });
    const faceErr = new AihubError(code, 'typed');
    r.face.err = faceErr;
    setHub(r, 'wi_b', 'running');
    const item = await r.cell.hub.getWorkItem('wi_b');
    const local: protocol.WatchSnapshot = {
      work_item: 'wi_b',
      known: false,
      events: [],
      last_seq: 0,
      landing_lock: { state: 'waiting', keys: [{ repo: 'github.com/o/app', branch: 'main', position: 2 }] },
    };
    if (code === 'CORE-504' || code === 'CORE-503') {
      // Q3: the progress is unavailable but the lock is readable: a lock-only partial snapshot, never a typed error
      // and never a fabricated known=true.
      const got = await maybeRemoteSnapshot(ctxOf(r.cell), newSnaps(), item, local);
      assert.ok(
        got.lock_only === true && got.progress_error === code && !got.known && (got.execution ?? null) === null,
        `${code}: want the lock-only partial snapshot, got ${JSON.stringify(got)}`,
      );
      continue;
    }
    let thrown: unknown = null;
    try {
      await maybeRemoteSnapshot(ctxOf(r.cell), newSnaps(), item, local);
    } catch (e) {
      thrown = e;
    }
    assert.ok(thrown !== null, `${code}: want the typed error, got none`);
    // Go asCode is a type assertion, not errors.As: the face's own typed error surfaces unwrapped
    assert.ok(thrown === faceErr && thrown instanceof PfError && thrown.code === code, `${code}: got ${String(thrown)}`);
  }
});

test('TestMaybeRemoteLocalAnswerKeepsLocalSnapshot', T, async () => {
  const r = rig({ face: true });
  r.face.ans = { local: true, holder_machine: 'm-test' };
  setHub(r, 'wi_local', 'running');
  const item = await r.cell.hub.getWorkItem('wi_local');
  const local: protocol.WatchSnapshot = { work_item: 'wi_local', known: false, events: [], last_seq: 0 };
  const got = await maybeRemoteSnapshot(ctxOf(r.cell), newSnaps(), item, local);
  assert.ok(got.work_item === 'wi_local' && (got.holder_machine ?? '') === '' && !got.known, `the local registered-window snapshot changed: ${JSON.stringify(got)}`);
});

test('TestMaybeRemoteQueuedTerminalNeverRelays', T, async () => {
  for (const st of ['done', 'failed', 'canceled', 'ready', 'paused']) {
    const r = rig({ face: true });
    setHub(r, 'wi_closed', st);
    const item = await r.cell.hub.getWorkItem('wi_closed');
    const local: protocol.WatchSnapshot = { work_item: 'wi_closed', known: false, events: [], last_seq: 0 };
    const got = await maybeRemoteSnapshot(ctxOf(r.cell), newSnaps(), item, local);
    assert.ok((got.holder_machine ?? '') === '' && r.face.calls === 0, `${st} must answer from hub data, not the relay: ${JSON.stringify(got)} calls=${r.face.calls}`);
  }
});

// --- artifact route through the station Router ---------------------------------------------------------------------

test('TestArtifactRouteLocalHitDoesNotNeedAihub', T, async (t) => {
  // aihub is down: every read fails with a transport-class error (Go probeFails = 100); the local hit must still answer.
  const down = {
    ...fakeHub(),
    getWorkItem: async () => {
      throw new Error('connection refused');
    },
  } as WatchHubContext['hub'];
  const r = rig({ hub: down });
  const capsuleDir = await submitClaim(t, r, 'wi_localart');
  await mkdir(join(capsuleDir, 'artifacts'), { recursive: true });
  await writeFile(join(capsuleDir, 'artifacts', 'note.txt'), 'local content');
  const res = await station(r.cell).get('/jobs/wi_localart/artifact?path=' + encodeURIComponent('note.txt'));
  assert.equal(res.status, 200, `local artifact read: ${dec(res.body ?? new Uint8Array())}`);
  assert.equal(text(artifactOf(res).content), 'local content');
});

test('TestArtifactRouteQueuedTerminalAnswersPointerOnly', T, async () => {
  const r = rig({ face: true });
  setHub(r, 'wi_done', 'done', '', 'proj#2');
  const res = await station(r.cell).get('/jobs/wi_done/artifact?path=' + encodeURIComponent('spec.md'));
  assert.equal(res.status, 200, `queued/terminal pointer: ${dec(res.body ?? new Uint8Array())}`);
  const ans = artifactOf(res);
  assert.ok(ans.pointer === true && text(ans.content).length === 0, `queued/terminal must answer the pointer only: ${JSON.stringify(json(res))}`);
  assert.deepEqual(json(res), { work_item: 'wi_done', slug: 'proj#2', status: 'done', pointer: true, path: 'spec.md' });
  assert.equal(r.face.calls, 0, 'a queued/terminal artifact went through the relay');
});

test('TestArtifactRouteRemoteRelay', T, async () => {
  const r = rig({ face: true });
  r.face.ans = { holder_machine: 'm-holder', artifact: { work_item: 'wi_remote', path: 'spec.md', content: Buffer.from('remote content') } };
  setHub(r, 'wi_remote', 'running');
  const res = await station(r.cell).get('/jobs/wi_remote/artifact?path=' + encodeURIComponent('spec.md'));
  assert.equal(res.status, 200, `remote artifact: ${dec(res.body ?? new Uint8Array())}`);
  assert.equal(text(artifactOf(res).content), 'remote content');
  assert.ok(r.face.calls === 1 && r.face.lastRel === 'spec.md', `relay call: calls=${r.face.calls} rel=${JSON.stringify(r.face.lastRel)}`);
});

// A step process is refused BEFORE any remote query leaves the station, on watch and artifact (analyze: cut).
test('TestRemoteFacesRefuseStepProcess', T, async () => {
  const r = rig({ face: true });
  r.face.ans = { holder_machine: 'm-holder', snapshot: new GoRawJSON('{}') };
  setHub(r, 'wi_remote', 'running');
  const st = station(r.cell);
  for (const [path, routePath] of [
    ['/jobs/wi_remote/watch', '/jobs/wi_remote/watch'],
    ['/jobs/wi_remote/artifact?path=spec.md', '/jobs/wi_remote/artifact'],
  ]) {
    const res = await st.get(path!, stepIdentity('wi_st'));
    assert.equal(res.status, 403, `GET ${path} from a step process was not refused: ${dec(res.body ?? new Uint8Array())}`);
    assert.deepEqual(json(res), { code: 'DAEMON-403', detail: stepRefusal(routePath!) });
  }
  // Go's third leg, POST /messages/msg_1/analyze: the TS station has no such row (cut-list D2), so no step reaches it.
  assert.ok(!STATION_ROUTES.some((c) => c.path === '/messages/{id}/analyze'), 'POST /messages/{id}/analyze is not a station row');
  assert.equal(r.face.calls, 0, `a step process routed ${r.face.calls} remote queries`);
});

// A3: a resident watcher polls every 2 s; N polls well inside the cache TTL relay exactly once, and every one of
// them answers the holder's snapshot.
test('TestWatchRouteRelaysOncePerCacheTTL', T, async () => {
  const { r, st } = remoteCacheStation('wi_cached');
  for (let i = 0; i < 5; i++) {
    const snap = await poll(st, 'wi_cached', i);
    assert.ok(snap.holder_machine === 'm-holder' && snap.work_item === 'wi_cached', `poll ${i + 1} answered ${JSON.stringify(snap)}, want the holder's snapshot`);
  }
  assert.equal(r.face.calls, 1, `5 polls inside the cache TTL relayed ${r.face.calls} times, want 1`);
});

// A3: a poll after the TTL relays again, and inside the TTL any aihub-visible change of the WI — a status change
// (running -> blocked, still remote) or a new updated_at — relays instead of serving the entry.
test('TestRemoteSnapshotCacheTTLAndKey', T, async () => {
  const { r, st, advance } = remoteCacheStation('wi_ttl');
  setHub(r, 'wi_ttl', 'running', 't1');
  await poll(st, 'wi_ttl');
  advance(remoteSnapTTL - 1);
  const snap = await poll(st, 'wi_ttl');
  assert.ok(snap.holder_machine === 'm-holder' && r.face.calls === 1, `a poll inside the TTL relayed (calls=${r.face.calls}) or lost the holder snapshot: ${JSON.stringify(snap)}`);
  advance(1);
  await poll(st, 'wi_ttl');
  assert.equal(r.face.calls, 2, 'a poll at the TTL served the cache');
  setHub(r, 'wi_ttl', 'parked', 't1');
  await poll(st, 'wi_ttl');
  assert.equal(r.face.calls, 3, 'a status change inside the TTL served the cache');
  setHub(r, 'wi_ttl', 'parked', 't2');
  await poll(st, 'wi_ttl');
  assert.equal(r.face.calls, 4, 'a new updated_at inside the TTL served the cache');
  await poll(st, 'wi_ttl');
  assert.equal(r.face.calls, 4, 'an unchanged WI inside the TTL relayed');
});

// A3: a WI the local side knows is not remote — paused, queued or terminal at aihub, or now a local job — never reads
// the cache: it answers the local snapshot without a relay, and its entry is gone, so a later remote poll relays afresh.
test('TestRemoteSnapshotCacheBypassedForLocalOrClosedWI', T, async (t) => {
  for (const status of ['paused', 'ready', 'done', 'failed', 'canceled']) {
    const { r, st } = remoteCacheStation('wi_closed');
    setHub(r, 'wi_closed', 'running', 't1');
    await poll(st, 'wi_closed'); // primes the cache
    setHub(r, 'wi_closed', status, 't1');
    const snap = await poll(st, 'wi_closed');
    assert.ok((snap.holder_machine ?? '') === '' && r.face.calls === 1, `${status}: answered ${JSON.stringify(snap)} with ${r.face.calls} relays, want the local snapshot and no new relay`);
    setHub(r, 'wi_closed', 'running', 't1');
    await poll(st, 'wi_closed');
    assert.equal(r.face.calls, 2, `${status}: the entry survived the bypass (want a fresh relay)`);
  }

  const { r, st } = remoteCacheStation('wi_becomes_local');
  await poll(st, 'wi_becomes_local'); // primes the cache
  await submitClaim(t, r, 'wi_becomes_local');
  const snap = await poll(st, 'wi_becomes_local');
  assert.ok(snap.known && (snap.holder_machine ?? '') === '' && r.face.calls === 1, `a WI now held locally answered ${JSON.stringify(snap)} with ${r.face.calls} relays, want the local job's snapshot`);
});

// A3: a failed relay is never stored — the next poll asks the holder again — and the first success after it is cached.
test('TestRemoteSnapshotErrorsAreNotCached', T, async () => {
  const { r, st } = remoteCacheStation('wi_err');
  const ans = r.face.ans;
  r.face.ans = null;
  r.face.err = new AihubError('CORE-503', 'holder did not answer');
  for (let i = 1; i <= 2; i++) {
    const res = await st.get('/jobs/wi_err/watch?after=0');
    assert.notEqual(res.status, 200, `failed relay ${i} answered no error`);
    assert.deepEqual(json(res), { code: 'CORE-503', detail: 'holder did not answer' });
    assert.equal(r.face.calls, i, `failed relay ${i}: an error was cached`);
  }
  r.face.ans = ans;
  r.face.err = null;
  await poll(st, 'wi_err');
  await poll(st, 'wi_err');
  assert.equal(r.face.calls, 3, 'after recovery: want 3 (one relay, then the cache)');
});

// A3: artifacts are fetched on demand, so every remote artifact read relays — the progress cache (primed here) never
// answers one.
test('TestArtifactRouteIsNotCached', T, async () => {
  const { r, st } = remoteCacheStation('wi_art');
  await poll(st, 'wi_art');
  r.face.ans = { holder_machine: 'm-holder', artifact: { work_item: 'wi_art', path: 'spec.md', content: Buffer.from('remote content') } };
  for (let i = 1; i <= 2; i++) {
    const res = await st.get('/jobs/wi_art/artifact?path=' + encodeURIComponent('spec.md'));
    assert.equal(res.status, 200, `artifact read ${i}: ${dec(res.body ?? new Uint8Array())}`);
  }
  assert.ok(r.face.calls === 3 && r.face.lastRel === 'spec.md', `artifact reads: calls=${r.face.calls} rel=${JSON.stringify(r.face.lastRel)}, want 1 progress + 2 artifact relays`);
});

// A3: the cache never holds more than its cap — the oldest entry goes — and a store sweeps every expired entry.
test('TestRemoteSnapCacheBoundedMemory', T, () => {
  let now = 1_700_000_000_000;
  const c = new RemoteSnapCache(10_000, 2, () => new Date(now));
  const item = (id: string) => workItem({ id, status: 'running' });
  const snapOf = (id: string): protocol.WatchSnapshot => ({ work_item: id, known: false, events: null, last_seq: 0 });
  for (const id of ['a', 'b', 'c']) {
    c.put(item(id), snapOf(id));
    now += 1000;
  }
  const a = c.get(item('a'));
  assert.ok(a === null && c.entries.size === 2, `the cap did not evict the oldest entry: ${c.entries.size} entries, a cached=${a !== null}`);
  assert.notEqual(c.get(item('c')), null, 'the newest entry was evicted');
  now += 60_000;
  c.put(item('d'), snapOf('d'));
  assert.equal(c.entries.size, 1, 'a store left more than the fresh entry (expired entries swept)');
});

// landing_lock_projection_test.go: a remote progress failure keeps the independently readable lock with a controlled
// progress_error (Q3); gone and unsupported still answer their typed errors.
test('TestLandingLockRemotePartialSnapshot', T, async () => {
  /** Go landingFixture: a running work item waiting at pos on a landing lock. */
  const landingFixture = (wi: string, pos: number): api.WorkItem => {
    const now = new Date().toISOString();
    return workItem({
      id: wi,
      slug: 'alpha#1',
      status: 'running',
      landing_lock: { state: 'waiting', observed_at: now, as_of: now, keys: [{ repo: 'github.com/o/app', branch: 'epic/245', position: pos, since: now }] },
    });
  };
  for (const code of ['CORE-504', 'CORE-503']) {
    const r = rig({ face: true });
    r.face.err = new AihubError(code, 'typed');
    const item = landingFixture('wi_remote_lock', 4);
    r.items.push(item);
    const local: protocol.WatchSnapshot = { work_item: item.id, slug: item.slug, known: false, landing_lock: item.landing_lock, events: [], last_seq: 0 };
    const got = await maybeRemoteSnapshot(ctxOf(r.cell), newSnaps(), item, local);
    assert.ok(
      got.lock_only === true &&
        got.progress_error === code &&
        !got.known &&
        (got.execution ?? null) === null &&
        got.landing_lock != null &&
        got.landing_lock.keys?.[0]?.position === 4,
      `${code}: partial snapshot = ${JSON.stringify(got)}`,
    );
  }
  // gone and unsupported still answer their typed errors: nothing about the ticket is readable enough to project.
  for (const code of ['CORE-410', 'CORE-501']) {
    const r = rig({ face: true });
    r.face.err = new AihubError(code, 'typed');
    const item = landingFixture('wi_gone', 1);
    const local: protocol.WatchSnapshot = { work_item: item.id, known: false, events: [], last_seq: 0 };
    await assert.rejects(maybeRemoteSnapshot(ctxOf(r.cell), newSnaps(), item, local), { code }, `${code}: must keep the typed error`);
  }
});
