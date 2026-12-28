import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { PfError, errorText, utf8Prefix, writeAsync } from '@polyforge/kernel';
import { ERROR_CODES, decode } from '@polyforge/contract/host';
import { CapsuleJSON, DirRepos, GitignoreContent, Identity } from './layout.ts';
import { ctxError, environ, exitCode, runGitCtx, wrapError, type GitResult } from './exec.ts';
import { seams } from './seams.ts';
import { diagnoseOversize, leaveOutOversize, announceOversize, infoExcludePath, escapeIgnore } from './oversize.ts';
import { compareNames, missing } from '../repo-files.ts';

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

export const ErrEmptyHistory: Error = new Error('gitops: empty capsule history (clean tree with no standing HEAD)');

export const localGitlinkPrefix = 'LOCAL_GITLINK_DETECTED';

export function isLocalGitlink(err: unknown): boolean {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (e instanceof PfError) {
      return e.code === ERROR_CODES.ErrGitGitlink && e.detail.startsWith(localGitlinkPrefix);
    }
  }
  return false;
}

async function stagedGitlinks(env: readonly string[] | null, dir: string): Promise<{ paths: string[]; err: Error | null }> {
  const r = await seams.git(env, dir, 'ls-files', '-z', '--stage');
  if (r.err) return { paths: [], err: r.err };
  const paths: string[] = [];
  for (const line of r.out.split('\0')) {
    const i = line.indexOf('\t');
    if (i < 0) continue;
    const f = line.slice(0, i).match(/\P{White_Space}+/gu) ?? [];
    if (f.length > 0 && f[0] === '160000') paths.push(line.slice(i + 1));
  }
  return { paths, err: null };
}

function inScratch(p: string): boolean {
  return p.startsWith('scratch/') && !/[\n\r]/.test(p);
}

export async function refuseGitlink(env: readonly string[] | null, dir: string, found: string, p: string): Promise<Error> {
  await seams.git(env, dir, 'reset', '-q');
  return gitlinkRefusal(found, 'No commit was created. ', p);
}

function gitlinkRefusal(found: string, done: string, p: string): PfError {
  let remedy =
    'Clean it: move the embedded repository out of the capsule (or add ' + p + ' to the capsule .gitignore); ' +
    'if, and only if, its history is disposable, delete its .git directory (' + path.join(p, '.git') + ') instead. ' +
    'Then `git rm --cached ' + p + '` if it is still staged, and retry; ' +
    'verify with `git ls-files --stage | grep ^160000` (must be empty).';
  if (p.startsWith('repos/') || p.startsWith('artifacts/release-')) {
    remedy =
      'The capsule .gitignore no longer ignores ' + p + ': restore it (it must contain ' +
      GitignoreContent.trim().split('\n').join(' and ') +
      ') and retry. Do NOT delete ' + path.join(p, '.git') + ' — that destroys the task repo\'s history.';
  }
  return new PfError(
    ERROR_CODES.ErrGitGitlink,
    localGitlinkPrefix + ': ' + found +
      ' — an embedded git repository would poison the capsule chain (aihub\'s pre-receive rejects mode 160000 on every push, forever). ' +
      done + remedy,
  );
}

export const pushedRef = 'refs/remotes/origin/main';

async function checkUnpushedGitlinks(o: Opts): Promise<Error | null> {
  const env = optsEnv(o);
  let rng = 'HEAD';
  if (!(await seams.git(env, o.capsuleDir, 'rev-parse', '--verify', '-q', pushedRef)).err) {
    rng = pushedRef + '..HEAD';
  }
  const r = await seams.git(env, o.capsuleDir, 'log', '--no-renames', '--raw', '--format=commit %H', rng);
  if (r.err) return null;
  let commit = '';
  for (const line of r.out.split('\n')) {
    if (line.startsWith('commit ')) {
      commit = line.slice('commit '.length);
      continue;
    }
    const i = line.indexOf('\t');
    const f = (i < 0 ? line : line.slice(0, i)).match(/\P{White_Space}+/gu) ?? [];
    if (i >= 0 && f.length === 5 && f[1] === '160000' && f[4] !== 'D') {
      const p = line.slice(i + 1);
      return gitlinkRefusal(
        'unpushed commit ' + commit + ' records a gitlink (mode 160000) at ' + p,
        'Nothing was pushed. Undo the unpushed commits first: `git reset --soft ' + pushedRef + '` in the capsule (the work stays staged), then: ',
        p,
      );
    }
  }
  return null;
}

export function uncheckedOutPath(msg: string): string {
  const i = msg.indexOf("' does not have a commit checked out");
  if (i < 0) return '';
  const before = msg.slice(0, i);
  let p = before.slice(before.lastIndexOf("'") + 1);
  if (p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

/** A signal does not cut status, add and commit short: a killed one leaves index.lock behind. */
export async function commitPush(signal: AbortSignal | null, o: Opts, message: string): Promise<CommitPushResult> {
  const release = await lock(o.workItemID);
  const timings: PushTimings = { commitMs: 0, pushMs: 0 };
  const fail = (err: Error): CommitPushResult => ({ sha: '', pushed: false, timings, err });
  try {
    if (signal?.aborted) {
      return fail(ctxError(signal));
    }
    try {
      await cleanStaleLocks(o.gitDir);
      await excludeTempFiles(o);
    } catch (err) {
      return fail(asError(err));
    }
    const env = optsEnv(o);
    let fresh;
    try {
      fresh = await leaveOutOversize(o, env, []);
    } catch (err) {
      return fail(asError(err));
    }
    announceOversize(o, fresh);
    const status = await seams.git(env, o.capsuleDir, 'status', '--porcelain');
    if (status.err) return fail(status.err);
    if (status.out.trim() !== '') {
      const skipped = new Set<string>();
      const skipScratch = async (paths: readonly string[]): Promise<void> => {
        for (const p of paths) skipped.add(p);
        await appendInfoExclude(o, paths.map((p) => '/' + escapeIgnore(p)));
        process.stderr.write(`gitops: ${o.workItemID}: skipped embedded git repositories under scratch/: ${paths.join(', ')}\n`);
      };
      for (;;) {
        const add = await seams.git(env, o.capsuleDir, 'add', '-A');
        if (add.err) {
          if (add.err.message.includes('does not have a commit checked out')) {
            const p = uncheckedOutPath(add.err.message);
            if (inScratch(p) && !skipped.has(p)) {
              await skipScratch([p]);
              continue;
            }
            return fail(await refuseGitlink(env, o.capsuleDir, 'embedded git repository without a commit checked out at ' + p, p));
          }
          return fail(add.err);
        }
        const gl = await stagedGitlinks(env, o.capsuleDir);
        if (gl.err) return fail(gl.err);
        const scratchPaths = gl.paths.filter((p) => inScratch(p) && !skipped.has(p));
        const otherPaths = gl.paths.filter((p) => !inScratch(p) || skipped.has(p));
        if (scratchPaths.length > 0) {
          await skipScratch(scratchPaths);
          if (otherPaths.length > 0) {
            return fail(await refuseGitlink(env, o.capsuleDir, 'staged gitlink (mode 160000) at ' + otherPaths.join(', '), otherPaths[0]!));
          }
          const unstage = await seams.git(env, o.capsuleDir, '--literal-pathspecs', 'rm', '--cached', '-f', '-q', '--', ...scratchPaths);
          if (unstage.err) return fail(unstage.err);
          continue;
        }
        if (otherPaths.length > 0) {
          return fail(await refuseGitlink(env, o.capsuleDir, 'staged gitlink (mode 160000) at ' + otherPaths.join(', '), otherPaths[0]!));
        }
        break;
      }
      const staged = await seams.git(env, o.capsuleDir, 'status', '--porcelain');
      if (staged.err) return fail(staged.err);
      if (staged.out.trim() !== '') {
        const commitStart = Date.now();
        const c = await seams.git(env, o.capsuleDir, 'commit', '-m', message);
        timings.commitMs = Date.now() - commitStart;
        if (c.err) return fail(c.err);
      }
    }
    const sha = await seams.git(env, o.capsuleDir, 'rev-parse', 'HEAD');
    if (sha.err) {
      return fail(new Error(`${ErrEmptyHistory.message}: ${sha.err.message}`, { cause: ErrEmptyHistory }));
    }
    const p = await pushLocked(signal, o);
    timings.pushMs = p.pushMs;
    return { sha: sha.out.trim(), pushed: p.pushed, timings, err: p.err };
  } finally {
    release();
  }
}

async function pushLocked(signal: AbortSignal | null, o: Opts): Promise<{ pushed: boolean; pushMs: number; err: Error | null }> {
  if (o.remoteURL === '') {
    return { pushed: false, pushMs: 0, err: new PfError(ERROR_CODES.ErrGitUnauthorized, 'no push remote configured') };
  }
  const gl = await checkUnpushedGitlinks(o);
  if (gl) return { pushed: false, pushMs: 0, err: gl };
  let cred: Credential;
  try {
    cred = await credentialEnv(o);
  } catch (err) {
    return { pushed: false, pushMs: 0, err: asError(err) };
  }
  let perr: Error | null;
  let pushMs: number;
  try {
    let env: string[];
    try {
      env = await hubEnv(o, true, cred.additions);
    } catch (err) {
      return { pushed: false, pushMs: 0, err: new PfError(ERROR_CODES.ErrGitInternal, errorText(err)) };
    }
    const pushStart = Date.now();
    const r = await seams.gitTimedCtx(signal, seams.chainRemoteTimeoutMs, env, o.capsuleDir, 'push', o.remoteURL, 'HEAD:refs/heads/main');
    pushMs = Date.now() - pushStart;
    perr = null;
    if (r.err) {
      perr = await diagnoseOversize(o, new PfError(ERROR_CODES.ErrGitInternal, r.out.trim() + ': ' + r.err.message));
    } else {
      await seams.git(optsEnv(o), o.capsuleDir, 'update-ref', pushedRef, 'HEAD');
    }
  } finally {
    await cred.cleanup();
  }
  if (signal?.aborted) {
    process.stderr.write(`gitops: ${o.workItemID}: task-ref push skipped: the publish ended (${ctxError(signal).message})\n`);
    return { pushed: perr === null, pushMs, err: perr };
  }
  await pushTaskRefsLocked(o, perr === null);
  return { pushed: perr === null, pushMs, err: perr };
}

export const TaskCarrierNamespace = 'refs/pf-task/';

export function taskRefName(repo: string): string {
  return TaskCarrierNamespace + repo;
}

export interface CarrierSrc {
  name: string;
  objects: string;
  sha: string;
}

async function readDirSorted(dir: string): Promise<import('node:fs').Dirent[]> {
  const ents = await fsp.readdir(dir, { withFileTypes: true });
  return ents.sort((a, b) => compareNames(a.name, b.name));
}

export async function pushTaskRefsLocked(o: Opts, chainOK: boolean): Promise<{ reposDir: string; srcs: CarrierSrc[]; failed: string[] }> {
  let reposDir = path.join(o.capsuleDir, DirRepos);
  let ents;
  try {
    ents = await readDirSorted(reposDir);
  } catch {
    return { reposDir: '', srcs: [], failed: [] };
  }
  try {
    reposDir = await fsp.realpath(reposDir);
  } catch (err) {
    return { reposDir: '', srcs: [], failed: ['repos/ (' + errorText(err) + ')'] };
  }
  const srcs: CarrierSrc[] = [];
  const failed: string[] = [];
  for (const e of ents) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    const src = await carrierSourceT(o, reposDir, e.name);
    if (src.reason !== '') {
      process.stderr.write(`gitops: ${o.workItemID}: task-ref push for repo ${e.name} refused (task-repo state may not survive a re-claim): ${src.reason}\n`);
      carrierFailed(o, e.name, chainOK, 'carrier push refused: ' + src.reason);
      failed.push(e.name);
      continue;
    }
    if (src.sha === '') continue;
    srcs.push({ name: e.name, objects: src.objects, sha: src.sha });
  }
  if (srcs.length === 0) return { reposDir, srcs, failed };
  let cred: Credential;
  try {
    cred = await credentialEnv(o);
  } catch (cerr) {
    process.stderr.write(`gitops: ${o.workItemID}: task-ref push skipped (credential prep failed): ${errorText(cerr)}\n`);
    for (const s of srcs) failed.push(s.name);
    return { reposDir, srcs, failed };
  }
  try {
    for (const s of srcs) {
      const r = await pushCarrier(o, reposDir, s.objects, s.sha, s.name, cred.additions);
      if (r.behind) {
        process.stderr.write(`gitops: ${o.workItemID}: task-ref push for repo ${s.name}: HEAD ${s.sha} is behind the carried head — nothing to carry, carrier kept\n`);
      }
      if (!r.err) {
        o.carrierAlerts?.clear(taskRefName(s.name));
        continue;
      }
      const detail = r.err.message;
      process.stderr.write(`gitops: ${o.workItemID}: task-ref push for repo ${s.name} failed (task-repo state may not survive a re-claim): ${detail}: ${r.out.trim()}\n`);
      carrierFailed(o, s.name, chainOK, detail);
      failed.push(s.name);
      if (
        isNonFastForward(r.err, r.out) && chainOK && o.eventSink &&
        firstDiverged(o.carrierAlerts, taskRefName(s.name))
      ) {
        o.eventSink(EventTaskRefDiverged, { repo: s.name, ref: taskRefName(s.name), error: eventDetail(r.err.message) });
      }
    }
  } finally {
    await cred.cleanup();
  }
  return { reposDir, srcs, failed };
}

export async function carrierEnv(o: Opts, reposDir: string): Promise<string[]> {
  const global = await emptyGlobalConfig(o);
  const env: string[] = [];
  for (const kv of environ()) {
    if (!kv.startsWith('GIT_')) env.push(kv);
  }
  env.push('GIT_CONFIG_NOSYSTEM=1', 'GIT_CONFIG_GLOBAL=' + global, 'GIT_CEILING_DIRECTORIES=' + reposDir);
  return env;
}

export const carrierFlags: readonly string[] = ['-c', 'credential.helper=', '-c', 'http.proxy='];

export async function carrierSourceT(o: Opts, reposDir: string, name: string): Promise<{ objects: string; sha: string; reason: string }> {
  const dir = path.join(reposDir, name);
  const gitDir = path.join(dir, '.git');
  let env: string[];
  try {
    env = await carrierEnv(o, reposDir);
  } catch (err) {
    return { objects: '', sha: '', reason: 'repos/' + name + ': ' + errorText(err) };
  }
  const flags = [...carrierFlags, '-c', 'safe.directory=' + dir];
  let reason = await carrierLayoutRefusal(gitDir);
  if (reason === carrierAlternatesRefusal) {
    reason = await carrierSelfContainBorrowedStore(o, dir, gitDir, env, flags);
    if (reason === '') reason = await carrierLayoutRefusal(gitDir);
  }
  if (reason !== '') return { objects: '', sha: '', reason: 'repos/' + name + ': ' + reason };
  const objects = path.join(gitDir, 'objects');
  const abs = await gitT(seams.carrierCheckTimeoutMs, env, dir, ...flags, 'rev-parse', '--absolute-git-dir');
  if (abs.err || abs.out.trim() !== gitDir) {
    return { objects: '', sha: '', reason: 'git does not resolve repos/' + name + ' to its own .git directory' };
  }
  const h = await gitT(seams.carrierCheckTimeoutMs, env, dir, ...flags, 'rev-parse', '--verify', '-q', 'HEAD^{commit}');
  if (h.err) return { objects, sha: '', reason: '' };
  return { objects, sha: h.out.trim(), reason: '' };
}

export const carrierAlternatesRefusal = 'borrows objects from another store (objects/info/alternates)';

export const carrierHealAside = '.pf-heal';

async function lstatOrNull(p: string): Promise<import('node:fs').Stats | null> {
  try {
    return await fsp.lstat(p);
  } catch {
    return null;
  }
}

/** Repack first, then cut the borrow, then fsck: a failed check can still put the record back. */
async function carrierSelfContainBorrowedStore(o: Opts, dir: string, gitDir: string, env: string[], flags: string[]): Promise<string> {
  const altPath = path.join(gitDir, 'objects', 'info', 'alternates');
  const aside = altPath + carrierHealAside;
  try {
    await fsp.lstat(altPath);
  } catch (err) {
    if (missing(err)) {
      if (!(await lstatOrNull(aside))) return '';
      try {
        await fsp.rename(aside, altPath);
      } catch {
        return carrierAlternatesRefusal;
      }
    }
  }
  const rp = await gitT(seams.carrierPushTimeoutMs, env, dir, ...flags, 'repack', '-a', '-d');
  if (rp.err) {
    process.stderr.write(`gitops: ${o.workItemID}: cannot self-contain ${dir} (repack): ${rp.err.message}: ${rp.out.trim()}\n`);
    return carrierAlternatesRefusal;
  }
  try {
    await fsp.rename(altPath, aside);
  } catch {
    return carrierAlternatesRefusal;
  }
  if (seams.carrierHealCut) await seams.carrierHealCut(dir);
  const fsck = await gitT(seams.carrierPushTimeoutMs, env, dir, ...flags, 'fsck', '--connectivity-only');
  if (fsck.err) {
    process.stderr.write(`gitops: ${o.workItemID}: cannot self-contain ${dir} (still incomplete without the borrowed store): ${fsck.err.message}: ${fsck.out.trim()}\n`);
    try {
      await fsp.rename(aside, altPath);
    } catch (rerr) {
      process.stderr.write(`gitops: ${o.workItemID}: cannot restore the borrowed store of ${dir}: ${errorText(rerr)}\n`);
    }
    return carrierAlternatesRefusal;
  }
  try {
    await fsp.rm(aside);
  } catch (err) {
    process.stderr.write(`gitops: ${o.workItemID}: cannot drop the borrowed-store record of ${dir}: ${errorText(err)}\n`);
    return carrierAlternatesRefusal;
  }
  return '';
}

export async function carrierLayoutRefusal(gitDir: string): Promise<string> {
  const st = await lstatOrNull(gitDir);
  if (!st || !st.isDirectory()) return '.git is not a real directory (missing, a symlink or a gitfile)';
  if (await lstatOrNull(path.join(gitDir, 'commondir'))) return '.git/commondir redirects to another repository';
  const info = path.join(gitDir, 'objects', 'info');
  if (await lstatOrNull(path.join(info, 'http-alternates'))) return 'borrows objects from another store (objects/info/http-alternates)';
  if (await lstatOrNull(path.join(info, 'alternates'))) return carrierAlternatesRefusal;
  if (await lstatOrNull(path.join(info, 'alternates' + carrierHealAside))) return carrierAlternatesRefusal;
  return '';
}

async function pushCarrier(
  o: Opts,
  reposDir: string,
  objects: string,
  sha: string,
  name: string,
  credAdditions: readonly string[],
): Promise<{ out: string; behind: boolean; err: Error | null }> {
  let env: string[];
  try {
    env = await carrierEnv(o, reposDir);
  } catch (err) {
    return { out: '', behind: false, err: asError(err) };
  }
  const t = await carrierTempRepo(o, env, objects);
  try {
    if (t.err) return { out: t.out, behind: false, err: t.err };
    const tmp = t.tmp;
    const u = await gitT(seams.carrierCheckTimeoutMs, env, tmp, ...carrierTmpFlags(tmp), 'update-ref', 'refs/pf-carrier/tmp', sha);
    if (u.err) return { out: u.out, behind: false, err: u.err };
    const ref = taskRefName(name);
    const boundary = await carrierBoundary(o, env, tmp, reposDir, name, sha, credAdditions);
    try {
      await fsp.writeFile(path.join(tmp, 'shallow'), boundary + '\n', { mode: 0o600 });
    } catch (err) {
      return { out: '', behind: false, err: asError(err) };
    }
    const p = await carrierPush(o, env, tmp, sha + ':' + ref, credAdditions);
    if (!p.err || !isNonFastForward(p.err, p.out)) return { out: p.out, behind: false, err: p.err };
    const tip = await carrierTip(o, env, tmp, ref, credAdditions);
    if (tip === '') return { out: p.out, behind: false, err: p.err };
    if (await carrierIsAncestor(env, tmp, sha, tip)) return { out: p.out, behind: true, err: null };
    if (!(await carrierContainsTip(o, env, tmp, tip, sha))) return { out: p.out, behind: false, err: p.err };
    const rp = await carrierReconcilePush(o, env, tmp, sha, ref, tip, credAdditions);
    return { out: rp.out, behind: false, err: rp.err };
  } finally {
    if (t.tmp !== '') await fsp.rm(t.tmp, { recursive: true, force: true }).catch(() => {});
  }
}

async function carrierBoundary(
  o: Opts,
  env: string[],
  tmp: string,
  reposDir: string,
  name: string,
  sha: string,
  credAdditions: readonly string[],
): Promise<string> {
  const up = await carrierUpstreamBoundary(o, reposDir, name, sha);
  if (up.usable && up.roots !== '') return up.roots;
  const tip = await carrierTip(o, env, tmp, taskRefName(name), credAdditions);
  if (tip !== '' && tip !== sha && (await carrierIsAncestor(env, tmp, tip, sha))) return tip;
  const base = await carrierBaselineBoundary(o, env, tmp, name, sha);
  if (base !== '') return base;
  return sha;
}

async function carrierUpstreamBoundary(o: Opts, reposDir: string, name: string, headSha: string): Promise<{ roots: string; usable: boolean }> {
  const dir = path.join(reposDir, name);
  const flags = [...carrierFlags, '-c', 'safe.directory=' + dir];
  let env: string[];
  try {
    env = await carrierEnv(o, reposDir);
  } catch {
    return { roots: '', usable: false };
  }
  const refs = await gitT(seams.carrierCheckTimeoutMs, env, dir, ...flags, 'for-each-ref', '--format=%(objectname)', 'refs/remotes/origin');
  if (refs.err || refs.out.trim() === '') return { roots: '', usable: false };
  const r = await gitT(seams.carrierCheckTimeoutMs, env, dir, ...flags, 'rev-list', '--boundary', headSha, '--not', '--exclude=origin/polyforge/*', '--remotes=origin');
  if (r.err) return { roots: '', usable: false };
  const found: string[] = [];
  for (let line of r.out.split('\n')) {
    line = line.trim();
    if (!line.startsWith('-')) continue;
    const s = line.slice(1);
    if (s !== '') found.push(s);
  }
  return { roots: found.join('\n'), usable: true };
}

async function carrierBaselineBoundary(o: Opts, env: string[], tmp: string, name: string, headSha: string): Promise<string> {
  const baseline = await capsuleRepoBaseline(o.capsuleDir, name);
  if (baseline === '' || baseline === headSha || !(await carrierIsAncestor(env, tmp, baseline, headSha))) return '';
  return baseline;
}

async function carrierIsAncestor(env: string[], tmp: string, ancestor: string, commit: string): Promise<boolean> {
  const r = await gitT(seams.carrierCheckTimeoutMs, env, tmp, ...carrierTmpFlags(tmp), 'merge-base', '--is-ancestor', ancestor, commit);
  return r.err === null;
}

async function capsuleRepoBaseline(capsuleDir: string, name: string): Promise<string> {
  let raw: string;
  try {
    raw = await fsp.readFile(path.join(capsuleDir, CapsuleJSON), 'utf8');
  } catch {
    return '';
  }
  try {
    const repos = decode(Identity, raw).repos;
    if (!repos) return '';
    const v = repos instanceof Map ? repos.get(name) : Object.hasOwn(repos, name) ? (repos as Record<string, string>)[name] : undefined;
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
}

async function carrierTip(o: Opts, env: string[], tmp: string, ref: string, credAdditions: readonly string[]): Promise<string> {
  const r = await gitT(seams.carrierPushTimeoutMs, [...env, ...credAdditions], tmp, ...carrierTmpFlags(tmp), ...carrierProtocolFlags(o), 'ls-remote', o.remoteURL, ref);
  if (r.err) return '';
  for (const line of r.out.split('\n')) {
    const f = line.match(/\P{White_Space}+/gu) ?? [];
    if (f.length === 2 && f[1] === ref) return f[0]!;
  }
  return '';
}

async function carrierContainsTip(o: Opts, env: string[], tmp: string, tip: string, headSha: string): Promise<boolean> {
  const tipEntries = await carrierTreeEntries(env, tmp, tip);
  if (!tipEntries) return false;
  const headEntries = await carrierTreeEntries(env, tmp, headSha);
  if (!headEntries) return false;
  for (const [p, entry] of tipEntries) {
    if (headEntries.get(p) !== entry) return false;
  }
  return true;
}

async function carrierTreeEntries(env: string[], tmp: string, commit: string): Promise<Map<string, string> | null> {
  const r = await gitT(seams.carrierCheckTimeoutMs, env, tmp, ...carrierTmpFlags(tmp), 'ls-tree', '-r', '-z', commit);
  if (r.err) return null;
  const entries = new Map<string, string>();
  for (const rec of r.out.split('\x00')) {
    const i = rec.indexOf('\t');
    if (i >= 0 && rec.length > i + 1) entries.set(rec.slice(i + 1), rec.slice(0, i));
  }
  return entries;
}

export async function carrierTempRepo(o: Opts, env: string[], objects: string): Promise<{ tmp: string; out: string; err: Error | null }> {
  const base = o.gitDir !== '' ? path.dirname(o.gitDir) : os.tmpdir();
  let tmp: string;
  try {
    tmp = await fsp.mkdtemp(path.join(base, 'pf-carrier-'));
  } catch (err) {
    return { tmp: '', out: '', err: asError(err) };
  }
  const r = await gitT(seams.carrierCheckTimeoutMs, env, tmp, 'init', '-q', '--bare', '--template=', tmp);
  if (r.err) return { tmp, out: r.out, err: r.err };
  if (objects === '') return { tmp, out: '', err: null };
  try {
    await fsp.mkdir(path.join(tmp, 'objects', 'info'), { recursive: true, mode: 0o700 });
    await fsp.writeFile(path.join(tmp, 'objects', 'info', 'alternates'), objects + '\n', { mode: 0o600 });
  } catch (err) {
    return { tmp, out: '', err: asError(err) };
  }
  return { tmp, out: '', err: null };
}

export function carrierTmpFlags(tmp: string): string[] {
  return ['--git-dir=' + tmp, ...carrierFlags];
}

export function carrierProtocolFlags(o: Opts): string[] {
  let scheme = 'file';
  const i = o.remoteURL.indexOf('://');
  if (i > 0) scheme = o.remoteURL.slice(0, i);
  return ['-c', 'protocol.allow=never', '-c', 'protocol.' + scheme + '.allow=always'];
}

function carrierReconcilePush(o: Opts, env: string[], tmp: string, sha: string, ref: string, tip: string, credAdditions: readonly string[]): Promise<GitResult> {
  return carrierPush(o, env, tmp, sha + ':' + ref, credAdditions, '--force-with-lease=' + ref + ':' + tip);
}

export function carrierPush(o: Opts, env: string[], tmp: string, refspec: string, credAdditions: readonly string[], ...opts: string[]): Promise<GitResult> {
  const args = [...carrierTmpFlags(tmp), ...carrierProtocolFlags(o), 'push', '--no-recurse-submodules', ...opts, o.remoteURL, refspec];
  return gitT(seams.carrierPushTimeoutMs, [...env, ...credAdditions], tmp, ...args);
}

export function carrierFailed(o: Opts, repo: string, chainOK: boolean, detail: string): void {
  carrierRefFailed(o, repo, taskRefName(repo), chainOK, detail);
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

export function fetchTaskRef(signal: AbortSignal | null, o: Opts, dir: string, name: string): Promise<string> {
  return fetchCarrierRef(signal, o, dir, taskRefName(name));
}

export async function fetchCarrierRef(signal: AbortSignal | null, o: Opts, dir: string, ref: string): Promise<string> {
  if (o.remoteURL === '') return '';
  const release = await lock(o.workItemID);
  try {
    const cred = await credentialEnv(o);
    try {
      const env = await hubEnv(o, false, cred.additions);
      // --exit-code answers 2 when no ref matches, whatever git's language.
      const ls = await seams.gitTimedCtx(signal, seams.chainRemoteTimeoutMs, env, dir, 'ls-remote', '--exit-code', o.remoteURL, ref);
      if (ls.err) {
        if (exitCode(ls.err) === 2) return '';
        throw ls.err;
      }
      const f = await seams.gitTimedCtx(signal, seams.chainRemoteTimeoutMs, env, dir, 'fetch', '--quiet', '--no-tags', '--update-shallow', o.remoteURL, ref);
      if (f.err) throw f.err;
      const r = await seams.git(env, dir, 'rev-parse', 'FETCH_HEAD');
      if (r.err) throw r.err;
      return r.out.trim();
    } finally {
      await cred.cleanup();
    }
  } finally {
    release();
  }
}

export async function clone(signal: AbortSignal | null, o: Opts): Promise<void> {
  const release = await lock(o.workItemID);
  try {
    let exists = false;
    try {
      await fsp.lstat(o.gitDir);
      exists = true;
    } catch (err) {
      if (!missing(err)) throw err;
    }
    if (exists) {
      throw new Error(`gitops: refusing to clone ${o.capsuleDir}: git-dir target ${o.gitDir} already exists (stale git-dir from a previous session; quarantine it first)`);
    }
    await fsp.mkdir(path.dirname(o.gitDir), { recursive: true, mode: 0o755 });
    const cred = await credentialEnv(o);
    try {
      const env = await hubEnv(o, false, cred.additions);
      const r = await runGitCtx(signal, seams.chainRemoteTimeoutMs, env, '', 'clone', '--separate-git-dir=' + o.gitDir, o.remoteURL, o.capsuleDir);
      if (r.err) throw r.err;
      const s = await seams.git(optsEnv(o), o.capsuleDir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
      if (s.err) throw new Error(`git symbolic-ref: ${s.err.message}`, { cause: s.err });
    } finally {
      await cred.cleanup();
    }
  } finally {
    release();
  }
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

async function excludeTempFiles(o: Opts): Promise<void> {
  await appendInfoExclude(o, [tempFilePattern]);
}

async function appendInfoExclude(o: Opts, lines: readonly string[]): Promise<void> {
  const p = infoExcludePath(o);
  try {
    const st = await fsp.stat(path.dirname(path.dirname(p)));
    if (!st.isDirectory()) return;
  } catch {
    return;
  }
  let raw = Buffer.alloc(0);
  try {
    raw = await fsp.readFile(p);
  } catch (err) {
    if (!missing(err)) throw err;
  }
  const have = new Set(raw.toString('utf8').split('\n').map((l) => l.trim()));
  const add = lines.filter((l) => !have.has(l.trim()));
  if (add.length === 0) return;
  const parts = [raw];
  if (raw.length > 0 && raw[raw.length - 1] !== 0x0a) parts.push(Buffer.from('\n'));
  parts.push(Buffer.from(add.join('\n') + '\n'));
  await fsp.mkdir(path.dirname(p), { recursive: true, mode: 0o755 });
  await writeAsync(p, Buffer.concat(parts), 0o644);
}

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

function firstDiverged(a: CarrierAlerts | null | undefined, ref: string): boolean {
  return a ? a.firstDiverged(ref) : true;
}

export function isNonFastForward(err: unknown, out: string): boolean {
  let msg = out;
  if (err !== null && err !== undefined) msg += ' ' + errorText(err);
  return msg.includes('non-fast-forward') || msg.includes('(fetch first)');
}
