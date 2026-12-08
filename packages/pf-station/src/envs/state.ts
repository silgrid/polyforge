// state.ts — one deployment's record on this host, <data-dir>/envs/state/<project>.<env>.json: written `running`
// before the deploy's first process starts and rewritten with the outcome when it ends. A running record is the
// environment's lock on this host: a second deploy of the same environment is refused while it stands. A station
// killed mid-deploy leaves it running; the next start marks it `interrupted`, which frees the lock, and kills what is
// left of the deploy's process group. It never runs the deploy again: a deploy is not known to be idempotent.

import { mkdirSync, readFileSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { write, writeAsync } from '@polyforge/pf-core/atomicfile';

export const ResultRunning = 'running';
export const ResultOK = 'ok';
export const ResultFailed = 'failed';
export const ResultTimeout = 'timeout';
export const ResultInterrupted = 'interrupted';

/** The variable a deploy's processes carry, naming their run: recovery kills a process group only when it matches. */
export const RunMarkerVar = 'PF_ENV_RUN';

export interface DeployRecord {
  run: string;
  project: string;
  env: string;
  kind: string;
  repo: string;
  commit: string;
  wi: string;
  result: string;
  /** the step that ended it: deploy, health or e2e (teardown while one runs; '' while running, or when nothing ran) */
  step: string;
  exit: number | null;
  detail: string;
  started_at: string;
  ended_at: string;
  /** this host's log of the run (redacted); never sent to the AIHub */
  log: string;
  /** the running step's process group (0 when none) */
  pgid: number;
}

export function envsRoot(dataDir: string): string {
  return join(dataDir, 'envs');
}

/** A run's checkout of the deployed commit, gone when the run ends. */
export function runDir(dataDir: string, run: string): string {
  return join(envsRoot(dataDir), 'run', run);
}

function stateDir(dataDir: string): string {
  return join(envsRoot(dataDir), 'state');
}

export function statePath(dataDir: string, project: string, env: string): string {
  return join(stateDir(dataDir), `${project}.${env}.json`);
}

export async function readRecord(dataDir: string, project: string, env: string): Promise<DeployRecord | null> {
  try {
    return JSON.parse(await readFile(statePath(dataDir, project, env), 'utf8')) as DeployRecord;
  } catch {
    return null;
  }
}

/** Written synchronously: the running record must be on disk before the deploy's first process exists. */
export function writeRecordSync(dataDir: string, rec: DeployRecord): void {
  mkdirSync(stateDir(dataDir), { recursive: true, mode: 0o700 });
  write(statePath(dataDir, rec.project, rec.env), Buffer.from(JSON.stringify(rec, null, 2) + '\n'), 0o600);
}

export async function writeRecord(dataDir: string, rec: DeployRecord): Promise<void> {
  await writeAsync(statePath(dataDir, rec.project, rec.env), Buffer.from(JSON.stringify(rec, null, 2) + '\n'), 0o600);
}

/** Whether pgid still leads a group of this run (Linux: its environment names the run); false when unknown. */
function groupOfRun(pgid: number, run: string): boolean {
  if (pgid <= 0 || run === '') return false;
  try {
    const environ = readFileSync(`/proc/${pgid}/environ`, 'latin1');
    return environ.split('\0').includes(`${RunMarkerVar}=${run}`);
  } catch {
    return false;
  }
}

/**
 * recoverDeploys: every record a killed station left running becomes interrupted, its process group killed when it
 * is provably the run's. Answers the records it changed.
 */
export async function recoverDeploys(dataDir: string, now: Date, log: (line: string) => void): Promise<DeployRecord[]> {
  let names: string[];
  try {
    names = await readdir(stateDir(dataDir));
  } catch {
    return [];
  }
  const out: DeployRecord[] = [];
  for (const name of names.filter((n) => n.endsWith('.json')).sort()) {
    let rec: DeployRecord;
    try {
      rec = JSON.parse(await readFile(join(stateDir(dataDir), name), 'utf8')) as DeployRecord;
    } catch {
      continue;
    }
    if (rec.result !== ResultRunning) continue;
    let killed = false;
    if (groupOfRun(rec.pgid, rec.run)) {
      try {
        process.kill(-rec.pgid, 'SIGKILL');
        killed = true;
      } catch {
        // the group ended meanwhile
      }
    }
    rec.result = ResultInterrupted;
    rec.ended_at = now.toISOString();
    rec.detail = `the station stopped during ${rec.step || 'the deploy'}; it is not run again by itself${killed ? '' : rec.pgid > 0 ? ` (process group ${rec.pgid} may still be running)` : ''}`;
    await writeRecord(dataDir, rec);
    await rm(runDir(dataDir, rec.run), { recursive: true, force: true }).catch(() => {});
    log(`daemon: env ${rec.project}/${rec.env}: the deploy of ${rec.commit.slice(0, 12)} was interrupted by a station stop; deploy it again by hand`);
    out.push(rec);
  }
  return out;
}
