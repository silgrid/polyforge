// station.ts — the G3 crash tests' station process (polyforge#286 dev.29 D1e): one Runtime over the REAL recovery
// lane, the real capsule scene (D1f) and capsule git (D3b), the file-backed hub and the fake driver, plus the
// observe monitor's one job here (a derivation that ended by itself → OBNeedsRecovery). The parent kills it with
// SIGKILL or PF_CRASH_AT and starts the next one over the same directory.
//
// argv: <dir> <action: start|restart|pause> <wi>...
// env:  PF_CRASH_AT (once per process), D1E_HOLD (agents wait for this file before their hand-off),
//       D1E_START_HOLD_MS (the engine start answers that long after its first dispatch is journaled)
// dir:  daemon-id, behavior.json ({wi: "ok"|"block"}), hub.json, calls.log, data/, ws/, hub-git/
// It logs "done <action>" to calls.log and exits 0 once every work item settled (paused for the pause action).

import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Plan } from '../../../../workspace/src/index.ts';
import type { protocol } from '../../../../contract/index.ts';
import {
  FinishPaused, OBNeedsRecovery, newRuntime, run, start, stop, type Runtime,
} from '@polyforge/pf-engine/runtime/core';
import { recoverLifecycle, recoverSeams } from '@polyforge/pf-engine/runtime/recover';
import { StatePaused, jobOf } from '@polyforge/pf-engine/runtime/state';
import { Queue } from '../../../../session/src/supervise/index.ts';
import { FileHub } from './filehub.ts';
import { fakeDriver } from './fakedriver.ts';

const [dir, action, ...wis] = process.argv.slice(2) as [string, string, ...string[]];
process.env['TMPDIR'] = dir;
Object.assign(process.env, {
  GIT_AUTHOR_NAME: 'pf-test', GIT_AUTHOR_EMAIL: 'pf-test@invalid', GIT_COMMITTER_NAME: 'pf-test',
  GIT_COMMITTER_EMAIL: 'pf-test@invalid', GIT_CONFIG_NOSYSTEM: '1',
});
const log = (line: string): void => appendFileSync(join(dir, 'calls.log'), line + '\n');
const daemonID = readFileSync(join(dir, 'daemon-id'), 'utf8').trim();
let behavior: Record<string, string> = {};
try {
  behavior = JSON.parse(readFileSync(join(dir, 'behavior.json'), 'utf8')) as Record<string, string>;
} catch {
  // all ok
}
const steps = ['s1', 's2', 's3'];
const ws = join(dir, 'ws');
const builtinWorkflows = fileURLToPath(new URL('../../../../../workflows', import.meta.url));
const agentScript = fileURLToPath(new URL('./agent.mjs', import.meta.url));

const toOB = new Queue<protocol.RTMsg>();
const fromOB = new Queue<protocol.OBMsg>();
let r!: Runtime;
const engine = fakeDriver({
  runtime: () => r,
  daemonID,
  steps,
  agentScript,
  hold: process.env['D1E_HOLD'] ?? '',
  behavior: (wi) => behavior[wi] ?? 'ok',
  delayMs: () => 50 + Math.floor(Math.random() * 200),
  startHoldMs: Number(process.env['D1E_START_HOLD_MS'] ?? '0'),
  onExit: (wi) => {
    const j = jobOf(r, wi);
    if (j !== null) fromOB.push({ kind: OBNeedsRecovery, spawn_n: j.spawnN, work_item: wi, reason: 'agent process exited' });
  },
  log,
});
r = newRuntime(
  {
    machineID: daemonID,
    mapping: Plan.build([{ workspace: ws, projects: ['proj'] }]),
    dataDir: join(dir, 'data'),
    gitRemoteBase: join(dir, 'hub-git'),
    workflowsDir: builtinWorkflows,
    agentStarter: engine,
    maxRecoveries: 2,
    endRetryBaseMs: 50,
    endRetryMaxMs: 200,
    endRetryWindowMs: 20_000,
    eventTap: (wi, kind) => log(`event ${wi} ${kind}`),
  },
  new FileHub(dir, 'develop'),
  null,
  toOB,
  fromOB,
  { lifecycle: recoverLifecycle },
);
recoverSeams.syncLiveTranscript = async () => {}; // no harness transcripts in this fixture

const life = new AbortController();
void run(r, life.signal);

function settled(): boolean {
  if (r.boxes.size !== 0) return false;
  for (const j of r.jobs.values()) {
    if (j.state === StatePaused && j.pauseSettled) continue; // a settled pause is a resting record
    return false;
  }
  return true;
}

async function untilSettled(): Promise<void> {
  for (;;) {
    if (settled()) {
      // a settled table twice in a row: no OB message or retry turn about to land
      await new Promise((res) => setTimeout(res, 150));
      if (settled()) return;
    }
    await new Promise((res) => setTimeout(res, 50));
  }
}

async function execDone(wi: string, step: string): Promise<boolean> {
  const j = jobOf(r, wi);
  if (j === null) return false;
  try {
    const exec = JSON.parse(readFileSync(join(j.capsuleDir, 'runtime-state', 'execution.json'), 'utf8')) as { steps?: Record<string, { status?: string }> };
    return exec.steps?.[step]?.status === 'done';
  } catch {
    return false;
  }
}

if (action === 'restart') {
  await r.lc.restart(life.signal);
  log('restarted');
} else {
  await Promise.all(wis.map(async (wi) => {
    try {
      await start(r, null, wi, {});
      log(`started ${wi}`);
    } catch (err) {
      log(`start ${wi} failed: ${(err as Error).message}`);
    }
  }));
  if (action === 'pause') {
    for (const wi of wis) {
      while (!(await execDone(wi, 's1'))) await new Promise((res) => setTimeout(res, 20));
      await stop(r, null, wi, FinishPaused);
      log(`paused ${wi}`);
    }
  }
}
await untilSettled();
log(`done ${action}`);
process.exit(0);
