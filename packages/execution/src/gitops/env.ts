import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { errorText, utf8Prefix, writeAsync } from '@polyforge/kernel';
import { DirRepos } from './layout.ts';
import { environ, wrapError, type GitResult } from './exec.ts';
import { seams } from './seams.ts';
import { compareNames } from '../repo-files.ts';

export type EventSink = (kind: string, body: Record<string, unknown>) => void;

export interface Opts {
  workItemID: string;
  capsuleDir: string;
  gitDir: string;
  remoteURL: string;
  username: string;
  secret: string;
  eventSink?: EventSink | null;
  carrierAlerts?: CarrierAlerts | null;
}

export interface PushTimings {
  commitMs: number;
  pushMs: number;
}

export interface CommitPushResult {
  sha: string;
  pushed: boolean;
  timings: PushTimings;
  err: Error | null;
}

interface WiLock {
  refs: number;
  tail: Promise<void>;
}

const locks = new Map<string, WiLock>();

export async function lock(workItemID: string): Promise<() => void> {
  let l = locks.get(workItemID);
  if (!l) {
    l = { refs: 0, tail: Promise.resolve() };
    locks.set(workItemID, l);
  }
  l.refs++;
  const prev = l.tail;
  let open!: () => void;
  l.tail = new Promise<void>((r) => (open = r));
  await prev;
  const entry = l;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    open();
    if (--entry.refs === 0 && locks.get(workItemID) === entry) locks.delete(workItemID);
  };
}

export function optsEnv(o: Opts): string[] {
  return [...environ(), 'GIT_DIR=' + o.gitDir, 'GIT_WORK_TREE=' + o.capsuleDir];
}

export function gitT(timeoutMs: number, env: readonly string[] | null, dir: string, ...args: string[]): Promise<GitResult> {
  return seams.gitTimedCtx(null, timeoutMs, env, dir, ...args);
}

export async function hubEnv(o: Opts, bindRepo: boolean, additions: readonly string[] | null): Promise<string[]> {
  const global = await emptyGlobalConfig(o);
  const env: string[] = [];
  for (const kv of environ()) {
    if (!kv.startsWith('GIT_')) env.push(kv);
  }
  env.push(
    'GIT_CONFIG_NOSYSTEM=1',
    'GIT_CONFIG_GLOBAL=' + global,
    'GIT_HTTP_LOW_SPEED_LIMIT=1000',
    'GIT_HTTP_LOW_SPEED_TIME=60',
  );
  if (bindRepo) env.push('GIT_DIR=' + o.gitDir, 'GIT_WORK_TREE=' + o.capsuleDir);
  if (additions) env.push(...additions);
  return env;
}

export const emptyConfigName = 'empty.config';

/** Checked before each use: anything but an empty regular file (text, a symlink) is rebuilt. */
export async function emptyGlobalConfig(o: Opts): Promise<string> {
  const base = path.dirname(o.gitDir);
  if (o.gitDir === '' || base === '.') {
    throw new Error(`gitops: the empty git config for ${o.workItemID} needs the external git-dir (Opts.GitDir is ${JSON.stringify(o.gitDir)})`);
  }
  const p = path.join(base, emptyConfigName);
  try {
    const st = await fsp.lstat(p);
    if (st.isFile() && st.size === 0) return p;
  } catch {}
  try {
    await writeAsync(p, new Uint8Array(0), 0o444);
  } catch (err) {
    throw wrapError(`gitops: rebuilding the empty git config ${p}: `, asError(err));
  }
  return p;
}

export function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export const pushedRef = 'refs/remotes/origin/main';

export function infoExcludePath(o: Opts): string {
  const gitDir = o.gitDir !== '' ? o.gitDir : path.join(o.capsuleDir, '.git');
  return path.join(gitDir, 'info', 'exclude');
}

export async function lstatOrNull(p: string): Promise<import('node:fs').Stats | null> {
  try {
    return await fsp.lstat(p);
  } catch {
    return null;
  }
}

export function carrierRefFailed(o: Opts, repo: string, ref: string, chainOK: boolean, detail: string): void {
  if (!chainOK || !o.eventSink || !first(o.carrierAlerts, ref)) return;
  o.eventSink(EventCarrierPushFailed, { repo, ref, error: eventDetail(detail) });
}

export const eventDetailMax = 2048;

export function eventDetail(s: string): string {
  const prefix = utf8Prefix(s, eventDetailMax);
  return prefix === s ? s : prefix + '…(truncated)';
}

export const staleLockAgeMs = 10 * 60 * 1000;

export interface Credential {
  additions: string[];
  cleanup: () => Promise<void>;
}

const noCredential: Credential = { additions: [], cleanup: async () => {} };

export async function credentialEnv(o: Opts): Promise<Credential> {
  if (o.username === '' || o.secret === '') return noCredential;
  if (!o.remoteURL.startsWith('http://') && !o.remoteURL.startsWith('https://')) return noCredential;
  const base = path.dirname(o.gitDir);
  if (o.gitDir === '' || base === '.') {
    throw new Error(`gitops: credential delivery for ${o.workItemID} needs the external git-dir (Opts.GitDir is ${JSON.stringify(o.gitDir)})`);
  }
  const dir = path.join(base, 'askpass');
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  await fsp.chmod(dir, 0o700);
  const suffix = randomBytes(8).toString('hex');
  const script = path.join(dir, 'askpass-' + o.workItemID + '-' + suffix);
  const body =
    '#!/bin/sh\n' +
    'case "$1" in\n' +
    "  Username*) printf '%s\\n' " + shellQuote(o.username) + ' ;;\n' +
    "  *) printf '%s\\n' " + shellQuote(o.secret) + ' ;;\n' +
    'esac\n';
  await fsp.writeFile(script, body, { mode: 0o700 });
  return {
    additions: ['GIT_ASKPASS=' + script, 'GIT_TERMINAL_PROMPT=0'],
    // Only the own script goes: another work item may sit between its mkdir of the shared directory and its write.
    cleanup: async () => {
      await fsp.rm(script, { force: true }).catch(() => {});
    },
  };
}

export function shellQuote(s: string): string {
  return "'" + s.split("'").join("'\\''") + "'";
}

export const tempFilePattern = '.*.tmp';

/** git's index.lock holds no PID, so age is the only safe signal. */
export async function cleanStaleLocks(gitDir: string): Promise<void> {
  if (gitDir === '') return;
  const lockPath = path.join(gitDir, 'index.lock');
  let st;
  try {
    st = await fsp.stat(lockPath);
  } catch {
    return;
  }
  if (Date.now() - st.mtimeMs < staleLockAgeMs) return;
  await fsp.unlink(lockPath);
}

/** Only for a caller that has just reaped every step process of the work item. */
export async function clearIndexLocks(workItemID: string, gitDir: string, capsuleDir: string): Promise<string[]> {
  const release = await lock(workItemID);
  try {
    const paths: string[] = [];
    if (gitDir !== '') paths.push(path.join(gitDir, 'index.lock'));
    if (capsuleDir !== '') {
      const reposDir = path.join(capsuleDir, DirRepos);
      let names: string[] = [];
      try {
        names = (await fsp.readdir(reposDir)).sort(compareNames);
      } catch {}
      for (const n of names) {
        const p = path.join(reposDir, n, '.git', 'index.lock');
        if (await lstatOrNull(p)) paths.push(p);
        const worktrees = path.join(reposDir, n, '.git', 'worktrees');
        let linked: string[] = [];
        try {
          linked = (await fsp.readdir(worktrees)).sort(compareNames);
        } catch {}
        for (const w of linked) {
          const q = path.join(worktrees, w, 'index.lock');
          if (await lstatOrNull(q)) paths.push(q);
        }
      }
    }
    const removed: string[] = [];
    for (const p of paths) {
      try {
        await fsp.unlink(p);
        removed.push(p);
      } catch {}
    }
    return removed;
  } finally {
    release();
  }
}

export const EventTaskRefDiverged = 'task_ref_diverged';

export const EventCarrierPushFailed = 'carrier_push_failed';

export class CarrierAlerts {
  private readonly m = new Set<string>();
  private readonly diverged = new Set<string>();

  first(ref: string): boolean {
    if (this.m.has(ref)) return false;
    this.m.add(ref);
    return true;
  }

  firstDiverged(ref: string): boolean {
    if (this.diverged.has(ref)) return false;
    this.diverged.add(ref);
    return true;
  }

  clear(ref: string): void {
    this.m.delete(ref);
    this.diverged.delete(ref);
  }
}

function first(a: CarrierAlerts | null | undefined, ref: string): boolean {
  return a ? a.first(ref) : true;
}

export function firstDiverged(a: CarrierAlerts | null | undefined, ref: string): boolean {
  return a ? a.firstDiverged(ref) : true;
}

export function isNonFastForward(err: unknown, out: string): boolean {
  let msg = out;
  if (err !== null && err !== undefined) msg += ' ' + errorText(err);
  return msg.includes('non-fast-forward') || msg.includes('(fetch first)');
}
