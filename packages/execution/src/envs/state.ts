import { mkdirSync, readFileSync } from 'node:fs';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { write, writeAsync } from '@polyforge/kernel';

export const ResultRunning = 'running';
export const ResultOK = 'ok';
export const ResultFailed = 'failed';
export const ResultTimeout = 'timeout';
export const ResultInterrupted = 'interrupted';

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
  step: string;
  exit: number | null;
  detail: string;
  started_at: string;
  ended_at: string;
  log: string;
  pgid: number;
}

export function envsRoot(dataDir: string): string {
  return join(dataDir, 'envs');
}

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

/** Synchronous: the running record must be on disk before the deploy's first process exists. */
export function writeRecordSync(dataDir: string, rec: DeployRecord): void {
  mkdirSync(stateDir(dataDir), { recursive: true, mode: 0o700 });
  write(statePath(dataDir, rec.project, rec.env), Buffer.from(JSON.stringify(rec, null, 2) + '\n'), 0o600);
}

export async function writeRecord(dataDir: string, rec: DeployRecord): Promise<void> {
  await writeAsync(statePath(dataDir, rec.project, rec.env), Buffer.from(JSON.stringify(rec, null, 2) + '\n'), 0o600);
}

function groupOfRun(pgid: number, run: string): boolean {
  if (pgid <= 0 || run === '') return false;
  try {
    const environ = readFileSync(`/proc/${pgid}/environ`, 'latin1');
    return environ.split('\0').includes(`${RunMarkerVar}=${run}`);
  } catch {
    return false;
  }
}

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
      } catch {}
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
