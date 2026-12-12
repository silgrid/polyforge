// fakedriver.ts — the G3 crash tests' execution engine (polyforge#286 dev.29 D1e): a stand-in for the driver bridge
// with the driver's crash-relevant shape (A1 spike engine.ts, the K1–K4 rules) and nothing else. Per work item it
// walks steps s1..sN; a step is one dispatch: a real setsid agent process (agent.mjs) journaled with its pid and
// kernel start time, the hand-off written to the capsule ledger as a call line then a result line, then one capsule
// commit carrying the `PF-Dispatch: <wi>/<step>/<spawn>` trailer, then the step marked accepted in execution.json.
// A derivation (one start) continues from the capsule: an accepted hand-off is settled (committed once — an existing
// trailer is adopted, never committed again), anything else is dispatched afresh under the next spawn ordinal. The
// crash points sit where the driver's sit: stepcall.call:<step>, stepcall.result:<step>, driver.committed:<step>.

import { spawn, type ChildProcess, execFile } from 'node:child_process';
import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DirRuntimeState, ExecutionJSON, SpawnJournalFile, type Execution } from '../../../../execution/src/capsule/index.ts';
import { at } from '@polyforge/kernel';
import { commitPush } from '../../../../execution/src/gitops/index.ts';
import type { Runtime } from '@polyforge/pf-engine/runtime/core';
import { processStartStamp } from '../../../../session/src/runtime/proc/index.ts';
import { jobOf } from '@polyforge/pf-engine/runtime/state';
import type { runtime as seams } from '@polyforge/pf-engine/seams';

const run = promisify(execFile);

export const LedgerFile = 'fake-ledger.jsonl';

export interface FakeDriverOpts {
  runtime: () => Runtime;
  daemonID: string;
  steps: string[];
  agentScript: string;
  /** the agents' hold file ("" = none) */
  hold: string;
  /** wi → its scripted end ('ok' runs every step; 'block' parks the workflow blocked at its second step) */
  behavior: (wi: string) => string;
  /** the agent's work time before its hand-off */
  delayMs: () => number;
  /** the derivation ended by itself (the observe monitor's "agent process exited") */
  onExit: (wi: string) => void;
  /**
   * > 0: the start answers only this long after the derivation journaled its first dispatch — it widens the claim
   * window between the engine start and the RUNNING record's persist (a crash there replays the claim)
   */
  startHoldMs: number;
  log: (line: string) => void;
}

interface LedgerLine {
  kind: 'call' | 'result';
  step: string;
  spawn_n: number;
}

class FakeRun implements seams.AgentHandle {
  readonly ac = new AbortController();
  firstJournaled: () => void = () => {};
  #done = false;
  #ended = Promise.withResolvers<void>();
  readonly #startedAt = new Date().toISOString();
  pid(): number {
    return process.pid; // a bridge handle: the station's own pid (recorded as 0)
  }
  startedAt(): string {
    return this.#startedAt;
  }
  alive(): boolean {
    return !this.#done;
  }
  done(): boolean {
    return this.#done;
  }
  async terminate(boundMs: number): Promise<void> {
    this.ac.abort();
    await Promise.race([this.#ended.promise, new Promise((r) => setTimeout(r, boundMs))]);
  }
  end(): void {
    this.#done = true;
    this.#ended.resolve();
  }
}

export function fakeDriver(o: FakeDriverOpts): seams.AgentStartFunc {
  return async (_signal, input) => {
    const h = new FakeRun();
    const firstJournaled = Promise.withResolvers<void>();
    h.firstJournaled = firstJournaled.resolve;
    void (async () => {
      let natural = false;
      try {
        natural = await derivation(o, h.ac.signal, input, () => h.firstJournaled());
      } catch (err) {
        o.log(`fakedriver ${input.wi}: ${(err as Error).stack ?? String(err)}`);
      } finally {
        h.end();
      }
      if (natural) o.onExit(input.wi ?? '');
    })();
    if (o.startHoldMs > 0) {
      await Promise.race([firstJournaled.promise, new Promise((r) => setTimeout(r, 5_000))]);
      await new Promise((r) => setTimeout(r, o.startHoldMs));
    }
    return h;
  };
}

/** One derivation; true when it ended by itself (completed or blocked), false when torn down. */
async function derivation(o: FakeDriverOpts, signal: AbortSignal, input: seams.AgentStartInput, journaled: () => void): Promise<boolean> {
  const wi = input.wi ?? '';
  const cap = input.capsuleDir ?? '';
  const j = jobOf(o.runtime(), wi);
  if (j === null) throw new Error('no job');
  const gitOpts = { ...j.git };
  let n = input.spawnN ?? 1;
  const exec = await readExec(cap);
  exec.steps ??= {};
  for (const [i, step] of o.steps.entries()) {
    if (exec.steps[step]?.status === 'done') continue;
    exec.current_step = step;
    if (o.behavior(wi) === 'block' && i === 1) {
      exec.workflow_status = 'blocked';
      exec.blocked_reason = 'g3: the scripted workflow parks blocked';
      await writeExec(cap, exec);
      return true;
    }
    let acc = await acceptedSpawn(cap, step);
    for (let attempt = 0; acc === null; attempt++) {
      if (signal.aborted) return false;
      if (attempt >= 5) throw new Error(`${step}: five dispatches died without a hand-off`);
      const m = n++;
      const got = await dispatch(o, signal, wi, cap, step, m, journaled);
      if (got === 'aborted') return false;
      acc = got;
    }
    if (signal.aborted) return false;
    // settle once: a commit that already carries this dispatch's trailer is adopted
    if (!(await hasTrailer(cap, wi, step, acc))) {
      // a fresh marker per settle: the commit always carries a change, even when a crashed settle's marker was
      // already swept into the restart's commit-dirty (a clean tree would make commitPush only re-push HEAD)
      const nonce = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await writeFile(join(cap, DirRuntimeState, `dispatch-${step}.json`), JSON.stringify({ step, spawn_n: acc, nonce }) + '\n');
      const res = await commitPush(null, gitOpts, `step ${step}: hand-off accepted (dispatch ${acc})\n\nPF-Dispatch: ${wi}/${step}/${acc}`);
      if (res.err !== null) o.log(`fakedriver ${wi}: commit push: ${res.err.message}`);
    } else {
      o.log(`fakedriver ${wi}: ${wi}/${step}/${acc} already committed: adopted`);
    }
    at(`driver.committed:${step}`);
    exec.steps[step] = { status: 'done', attempts: [{ cause: 'accepted' }] };
    await writeExec(cap, exec);
  }
  exec.workflow_status = 'completed';
  await writeExec(cap, exec);
  return true;
}

/** One dispatch: m when its hand-off was accepted, null when the agent died without one, 'aborted' when torn down. */
async function dispatch(
  o: FakeDriverOpts, signal: AbortSignal, wi: string, cap: string, step: string, m: number, journaled: () => void,
): Promise<number | null | 'aborted'> {
  const rs = join(cap, DirRuntimeState);
  await mkdir(join(cap, 'work'), { recursive: true });
  const req = join(rs, `handoff-${step}-${m}.req`);
  const ok = join(rs, `handoff-${step}-${m}.ok`);
  const child: ChildProcess = spawn(process.execPath, [o.agentScript], {
    detached: true, // setsid: its own session and group, like every step process
    stdio: 'ignore',
    cwd: cap,
    env: {
      PATH: process.env['PATH'] ?? '',
      PF_WI_ID: wi,
      PF_DAEMON_ID: o.daemonID,
      PF_STEP: step,
      PF_SPAWN: String(m),
      PF_CAPSULE: cap,
      D1E_HOLD: o.hold,
      D1E_REQ: req,
      D1E_OK: ok,
      D1E_WORK: join(cap, 'work', `${step}-${m}.txt`),
      D1E_DELAY_MS: String(o.delayMs()),
    },
  });
  let exited = false;
  const exitP = new Promise<void>((resolve) => child.on('exit', () => {
    exited = true;
    resolve();
  }));
  const pid = child.pid ?? 0;
  const startedAt = await processStartStamp(pid).catch(() => '');
  await appendFile(join(rs, SpawnJournalFile), JSON.stringify({
    at: new Date().toISOString(), work_item: wi, step_id: step, spawn_token: `tok-${step}-${m}`, pid, started_at: startedAt,
    session_handle: '', spawn_n: m, resume: false, transcript: '', harness: 'pi',
  }) + '\n');
  journaled();
  const killTree = async (): Promise<void> => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // gone
    }
    await exitP;
  };
  for (;;) {
    if (signal.aborted) {
      await killTree();
      return 'aborted';
    }
    if (await exists(req)) break;
    if (exited) return null;
    await new Promise((r) => setTimeout(r, 15));
  }
  // the hand-off (Go: the station's /step/call → the step-calls ledger, call line then result line)
  await appendFile(join(rs, LedgerFile), JSON.stringify({ kind: 'call', step, spawn_n: m }) + '\n');
  at(`stepcall.call:${step}`);
  await appendFile(join(rs, LedgerFile), JSON.stringify({ kind: 'result', step, spawn_n: m }) + '\n');
  at(`stepcall.result:${step}`);
  await writeFile(ok, 'ok\n');
  await Promise.race([exitP, new Promise((r) => setTimeout(r, 5_000))]);
  if (!exited) await killTree();
  return m;
}

export async function readLedger(cap: string): Promise<LedgerLine[]> {
  const raw = await readFile(join(cap, DirRuntimeState, LedgerFile), 'utf8').catch(() => '');
  const out: LedgerLine[] = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    try {
      out.push(JSON.parse(line) as LedgerLine);
    } catch {
      // torn
    }
  }
  return out;
}

async function acceptedSpawn(cap: string, step: string): Promise<number | null> {
  for (const l of await readLedger(cap)) if (l.kind === 'result' && l.step === step) return l.spawn_n;
  return null;
}

async function hasTrailer(cap: string, wi: string, step: string, m: number): Promise<boolean> {
  try {
    const { stdout } = await run('git', ['-C', cap, 'log', '--format=%B'], { maxBuffer: 1 << 24 });
    return stdout.split('\n').some((l) => l.trim() === `PF-Dispatch: ${wi}/${step}/${m}`);
  } catch {
    return false;
  }
}

async function readExec(cap: string): Promise<Execution> {
  try {
    return JSON.parse(await readFile(join(cap, ExecutionJSON), 'utf8')) as Execution;
  } catch {
    return { work_item_id: '', workflow_status: 'running', steps: {} };
  }
}

async function writeExec(cap: string, exec: Execution): Promise<void> {
  const p = join(cap, ExecutionJSON);
  await mkdir(join(cap, DirRuntimeState), { recursive: true });
  await writeFile(p + '.tmp', JSON.stringify(exec, null, 1));
  await rename(p + '.tmp', p);
}

async function exists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}
