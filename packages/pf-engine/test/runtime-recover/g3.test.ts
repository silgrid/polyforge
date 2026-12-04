// g3.test.ts — gate G3 for the recovery lane (polyforge#286 dev.29 D1e): a real station process (testdata/station.ts:
// the real recovery lane, capsule scene and capsule git; a file-backed hub; a fake driver whose dispatches are real
// setsid agent processes) is killed with SIGKILL — from outside, or at a named crash point through PF_CRASH_AT — and
// the next station process over the same directory must carry every work item to its end with each step committed
// exactly once and handed off (accepted) exactly once, no orphan left alive, one terminal SessionEnd.
//
// A1's K1–K4 (spike/test/e2e.test.ts) rewritten against the TS runtime: K1 kill -9 before the hand-off (the orphan is
// reaped by its journaled pid+starttime, the step re-dispatched under the next spawn), K2 crash once the ledger
// accepted (settled from the ledger, not re-dispatched), K3 crash after the commit (the trailer adopted, no second
// commit), K4 crash with only the call line written (re-dispatched). Then 8 work items under three kill -9s, and the
// runtime's own crash points: bounded.closing, claim.*, seal.*, pause.persisted.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readSpawnJournal } from '@polyforge/pf-core/capsule';
import { scanEnvMarker } from '@polyforge/pf-engine/runtime/proc';
import { loadState } from '@polyforge/pf-engine/runtime/state';
import { readLedger } from './testdata/fakedriver.ts';
import { queueItem, readHub, writeHub } from './testdata/filehub.ts';

const stationScript = fileURLToPath(new URL('./testdata/station.ts', import.meta.url));
const STEPS = ['s1', 's2', 's3'];

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

interface Scene {
  dir: string;
  daemonID: string;
  wis: string[];
  runs: number;
}

async function setup(wis: string[], behavior: Record<string, string> = {}): Promise<Scene> {
  const dir = await mkdtemp(join(tmpdir(), 'd1e-g3-'));
  const daemonID = 'd1e-g3-' + randomBytes(6).toString('hex');
  await writeFile(join(dir, 'daemon-id'), daemonID + '\n');
  await writeFile(join(dir, 'behavior.json'), JSON.stringify(behavior));
  const base = join(dir, 'hub-git');
  await mkdir(base, { recursive: true });
  for (const wi of wis) {
    // aihub creates the bare repo at claim (EnsureBare: push options, shallow updates, HEAD on main)
    const bare = join(base, wi + '.git');
    git('init', '--bare', '-q', bare);
    git('--git-dir', bare, 'config', 'receive.advertisePushOptions', 'true');
    git('--git-dir', bare, 'config', 'receive.shallowUpdate', 'true');
    git('--git-dir', bare, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    queueItem(dir, wi);
  }
  return { dir, daemonID, wis, runs: 0 };
}

interface RunOpts {
  crashAt?: string;
  hold?: string;
  /** SIGKILL the station once this answers true (polled every 20 ms) */
  killWhen?: () => Promise<boolean>;
  timeoutMs?: number;
}

/** One station process; resolves with how it ended. */
async function station(sc: Scene, action: string, wis: string[], o: RunOpts = {}): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const n = ++sc.runs;
  const env: NodeJS.ProcessEnv = { ...process.env, PF_CRASH_AT: o.crashAt ?? '', D1E_HOLD: o.hold ?? '' };
  delete env['NODE_ENV'];
  const proc = spawn(process.execPath, ['--conditions=source', stationScript, sc.dir, action, ...wis], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  proc.stderr.on('data', (b: Buffer) => (stderr += b.toString()));
  let exited = false;
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    proc.on('exit', (code, signal) => {
      exited = true;
      resolve({ code, signal });
    });
  });
  const hard = setTimeout(() => proc.kill('SIGKILL'), o.timeoutMs ?? 90_000);
  if (o.killWhen) {
    void (async () => {
      while (!exited) {
        if (await o.killWhen!()) {
          proc.kill('SIGKILL');
          return;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    })();
  }
  const res = await done;
  clearTimeout(hard);
  await writeFile(join(sc.dir, `stderr-${n}-${action}.log`), stderr);
  return res;
}

function capsuleOf(sc: Scene, wi: string): string {
  return join(sc.dir, 'ws', 'capsules', wi);
}

/** The PF-Dispatch trailers the hub's chain carries for wi, in commit order (oldest first). */
function trailers(sc: Scene, wi: string): string[] {
  const out = git('--git-dir', join(sc.dir, 'hub-git', wi + '.git'), 'log', '--reverse', '--format=%B', 'main');
  return out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('PF-Dispatch: ')).map((l) => l.slice('PF-Dispatch: '.length));
}

async function liveAgents(sc: Scene): Promise<number[]> {
  const out: number[] = [];
  for (const wi of sc.wis) for (const p of await scanEnvMarker(wi, sc.daemonID)) out.push(p.pid);
  return out;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function teardown(sc: Scene): Promise<void> {
  for (const pid of await liveAgents(sc)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
  await rm(sc.dir, { recursive: true, force: true });
}

/** Every work item ran to its end: each step committed once and accepted once, one terminal end, no orphan. */
async function assertExactlyOnce(sc: Scene, terminal: Record<string, string> = {}): Promise<void> {
  const hub = readHub(sc.dir);
  for (const wi of sc.wis) {
    const end = terminal[wi] ?? 'wrapped';
    const steps = end === 'blocked' ? ['s1'] : STEPS;
    const tr = trailers(sc, wi);
    for (const s of steps) {
      assert.equal(tr.filter((t) => t.startsWith(`${wi}/${s}/`)).length, 1, `${wi}: step ${s} committed exactly once (${tr.join(', ')})`);
    }
    const ledger = await readLedger(capsuleOf(sc, wi));
    for (const s of steps) {
      assert.equal(ledger.filter((l) => l.kind === 'result' && l.step === s).length, 1, `${wi}: step ${s} accepted exactly once`);
    }
    const ends = hub.ends.filter((e) => e.startsWith(wi + ' ')).map((e) => e.slice(wi.length + 1)).filter((s) => s !== 'paused');
    assert.deepEqual(ends, [end], `${wi}: exactly one terminal SessionEnd`);
    assert.equal(hub.items[wi]?.status, end);
  }
  assert.deepEqual((await loadState(join(sc.dir, 'data', 'runtime-state.json'))).jobs ?? [], [], 'no record left');
  assert.deepEqual(await liveAgents(sc), [], 'no agent process left alive');
}

async function journalOf(sc: Scene, wi: string): Promise<Array<{ step: string; spawn: number; pid: number }>> {
  return (await readSpawnJournal(capsuleOf(sc, wi)).catch(() => [])).map((e) => ({ step: e.step_id ?? '', spawn: Number(e.spawn_n ?? 0), pid: Number(e.pid ?? 0) }));
}

async function exists(p: string): Promise<boolean> {
  try {
    await readFile(p);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// K1–K4 (A1 handoff §1)

test('G3 K1: kill -9 before the hand-off — the orphan is reaped, s1 re-dispatched at spawn 2, one accept, one commit', { timeout: 180_000 }, async () => {
  const wi = 'wi_k1';
  const sc = await setup([wi]);
  try {
    const hold = join(sc.dir, 'hold-never');
    let orphan = 0;
    const first = await station(sc, 'start', [wi], {
      hold,
      killWhen: async () => {
        const j = (await journalOf(sc, wi)).find((e) => e.step === 's1' && e.spawn === 1);
        if (j === undefined || !alive(j.pid)) return false;
        orphan = j.pid;
        return true;
      },
    });
    assert.equal(first.signal, 'SIGKILL');
    assert.ok(orphan > 0 && alive(orphan), 'the spawn-1 agent outlived its station (an orphan)');
    assert.equal(await exists(join(capsuleOf(sc, wi), 'runtime-state', 'handoff-s1-1.req')), false, 'killed before its hand-off');
    const second = await station(sc, 'restart', []);
    assert.equal(second.code, 0, 'the restarted station carried it to its end');
    assert.equal(alive(orphan), false, 'the orphan was reaped');
    await assertExactlyOnce(sc);
    assert.equal(trailers(sc, wi)[0], `${wi}/s1/2`, 'step 1 committed from its spawn-2 re-dispatch');
    const s1 = (await readLedger(capsuleOf(sc, wi))).filter((l) => l.step === 's1');
    assert.deepEqual(s1.map((l) => `${l.kind}@${l.spawn_n}`), ['call@2', 'result@2'], 'the orphan never handed off');
  } finally {
    await teardown(sc);
  }
});

for (const [k, point, s1Spawn, s1Ledger] of [
  ['K2', 'stepcall.result:s1', 1, ['call@1', 'result@1']],
  ['K3', 'driver.committed:s1', 1, ['call@1', 'result@1']],
  ['K4', 'stepcall.call:s1', 2, ['call@1', 'call@2', 'result@2']],
] as const) {
  test(`G3 ${k}: PF_CRASH_AT=${point} — the restart settles step 1 exactly once (commit from spawn ${s1Spawn})`, { timeout: 180_000 }, async () => {
    const wi = 'wi_' + k.toLowerCase();
    const sc = await setup([wi]);
    try {
      const first = await station(sc, 'start', [wi], { crashAt: point });
      assert.equal(first.signal, 'SIGKILL', `the station died at ${point}`);
      const second = await station(sc, 'restart', []);
      assert.equal(second.code, 0);
      await assertExactlyOnce(sc);
      assert.equal(trailers(sc, wi)[0], `${wi}/s1/${s1Spawn}`);
      const s1 = (await readLedger(capsuleOf(sc, wi))).filter((l) => l.step === 's1');
      assert.deepEqual(s1.map((l) => `${l.kind}@${l.spawn_n}`), [...s1Ledger]);
    } finally {
      await teardown(sc);
    }
  });
}

// ---------------------------------------------------------------------------
// 8 work items, three kill -9s

test('G3: 8 work items under three kill -9s — every step committed and accepted exactly once, no orphan', { timeout: 600_000 }, async () => {
  const wis = Array.from({ length: 8 }, (_, i) => `wi_c${i}`);
  const sc = await setup(wis);
  try {
    const accepted = async (): Promise<number> => {
      let n = 0;
      for (const wi of wis) n += (await readLedger(capsuleOf(sc, wi))).filter((l) => l.kind === 'result').length;
      return n;
    };
    const killAfterProgress = async (): Promise<() => Promise<boolean>> => {
      const base = await accepted();
      return async () => (await accepted()) >= Math.min(base + 4, wis.length * STEPS.length - 1);
    };
    const kills: Array<NodeJS.Signals | null> = [];
    kills.push((await station(sc, 'start', wis, { killWhen: await killAfterProgress() })).signal);
    kills.push((await station(sc, 'restart', [], { killWhen: await killAfterProgress() })).signal);
    kills.push((await station(sc, 'restart', [], { killWhen: await killAfterProgress() })).signal);
    assert.deepEqual(kills, ['SIGKILL', 'SIGKILL', 'SIGKILL'], 'three kill -9s landed mid-flight');
    const last = await station(sc, 'restart', [], { timeoutMs: 180_000 });
    assert.equal(last.code, 0);
    await assertExactlyOnce(sc);
  } finally {
    await teardown(sc);
  }
});

// ---------------------------------------------------------------------------
// the runtime's own crash points

test('G3 bounded.closing: a blocked close killed between its push and SessionEnd(blocked) ends blocked exactly once', { timeout: 180_000 }, async () => {
  const wi = 'wi_bc';
  const sc = await setup([wi], { [wi]: 'block' });
  try {
    const first = await station(sc, 'start', [wi], { crashAt: 'bounded.closing' });
    assert.equal(first.signal, 'SIGKILL');
    assert.deepEqual(readHub(sc.dir).ends, [], 'the crash came before the SessionEnd');
    const second = await station(sc, 'restart', []);
    assert.equal(second.code, 0);
    await assertExactlyOnce(sc, { [wi]: 'blocked' });
  } finally {
    await teardown(sc);
  }
});

test('G3 claim.before-answer: the dead intention is dropped at restart; a later start claims afresh and finishes once', { timeout: 180_000 }, async () => {
  const wi = 'wi_cb';
  const sc = await setup([wi]);
  try {
    assert.equal((await station(sc, 'start', [wi], { crashAt: 'claim.before-answer' })).signal, 'SIGKILL');
    assert.equal((await station(sc, 'restart', [])).code, 0);
    assert.deepEqual(readHub(sc.dir).claims, [], 'the hub never saw a claim');
    assert.equal(readHub(sc.dir).items[wi]?.status, 'queued', 'still queued for the submit queue\'s replay');
    assert.equal((await station(sc, 'start', [wi])).code, 0);
    assert.equal(readHub(sc.dir).claims.length, 1);
    await assertExactlyOnce(sc);
  } finally {
    await teardown(sc);
  }
});

test('G3 claim.after-answer: the restart replays the same claim (same session) and finishes once', { timeout: 180_000 }, async () => {
  const wi = 'wi_ca';
  const sc = await setup([wi]);
  try {
    assert.equal((await station(sc, 'start', [wi], { crashAt: 'claim.after-answer' })).signal, 'SIGKILL');
    assert.equal((await station(sc, 'restart', [])).code, 0);
    const claims = readHub(sc.dir).claims;
    assert.equal(claims.length, 2, 'the replay re-sent the journaled claim');
    assert.equal(claims[0], claims[1], 'under the same session secret');
    await assertExactlyOnce(sc);
  } finally {
    await teardown(sc);
  }
});

for (const point of ['seal.committing', 'seal.pushed', 'seal.ended']) {
  test(`G3 ${point}: the wrap killed mid-seal finishes at restart with one SessionEnd(wrapped)`, { timeout: 180_000 }, async () => {
    const wi = 'wi_' + point.replace('.', '_');
    const sc = await setup([wi]);
    try {
      assert.equal((await station(sc, 'start', [wi], { crashAt: point })).signal, 'SIGKILL');
      const recs = (await loadState(join(sc.dir, 'data', 'runtime-state.json'))).jobs ?? [];
      assert.equal(recs[0]?.state, 'sealing', 'the crash left a sealing record');
      assert.equal((await station(sc, 'restart', [])).code, 0);
      await assertExactlyOnce(sc);
    } finally {
      await teardown(sc);
    }
  });
}

test('G3 pause.persisted: the pause replays once at restart, stays paused, and resumes to the end after the operator\'s resume', { timeout: 240_000 }, async () => {
  const wi = 'wi_pp';
  const sc = await setup([wi]);
  try {
    assert.equal((await station(sc, 'pause', [wi], { crashAt: 'pause.persisted' })).signal, 'SIGKILL');
    assert.deepEqual(readHub(sc.dir).ends, [], 'the crash came before SessionEnd(paused)');
    assert.equal((await station(sc, 'restart', [])).code, 0);
    let hub = readHub(sc.dir);
    assert.deepEqual(hub.ends, [`${wi} paused`], 'the pending pause replayed exactly once');
    assert.equal(hub.items[wi]?.cleanPause, true);
    assert.equal(((await loadState(join(sc.dir, 'data', 'runtime-state.json'))).jobs ?? [])[0]?.state, 'paused', 'the paused record is retained');
    // the operator's `pf resume` clears clean_pause at the hub; the next station start attaches and continues
    hub = readHub(sc.dir);
    hub.items[wi]!.cleanPause = false;
    writeHub(sc.dir, hub);
    assert.equal((await station(sc, 'restart', [])).code, 0);
    assert.equal(readHub(sc.dir).attaches.length, 1, 'one attach under the retained session');
    await assertExactlyOnce(sc);
  } finally {
    await teardown(sc);
  }
});

test('G3 quarantine.between: a release killed between the git-dir move and the worktree move finishes at the next start', { timeout: 180_000 }, async () => {
  const wi = 'wi_qb';
  const sc = await setup([wi]);
  try {
    // a live work item whose station dies under it…
    const first = await station(sc, 'start', [wi], {
      hold: join(sc.dir, 'hold-never'),
      killWhen: async () => (await journalOf(sc, wi)).some((e) => e.step === 's1' && alive(e.pid)),
    });
    assert.equal(first.signal, 'SIGKILL');
    // …and another session takes it over at the hub while it is down
    const hub = readHub(sc.dir);
    hub.items[wi]!.held = 'f'.repeat(64);
    writeHub(sc.dir, hub);
    // the restart releases it (notOurs → supersede → quarantine) and dies between the two moves
    assert.equal((await station(sc, 'restart', [], { crashAt: 'quarantine.between' })).signal, 'SIGKILL');
    const capsules = join(sc.dir, 'ws', 'capsules');
    assert.ok(await exists(join(capsuleOf(sc, wi), '.git')), 'the worktree had not moved yet');
    assert.equal((await loadState(join(sc.dir, 'data', 'runtime-state.json'))).jobs?.length, 1, 'the record is still there');
    assert.equal((await station(sc, 'restart', [])).code, 0);
    assert.deepEqual(readHub(sc.dir).ends, [], 'a release is no hub transition');
    assert.equal(readHub(sc.dir).items[wi]?.held, 'f'.repeat(64), 'the other session keeps it');
    assert.deepEqual((await loadState(join(sc.dir, 'data', 'runtime-state.json'))).jobs ?? [], [], 'the record is dropped');
    const { readdir } = await import('node:fs/promises');
    const left = await readdir(capsules);
    assert.ok(!left.includes(wi), 'the live capsule path is free');
    const moved = left.filter((n) => n.startsWith(wi + '.quarantined.'));
    assert.equal(moved.length, 1, 'the worktree is quarantined');
    const pointer = (await readFile(join(capsules, moved[0]!, '.git'), 'utf8')).trim().replace(/^gitdir: /, '');
    assert.ok(await exists(join(pointer, 'HEAD')), 'its .git still names its (quarantined) git-dir');
    assert.deepEqual(await liveAgents(sc), [], 'no agent process left alive');
  } finally {
    await teardown(sc);
  }
});
