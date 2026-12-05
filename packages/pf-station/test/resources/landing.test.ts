// landing.test.ts — the landing-lease manager, its watch cache and the forge binding (polyforge#286 dev.29 E4; Go:
// internal/polyforge/daemon/{landing,landingcache,forge}.go). Go tests ported by name: landing_test.go,
// landing_server_time_test.go; the G2 precondition (two work items contend for one landing lease: FIFO queueing and
// re-entry) runs two stations' managers against one fake server with the real server's queue semantics.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LeaseJournal } from '@polyforge/pf-core/aihub';
import type { api } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/pf-core/errors';
import type { driver } from '@polyforge/pf-engine/seams';
import {
  LeaseManager,
  LeaseSnapCache,
  cellForge,
  claimRepoName,
  intervalLeasesOf,
  isLeaseGone,
  leaseJournalFile,
  leaseKind,
  leaseRepos,
  newLeaseManagerIf,
  originIdentity,
  targetBranchOf,
  type LeaseHub,
} from '@polyforge/pf-station/resources';

const T = { timeout: 30_000 };
const never = new AbortController().signal;

/** The temp dirs go once every test (and its release hooks) ran: a release still landing writes the journal. */
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
function tempDir(_t: unknown): string {
  const d = mkdtempSync(join(tmpdir(), 'e4-landing-'));
  dirs.push(d);
  return d;
}

/** Go landingCapsule: a capsule whose fixed target branch is epic/7. */
function landingCapsule(t: { after(fn: () => void): void }): string {
  const dir = tempDir(t);
  mkdirSync(join(dir, 'runtime-state'), { recursive: true });
  writeFileSync(join(dir, 'runtime-state', 'target-branch.json'), '{"target":"epic/7"}');
  return dir;
}

/** Go fakeLeaseHub: a request is queued on its first poll and granted on its second. */
class FakeLeaseHub implements LeaseHub {
  grants = new Map<string, api.LeaseGrant>();
  queued = new Set<string>();
  releases: api.LeaseRelease[] = [];
  acquires: api.LeaseAcquire[] = [];
  renews = 0;
  lookups = 0;
  renewErr: Error | null = null;
  refuse = new Set<string>();

  async acquireLease(_kind: string, req: api.LeaseAcquire): Promise<api.LeaseGrant> {
    this.acquires.push(req);
    if (this.refuse.has(req.repo ?? '')) throw new Error('the hub is unreachable');
    const g = this.grants.get(req.request_id);
    if (g !== undefined) return { kind: leaseKind, key: g.key, request_id: req.request_id, status: 'held' };
    if (!this.queued.has(req.request_id)) {
      this.queued.add(req.request_id);
      return { kind: leaseKind, key: 'k/' + req.repo, request_id: req.request_id, status: 'queued', position: 1 };
    }
    const grant: api.LeaseGrant = { kind: leaseKind, key: 'k/' + req.repo, request_id: req.request_id, status: 'granted', token: 'tok-' + req.repo };
    this.grants.set(req.request_id, grant);
    return grant;
  }
  async renewLease(_kind: string, req: api.LeaseRenew): Promise<api.LeaseGrant> {
    this.renews++;
    if (this.renewErr !== null) throw this.renewErr;
    return { kind: leaseKind, key: req.key, request_id: req.request_id, status: 'granted' };
  }
  async releaseLease(_kind: string, req: api.LeaseRelease): Promise<api.LeaseGrant> {
    this.releases.push(req);
    this.grants.delete(req.request_id);
    return { kind: leaseKind, key: req.key, request_id: req.request_id, status: 'released' };
  }
  async lookupLease(requestID: string): Promise<api.LeaseGrant> {
    this.lookups++;
    const g = this.grants.get(requestID);
    if (g !== undefined) return g;
    throw new PfError('LEASE_NOT_QUEUED', 'no such request');
  }
}

function manager(t: { after(fn: () => void): void }, hub: LeaseHub, opts: { renewEveryMs?: number } = {}): [LeaseManager, string] {
  const journalPath = join(tempDir(t), leaseJournalFile);
  return [new LeaseManager(hub, journalPath, { pollMs: 1, ...opts }), journalPath];
}

test('TestLandingHoldRenewsAndReleases', T, async (t) => {
  const hub = new FakeLeaseHub();
  const [l, journalPath] = manager(t, hub);
  const positions: number[] = [];
  const hold = await l.hold(never, 'wi_1', landingCapsule(t), ['o/app', 'o/lib'], (q) => void positions.push(q.position));
  assert.equal(positions[0], 1, 'the first position announced');
  assert.equal((await new LeaseJournal(journalPath).entries()).length, 2);
  await hold.check(never);
  assert.equal(hub.renews, 2, 'one renew per repository');
  hold.release();
  await l.drained();
  assert.equal(hub.releases.length, 2);
  for (const r of hub.releases) assert.notEqual(r.token ?? '', '', 'the holder released without its token');
  assert.deepEqual(await new LeaseJournal(journalPath).entries(), []);
});

test('TestLandingCheckRefusesAfterLoss', T, async (t) => {
  const hub = new FakeLeaseHub();
  const [l] = manager(t, hub);
  const hold = await l.hold(never, 'wi_1', landingCapsule(t), ['o/app'], null);
  t.after(async () => {
    hold.release();
    await l.drained();
  });
  hub.renewErr = new Error('the token does not match the lease holder');
  await assert.rejects(l.check(never, 'wi_1', 'o/app'), /^WrappedError: the landing lock of wi_1 was lost \(renewing o\/app\): the token does not match the lease holder$/);
  assert.ok(hold.err() !== null);
  hub.renewErr = null; // a late success never revives the void cycle
  await assert.rejects(l.check(never, 'wi_1', 'o/app'), /was lost/);
  await assert.rejects(l.check(never, 'wi_1', 'o/other'), /was lost/);
  await assert.rejects(l.check(never, 'wi_2', 'o/app'), /^Error: the landing lock of wi_2 is not held by this daemon: no merge may run$/);
});

test('TestLandingRecoveryReleasesBeforeNewCycles', T, async (t) => {
  const hub = new FakeLeaseHub();
  const [l, journalPath] = manager(t, hub);
  await new LeaseJournal(journalPath).add({ request_id: 'lr_old', kind: leaseKind, work_item: 'wi_1', cycle: 'lc_old' });
  hub.grants.set('lr_old', { kind: leaseKind, key: 'k/o/app', request_id: 'lr_old', status: 'held' });
  const hold = await l.hold(never, 'wi_1', landingCapsule(t), ['o/app'], null);
  t.after(async () => {
    hold.release();
    await l.drained();
  });
  assert.equal(hub.lookups, 1);
  const recovered = hub.releases.find((r) => r.request_id === 'lr_old');
  assert.deepEqual(recovered, { key: 'k/o/app', request_id: 'lr_old', work_item: 'wi_1' }, 'released by request id, no token');
  assert.ok(!(await new LeaseJournal(journalPath).entries()).some((e) => e.request_id === 'lr_old'));
});

test('TestLandingRecoveryBlocksOnUnknownState', T, async (t) => {
  const hub = new FakeLeaseHub();
  const [l, journalPath] = manager(t, hub);
  await new LeaseJournal(journalPath).add({ request_id: 'lr_lost', work_item: 'wi_1' });
  // a request the server no longer knows (LEASE_NOT_QUEUED: expired) does not block
  const hold = await l.hold(never, 'wi_1', landingCapsule(t), ['o/app'], null);
  hold.release();
  await l.drained();
  // a transport failure does: the journal is kept and no new lease is requested
  const hub2 = new FakeLeaseHub();
  hub2.lookupLease = async () => {
    throw new Error('connection refused');
  };
  const l2 = new LeaseManager(hub2, journalPath, { pollMs: 1 });
  await new LeaseJournal(journalPath).add({ request_id: 'lr_unsure', work_item: 'wi_9' });
  await assert.rejects(
    l2.hold(never, 'wi_1', landingCapsule(t), ['o/app'], null),
    /^Error: the landing-lock recovery of request lr_unsure \(work item wi_9\) could not be confirmed: connection refused; the daemon holds no new lease until it is$/,
  );
  assert.equal(hub2.acquires.length, 0);
});

test('TestLandingHoldRepoReleasesOne', T, async (t) => {
  const hub = new FakeLeaseHub();
  const [l, journalPath] = manager(t, hub);
  const release = await l.holdRepo(never, 'wi_1', landingCapsule(t), 'app');
  await l.check(never, 'wi_1', 'app');
  release();
  release(); // idempotent
  await l.drained();
  assert.equal(hub.releases.length, 1);
  assert.deepEqual(await new LeaseJournal(journalPath).entries(), []);
  await assert.rejects(l.check(never, 'wi_1', 'app'), /is not held by this daemon/);
});

test('TestLandingHoldJournalsBeforeGrant', T, async (t) => {
  const hub = new FakeLeaseHub();
  const [l, journalPath] = manager(t, hub);
  let journaled: string[] = [];
  const orig = hub.acquireLease.bind(hub);
  hub.acquireLease = async (kind, req) => {
    journaled = (await new LeaseJournal(journalPath).entries()).map((e) => e.request_id ?? '');
    return orig(kind, req);
  };
  const hold = await l.hold(never, 'wi_1', landingCapsule(t), ['app'], null);
  t.after(async () => {
    hold.release();
    await l.drained();
  });
  assert.equal(journaled.length, 1, 'the request id is journaled before the first acquire');
  const entries = await new LeaseJournal(journalPath).entries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.work_item, 'wi_1');
  assert.match(entries[0]!.request_id ?? '', /^lr_[0-9a-f]{32}$/);
  assert.match(entries[0]!.cycle ?? '', /^lc_[0-9a-f]{16}$/);
});

test('TestLandingEventsTakeTheServerQueueFacts', T, async (t) => {
  const hub = new FakeLeaseHub();
  let polls = 0;
  hub.acquireLease = async (_kind, req) => {
    polls++;
    if (polls === 1) return { kind: leaseKind, key: 'k/' + req.repo, request_id: req.request_id, status: 'queued', position: 1 };
    return { kind: leaseKind, key: 'k/' + req.repo + '\nepic/7', request_id: req.request_id, status: 'granted', token: 'tok', held_since: '2026-11-25T00:00:12Z', queued_ms: 12000 };
  };
  const [l] = manager(t, hub);
  const hold = await l.hold(never, 'wi_1', landingCapsule(t), ['o/app'], null);
  t.after(async () => {
    hold.release();
    await l.drained();
  });
  const keys = hold.keys();
  assert.equal(keys.length, 1);
  assert.equal(keys[0]!.queuedMs, 12000);
  assert.equal(keys[0]!.since?.toISOString(), '2026-11-25T00:00:00.000Z');
  assert.equal(keys[0]!.branch, 'epic/7');
  assert.equal(keys[0]!.position, 1);
  assert.match(hold.cycle(), /^lc_/);
});

test('the renew loop renews on its period and a failure voids the cycle (Q7)', T, async (t) => {
  const hub = new FakeLeaseHub();
  const [l] = manager(t, hub, { renewEveryMs: 10 });
  const hold = await l.hold(never, 'wi_1', landingCapsule(t), ['o/app'], null);
  t.after(async () => {
    hold.release();
    await l.drained();
  });
  while (hub.renews < 2) await new Promise((r) => setTimeout(r, 5));
  hub.renewErr = new Error('expired');
  while (hold.err() === null) await new Promise((r) => setTimeout(r, 5));
  assert.match(hold.err()!.message, /^the landing lock of wi_1 was lost \(renewing o\/app\): expired$/);
  const after = hub.renews;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(hub.renews, after, 'the loop stops at the first failure');
  // a lost cycle is never revived: the same work item cannot hold until its holder releases
  await assert.rejects(l.hold(never, 'wi_1', landingCapsule(t), ['o/app'], null), /was lost/);
  hold.release();
  hub.renewErr = null;
  const again = await l.hold(never, 'wi_1', landingCapsule(t), ['o/app'], null);
  assert.equal(again.err(), null);
  again.release();
  await l.drained();
});

test('hold: a failed acquire releases what the cycle already holds; an abort withdraws the queued request', T, async (t) => {
  const hub = new FakeLeaseHub();
  hub.refuse.add('o/zzz');
  const [l, journalPath] = manager(t, hub);
  await assert.rejects(l.hold(never, 'wi_1', landingCapsule(t), ['o/app', 'o/zzz'], null), /^WrappedError: the landing lock of o\/zzz\/epic\/7: the hub is unreachable$/);
  assert.deepEqual(hub.releases.map((r) => [r.request_id.slice(0, 3), r.token ?? '']), [['lr_', ''], ['lr_', 'tok-o/app']]);
  assert.deepEqual(await new LeaseJournal(journalPath).entries(), []);
  // an aborted wait withdraws its queued request by id
  const slow = new LeaseManager(hub, journalPath, { pollMs: 60_000 });
  const ac = new AbortController();
  const p = slow.holdRepo(ac.signal, 'wi_2', landingCapsule(t), 'o/app');
  while (hub.acquires.filter((a) => a.work_item === 'wi_2').length === 0) await new Promise((r) => setTimeout(r, 2));
  ac.abort(new Error('stop'));
  await assert.rejects(p, /^Error: stop$/);
  assert.equal(hub.releases.at(-1)?.work_item, 'wi_2');
  assert.equal(hub.releases.at(-1)?.key, 'k/o/app');
});

test('the nil manager refuses with Go\'s nil-receiver wording', T, async () => {
  assert.equal(newLeaseManagerIf(null, '/nowhere'), null);
  const none = intervalLeasesOf(null);
  await assert.rejects(none.hold(never, 'wi', '/x', ['a'], null), /^Error: this daemon has no aihub client for the landing lock: upgrade or configure the daemon's aihub connection$/);
  await assert.rejects(none.holdRepo(never, 'wi', '/x', 'a'), /no aihub client/);
  await assert.rejects(none.check(never, 'wi', 'a'), /^Error: this daemon has no aihub client for the landing lock$/);
  none.release('wi');
});

test('leaseRepos and isLeaseGone', T, () => {
  assert.deepEqual(leaseRepos(['o/lib', '', 'o/app', 'o/lib']), ['o/app', 'o/lib']);
  assert.ok(isLeaseGone(new PfError('LEASE_LOST', 'x')));
  assert.ok(isLeaseGone(new Error('wrapped', { cause: new PfError('CORE-404', 'x') })));
  assert.ok(!isLeaseGone(new PfError('CORE-500', 'x')));
  assert.ok(!isLeaseGone(new Error('LEASE_NOT_QUEUED')));
});

// ---- G2 precondition: two work items contend for one landing lease -----------------------------------------------

/** The real server's landing queue (internal/aihub/core leases): one holder per key, FIFO, granted on the waiter's own poll. */
class FifoLeaseServer {
  readonly keys = new Map<string, { holder: string | null; token: string; queue: string[]; since: number }>();
  #n = 0;
  hubFor(): LeaseHub {
    return {
      acquireLease: async (_kind, req) => this.#acquire(req),
      renewLease: async (_kind, req) => {
        const k = this.keys.get(req.key);
        if (k === undefined || k.holder !== req.request_id || k.token !== req.token) throw new PfError('LEASE_LOST', 'the token does not match the lease holder');
        return { kind: leaseKind, key: req.key, request_id: req.request_id, status: 'granted' };
      },
      releaseLease: async (_kind, req) => {
        const k = this.keys.get(req.key);
        if (k !== undefined) {
          if (k.holder === req.request_id) k.holder = null;
          k.queue = k.queue.filter((r) => r !== req.request_id);
        }
        return { kind: leaseKind, key: req.key, request_id: req.request_id, status: 'released' };
      },
      lookupLease: async () => {
        throw new PfError('LEASE_NOT_QUEUED', 'no such request');
      },
    };
  }
  #acquire(req: api.LeaseAcquire): api.LeaseGrant {
    const key = `${req.repo}\n${req.branch}`;
    let k = this.keys.get(key);
    if (k === undefined) this.keys.set(key, (k = { holder: null, token: '', queue: [], since: 0 }));
    if (k.holder === req.request_id) return { kind: leaseKind, key, request_id: req.request_id, status: 'held' };
    if (!k.queue.includes(req.request_id)) k.queue.push(req.request_id);
    if (k.holder === null && k.queue[0] === req.request_id) {
      k.queue.shift();
      k.holder = req.request_id;
      k.token = `tok-${++this.#n}`;
      return { kind: leaseKind, key, request_id: req.request_id, status: 'granted', token: k.token, held_since: '2026-12-04T00:00:00Z', queued_ms: 0 };
    }
    return { kind: leaseKind, key, request_id: req.request_id, status: 'queued', position: k.queue.indexOf(req.request_id) + 1 };
  }
}

test('G2 precondition: two work items on two stations queue FIFO for one landing lease and re-enter behind the waiter', T, async (t) => {
  const server = new FifoLeaseServer();
  const a = new LeaseManager(server.hubFor(), join(tempDir(t), leaseJournalFile), { pollMs: 2 });
  const b = new LeaseManager(server.hubFor(), join(tempDir(t), leaseJournalFile), { pollMs: 2 });
  const cap = landingCapsule(t);
  const holdA = await a.hold(never, 'wi_a', cap, ['o/app'], null);
  assert.deepEqual(holdA.keys().map((k) => [k.repo, k.branch, k.position]), [['o/app', 'epic/7', 0]]);
  const seenB: driver.LeaseQueue[] = [];
  let bHeld = false;
  const pB = b.hold(never, 'wi_b', cap, ['o/app'], (q) => void seenB.push(q)).then((h) => {
    bHeld = true;
    return h;
  });
  while (seenB.length < 3) await new Promise((r) => setTimeout(r, 2));
  assert.equal(bHeld, false, 'the waiter was granted while the holder held');
  assert.deepEqual([...new Set(seenB.map((q) => q.position))], [1]);
  assert.equal(seenB[0]!.branch, 'epic/7');
  assert.equal(seenB[0]!.since, null);
  // the holder's re-entry before its release is the same cycle (held): it does not jump the waiter
  await a.check(never, 'wi_a', 'o/app');
  holdA.release();
  const holdB = await pB;
  assert.deepEqual(holdB.keys().map((k) => [k.repo, k.position]), [['o/app', 1]], 'the event position is the first queue position');
  // A re-enters: it queues behind B (FIFO), and is granted only once B releases
  const seenA: driver.LeaseQueue[] = [];
  let aHeld = false;
  const pA = a.hold(never, 'wi_a', cap, ['o/app'], (q) => void seenA.push(q)).then((h) => {
    aHeld = true;
    return h;
  });
  while (seenA.length < 3) await new Promise((r) => setTimeout(r, 2));
  assert.equal(aHeld, false);
  assert.notEqual(seenA[0]!.cycle, holdA.cycle(), 'a re-entry is a new cycle');
  holdB.release();
  const holdA2 = await pA;
  assert.equal(holdA2.err(), null);
  holdA2.release();
  await Promise.all([a.drained(), b.drained()]);
  assert.deepEqual([...server.keys.values()].map((k) => [k.holder, k.queue]), [[null, []]]);
});

test('G2 precondition: the same station\'s release lands before the next hold of that work item asks', T, async (t) => {
  const server = new FifoLeaseServer();
  const m = new LeaseManager(server.hubFor(), join(tempDir(t), leaseJournalFile), { pollMs: 60_000 });
  const cap = landingCapsule(t);
  const first = await m.hold(never, 'wi_a', cap, ['o/app'], null);
  first.release();
  // Go's release returns once the server answered; with a 60 s poll a re-entry racing its own release would hang
  const second = await m.hold(never, 'wi_a', cap, ['o/app'], null);
  assert.equal(second.keys()[0]!.position, 0);
  second.release();
  await m.drained();
});

// ---- the target branch and the forge -------------------------------------------------------------------------------

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=e4', '-c', 'user.email=e4@example.invalid', '-c', 'init.defaultBranch=trunk', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

/** A capsule whose task repo `app` is a clone of a local origin on branch trunk. */
function cloneCapsule(t: { after(fn: () => void): void }): { cap: string; origin: string } {
  const root = tempDir(t);
  const origin = join(root, 'src', 'app.git');
  mkdirSync(origin, { recursive: true });
  git(origin, 'init', '-q');
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'init');
  const cap = join(root, 'capsule');
  mkdirSync(join(cap, 'repos'), { recursive: true });
  git(join(cap, 'repos'), 'clone', '-q', 'file://' + origin, 'app');
  writeFileSync(join(cap, 'capsule.json'), JSON.stringify({ work_item_id: 'wi_1', repos: { app: 'abc' } }));
  return { cap, origin };
}

test('targetBranchOf: the fixed target, else the first task repo\'s origin/HEAD, else refused (Q2)', T, async (t) => {
  assert.equal(await targetBranchOf(landingCapsule(t)), 'epic/7');
  const { cap } = cloneCapsule(t);
  assert.equal(await targetBranchOf(cap), 'trunk');
  mkdirSync(join(cap, 'runtime-state'));
  writeFileSync(join(cap, 'runtime-state', 'target-branch.json'), '{"TARGET":"  release/2 "}'); // Go's case-folded field match
  assert.equal(await targetBranchOf(cap), 'release/2');
  writeFileSync(join(cap, 'runtime-state', 'target-branch.json'), '{"target":"  "}');
  assert.equal(await targetBranchOf(cap), 'trunk');
  await assert.rejects(targetBranchOf(tempDir(t)), /^Error: the ticket has no fixed target branch and no task repo whose default branch answers: the landing lock is not taken \(Q2\)$/);
});

test('cellForge: lockRepo holds the claim repo the merge-lock key names; commandEnv is the station\'s', T, async (t) => {
  const { cap, origin } = cloneCapsule(t);
  const hub = new FakeLeaseHub();
  const [l] = manager(t, hub);
  const forge = cellForge({ commandEnv: () => ['PATH=/usr/bin', 'GH_TOKEN=machine'], leases: intervalLeasesOf(l), wi: 'wi_1', capsuleDir: cap });
  assert.deepEqual(forge.commandEnv(), ['PATH=/usr/bin', 'GH_TOKEN=machine']);
  // the driver's key for a file:// origin is the cleaned path without .git
  const release = await forge.lockRepo(never, originIdentity('file://' + origin));
  assert.equal(hub.acquires[0]!.repo, 'app');
  assert.equal(hub.acquires[0]!.branch, 'trunk');
  await l.check(never, 'wi_1', 'app');
  release();
  await l.drained();
  // a key no clone carries falls back to its last element
  assert.equal(await claimRepoName(cap, 'github.com/o/lib.git'), 'lib');
  assert.equal(await claimRepoName(cap, 'git@github.com:o/tool'), 'tool');
  assert.equal(await claimRepoName(cap, 'plain'), 'plain');
});

test('originIdentity normalizes URLs, scp remotes and local paths', T, () => {
  assert.equal(originIdentity('https://GitHub.com/O/App.git/'), 'github.com/o/app');
  assert.equal(originIdentity('ssh://git@github.com:22/o/app.git'), 'github.com/o/app');
  assert.equal(originIdentity('git@github.com:o/app.git'), 'github.com/o/app');
  assert.equal(originIdentity('file:///srv/git/app.git'), '/srv/git/app');
  assert.equal(originIdentity('/srv/git/./app.git/'), '/srv/git/app');
  assert.equal(originIdentity('  '), '');
});

// ---- the watch cache -----------------------------------------------------------------------------------------------

// Go TestLandingLockCacheNoneNeverBecomesAWait / TestLandingLockCacheBoundaryIsInclusive (the cache half: the age the
// watch face compares with the 15 s window; the projection rules are E3's leaseLockFor)
test('TestLandingLockCacheBoundaryIsInclusive', T, () => {
  let now = 1000;
  const c = new LeaseSnapCache(() => now);
  const stamp = '2026-12-04T00:00:00Z';
  const lock: api.LeaseProjection = { state: 'waiting', observed_at: stamp, as_of: stamp, keys: [{ repo: 'github.com/o/app', branch: 'epic/245', position: 3 }] };
  c.put('wi_cache', lock);
  lock.keys![0]!.position = 9; // the cache holds its own copy
  now += 15_000 - 1000;
  assert.equal(c.get('wi_cache')![1], 14_000);
  now += 1000;
  const [got, age] = c.get('wi_cache')!;
  assert.equal(age, 15_000);
  assert.equal(got.keys![0]!.position, 3);
  got.keys![0]!.position = 7;
  assert.equal(c.get('wi_cache')![0].keys![0]!.position, 3, 'get answers a copy');
  // the server's own observation gap counts
  c.put('wi_gap', { state: 'none', observed_at: '2026-12-04T00:00:00Z', as_of: '2026-12-04T00:00:02.5Z' });
  assert.equal(c.get('wi_gap')![1], 2500);
  assert.equal(c.get('wi_gap')![0].keys, null);
  c.drop('wi_cache');
  assert.equal(c.get('wi_cache'), null);
  c.put('', lock);
  c.put('wi_null', null);
  assert.equal(c.get(''), null);
  assert.equal(c.get('wi_null'), null);
});
