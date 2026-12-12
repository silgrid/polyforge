// stationrig.ts — the station-process harness of the G3/G4 tests (polyforge#286 dev.29 D1e): a scene directory
// (daemon id, file-backed hub, bare chains), one station process per call (testdata/station.ts), and the
// exactly-once verdict over what the processes left: the hub's chain, the capsule ledger, the hub's ends, the
// runtime-state file and the live processes carrying this scene's daemon id.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSpawnJournal } from '../../../execution/src/capsule/index.ts';
import { scanEnvMarker } from '../../../session/src/runtime/proc/index.ts';
import { loadState } from '@polyforge/pf-engine/runtime/state';
import { readLedger } from './testdata/fakedriver.ts';
import { queueItem, readHub } from './testdata/filehub.ts';

const stationScript = fileURLToPath(new URL('./testdata/station.ts', import.meta.url));
export const STEPS = ['s1', 's2', 's3'];

export function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

export interface Scene {
  dir: string;
  daemonID: string;
  wis: string[];
  runs: number;
}

export async function setup(wis: string[], behavior: Record<string, string> = {}): Promise<Scene> {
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

export interface RunOpts {
  crashAt?: string;
  hold?: string;
  startHoldMs?: number;
  /** SIGKILL the station once this answers true (polled every 20 ms) */
  killWhen?: () => Promise<boolean>;
  timeoutMs?: number;
}

/** One station process; resolves with how it ended. */
export async function station(sc: Scene, action: string, wis: string[], o: RunOpts = {}): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  const n = ++sc.runs;
  // nothing of this machine's environment reaches the station: no HOME config, no socket, no credentials — a
  // scene-local HOME and XDG tree, PATH, and the crash/hold knobs
  const home = join(sc.dir, 'home');
  await mkdir(home, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'] ?? '',
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
    TMPDIR: sc.dir,
    PF_CRASH_AT: o.crashAt ?? '',
    D1E_HOLD: o.hold ?? '',
    D1E_START_HOLD_MS: String(o.startHoldMs ?? 0),
  };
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

export function capsuleOf(sc: Scene, wi: string): string {
  return join(sc.dir, 'ws', 'capsules', wi);
}

/** The PF-Dispatch trailers the hub's chain carries for wi, in commit order (oldest first). */
export function trailers(sc: Scene, wi: string): string[] {
  const out = git('--git-dir', join(sc.dir, 'hub-git', wi + '.git'), 'log', '--reverse', '--format=%B', 'main');
  return out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('PF-Dispatch: ')).map((l) => l.slice('PF-Dispatch: '.length));
}

export async function liveAgents(sc: Scene): Promise<number[]> {
  const out: number[] = [];
  for (const wi of sc.wis) for (const p of await scanEnvMarker(wi, sc.daemonID)) out.push(p.pid);
  return out;
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function teardown(sc: Scene): Promise<void> {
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
export async function assertExactlyOnce(sc: Scene, terminal: Record<string, string> = {}): Promise<void> {
  const hub = readHub(sc.dir);
  for (const wi of sc.wis) {
    const end = terminal[wi] ?? 'done';
    const steps = end === 'parked' ? ['s1'] : STEPS;
    const tr = trailers(sc, wi);
    for (const s of steps) {
      assert.equal(tr.filter((t) => t.startsWith(`${wi}/${s}/`)).length, 1, `${wi}: step ${s} committed exactly once (${tr.join(', ')})`);
    }
    const ledger = await readLedger(capsuleOf(sc, wi));
    for (const s of steps) {
      assert.equal(ledger.filter((l) => l.kind === 'result' && l.step === s).length, 1, `${wi}: step ${s} accepted exactly once`);
    }
    const ends = hub.ends.filter((e) => e.startsWith(wi + ' ')).map((e) => e.slice(wi.length + 1)).filter((s) => s !== 'paused' && s !== 'wrapping');
    assert.deepEqual(ends, [end], `${wi}: exactly one terminal SessionEnd`);
    assert.equal(hub.items[wi]?.status, end);
  }
  assert.deepEqual((await loadState(join(sc.dir, 'data', 'runtime-state.json'))).jobs ?? [], [], 'no record left');
  assert.deepEqual(await liveAgents(sc), [], 'no agent process left alive');
}

export async function journalOf(sc: Scene, wi: string): Promise<Array<{ step: string; spawn: number; pid: number }>> {
  return (await readSpawnJournal(capsuleOf(sc, wi)).catch(() => [])).map((e) => ({ step: e.step_id ?? '', spawn: Number(e.spawn_n ?? 0), pid: Number(e.pid ?? 0) }));
}

/** The persisted records of the scene's runtime-state.json ([] when none yet). */
export async function records(sc: Scene): Promise<Array<{ work_item_id: string; state: string }>> {
  try {
    return ((await loadState(join(sc.dir, 'data', 'runtime-state.json'))).jobs ?? []).filter((x) => x !== null);
  } catch {
    return [];
  }
}

export async function exists(p: string): Promise<boolean> {
  try {
    await readFile(p);
    return true;
  } catch {
    return false;
  }
}

