// driver.test.ts — the station's ports under the real driver (polyforge#286 dev.29 E4 with D2d's
// @polyforge/pf-engine/driver/interact): ensureLease/releaseLease hold the interval through LeaseManager and read its
// cycle id and keys off the held group; takeMergeLocks takes the single-dispatch lock through cellForge. The queued
// path of ensureLease and the heavy admission call driver/loop leaves (fact, readWorkItemDoc): those cases turn
// themselves on once D2c's loop is no longer a frozen stub on the integration branch.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as capsule from '@polyforge/pf-core/capsule';
import type { api } from '@polyforge/pf-core/contract';
import { PfError } from '@polyforge/kernel';
import { EvLeaseGranted, EvLeaseQueued, EvLeaseReleased, ensureLease, releaseLease, takeMergeLocks } from '@polyforge/pf-engine/driver/interact';
import { currentSpawnN } from '@polyforge/pf-engine/driver/loop';
import { Workflow, loadExecution, newDriverCore, type DriverCore } from '@polyforge/pf-engine/driver/state';
import type { driver } from '@polyforge/pf-engine/seams';
import { LeaseManager, cellForge, intervalLeasesOf, leaseJournalFile, leaseKind, originIdentity, type LeaseHub } from '@polyforge/pf-station/resources';

const T = { timeout: 30_000 };
const never = new AbortController().signal;

/** Why the D2c-dependent cases wait ("" = the loop is implemented). */
const loopPending = (() => {
  try {
    currentSpawnN({ spawnN: 1 } as DriverCore);
    return false;
  } catch (e) {
    return String((e as Error).message).startsWith('unimplemented') ? 'waiting for D2c driver/loop (still a frozen stub on the integration branch)' : false;
  }
})();

function tempDir(t: TestContext): string {
  const d = mkdtempSync(join(tmpdir(), 'e4-driver-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** The real server's landing queue: one holder per key, FIFO, granted on the waiter's own poll. */
class FifoLeaseServer {
  readonly keys = new Map<string, { holder: string | null; token: string; queue: string[] }>();
  #n = 0;
  hub(): LeaseHub {
    return {
      acquireLease: async (_kind, req) => {
        const key = `${req.repo}\n${req.branch}`;
        let k = this.keys.get(key);
        if (k === undefined) this.keys.set(key, (k = { holder: null, token: '', queue: [] }));
        if (k.holder === req.request_id) return { kind: leaseKind, key, request_id: req.request_id, status: 'held' };
        if (!k.queue.includes(req.request_id)) k.queue.push(req.request_id);
        if (k.holder === null && k.queue[0] === req.request_id) {
          k.queue.shift();
          k.holder = req.request_id;
          k.token = `tok-${++this.#n}`;
          return { kind: leaseKind, key, request_id: req.request_id, status: 'granted', token: k.token, held_since: '2026-12-04T00:00:00Z', queued_ms: 0 };
        }
        return { kind: leaseKind, key, request_id: req.request_id, status: 'queued', position: k.queue.indexOf(req.request_id) + 1 };
      },
      renewLease: async (_kind, req) => ({ kind: leaseKind, key: req.key, request_id: req.request_id, status: 'granted' }),
      releaseLease: async (_kind, req: api.LeaseRelease) => {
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
}

type Logged = { kind: string; body: Record<string, unknown> };

/** One driver over a temp capsule (target branch epic/7): the lane sync → merge → publish, interval [sync, merge]. */
async function driverOf(t: TestContext, wi: string, cfg: Partial<driver.Config>, capsuleDir?: string): Promise<{ d: DriverCore; events: Logged[]; dir: string }> {
  const dir = capsuleDir ?? tempDir(t);
  mkdirSync(join(dir, 'runtime-state'), { recursive: true });
  writeFileSync(join(dir, 'runtime-state', 'target-branch.json'), '{"target":"epic/7"}');
  const events: Logged[] = [];
  const wf = new Workflow({ name: 'e4', steps: [{ id: 'sync' }, { id: 'merge' }, { id: 'publish' }], maxRewinds: 4, lockInterval: { enter: 'sync', exit: 'merge' } });
  const wiInfo: driver.WIInfo = { id: wi, capsuleDir: dir, bundleName: 'e4' };
  const execPath = join(dir, capsule.ExecutionJSON);
  const [exec, existed] = await loadExecution(execPath, wiInfo, wf);
  const d = newDriverCore({
    wi: wiInfo,
    workflow: wf,
    exec,
    execPath,
    initialized: existed,
    claimRepos: ['app'],
    cfg: {
      log: { append: async (_wi, kind, body) => void events.push({ kind, body: body as Record<string, unknown> }) },
      now: () => new Date('2026-12-04T08:00:00Z'),
      spawner: { spawnStep: async () => Promise.reject(new Error('no spawner in this test')) },
      ...cfg,
    },
  });
  return { d, events, dir };
}

test('ensureLease holds the interval through LeaseManager; the events carry its cycle id and keys', T, async (t) => {
  const server = new FifoLeaseServer();
  const m = new LeaseManager(server.hub(), join(tempDir(t), leaseJournalFile), { pollMs: 2 });
  const { d, events } = await driverOf(t, 'wi_a', { intervalLeases: intervalLeasesOf(m) });
  assert.equal(await ensureLease(d, never, 'sync'), false);
  assert.notEqual(d.leaseHold, null);
  const granted = events.find((e) => e.kind === EvLeaseGranted)!;
  assert.match(String(granted.body['cycle_id']), /^lc_[0-9a-f]{16}$/, 'the manager\'s cycle id, not the driver\'s fallback');
  assert.deepEqual(granted.body['keys'], [{ repo: 'app', branch: 'epic/7', position: 0, queued_ms: 0, since: '2026-12-04T00:00:00Z' }]);
  assert.deepEqual(events.map((e) => e.kind), [EvLeaseQueued, EvLeaseGranted], 'an immediate grant still forms the queued→granted pair');
  // inside the interval the held group is kept
  assert.equal(await ensureLease(d, never, 'merge'), false);
  assert.equal(server.keys.get('app\nepic/7')!.holder?.startsWith('lr_'), true);
  // leaving the interval releases it, and the server is free once the release landed
  assert.equal(await ensureLease(d, never, 'publish'), false);
  assert.equal(events.at(-1)!.kind, EvLeaseReleased);
  assert.equal(events.at(-1)!.body['cycle_id'], granted.body['cycle_id']);
  await m.drained();
  assert.equal(server.keys.get('app\nepic/7')!.holder, null);
});

test('ensureLease of a second work item queues FIFO behind the first and is granted once it releases', { ...T, skip: loopPending }, async (t) => {
  const server = new FifoLeaseServer();
  const a = await driverOf(t, 'wi_a', { intervalLeases: intervalLeasesOf(new LeaseManager(server.hub(), join(tempDir(t), leaseJournalFile), { pollMs: 2 })) });
  const b = await driverOf(t, 'wi_b', { intervalLeases: intervalLeasesOf(new LeaseManager(server.hub(), join(tempDir(t), leaseJournalFile), { pollMs: 2 })) });
  await ensureLease(a.d, never, 'sync');
  const pb = ensureLease(b.d, never, 'sync');
  while (!b.events.some((e) => e.kind === EvLeaseQueued)) await new Promise((r) => setTimeout(r, 2));
  assert.equal(b.events.find((e) => e.kind === EvLeaseQueued)!.body['position'], 1);
  assert.equal(b.d.leaseHold, null);
  await releaseLease(a.d, 'left the landing-lock interval');
  assert.equal(await pb, false);
  assert.equal(b.events.at(-1)!.kind, EvLeaseGranted);
  await releaseLease(b.d, 'done');
});

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', ['-c', 'user.name=e4', '-c', 'user.email=e4@example.invalid', '-c', 'init.defaultBranch=trunk', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
}

test('takeMergeLocks takes the single-dispatch lock through cellForge, by claim repo name', T, async (t) => {
  const root = tempDir(t);
  const origin = join(root, 'src', 'app.git');
  mkdirSync(origin, { recursive: true });
  git(origin, 'init', '-q');
  git(origin, 'commit', '-q', '--allow-empty', '-m', 'init');
  const cap = join(root, 'capsule');
  mkdirSync(join(cap, 'repos'), { recursive: true });
  git(join(cap, 'repos'), 'clone', '-q', 'file://' + origin, 'app');
  writeFileSync(join(cap, 'capsule.json'), JSON.stringify({ work_item_id: 'wi_m', repos: { app: 'abc' } }));
  const server = new FifoLeaseServer();
  const m = new LeaseManager(server.hub(), join(tempDir(t), leaseJournalFile), { pollMs: 2 });
  const leases = intervalLeasesOf(m);
  const { d } = await driverOf(t, 'wi_m', { forge: cellForge({ commandEnv: () => [], leases, wi: 'wi_m', capsuleDir: cap }) }, cap);
  const release = await takeMergeLocks(d, never, [originIdentity('file://' + origin)]);
  // the capsule's fixed target (epic/7) wins over the clone's default branch
  assert.equal(server.keys.get('app\nepic/7')!.holder?.startsWith('lr_'), true);
  await leases.check(never, 'wi_m', 'app');
  release();
  await m.drained();
  assert.equal(server.keys.get('app\nepic/7')!.holder, null);
});
