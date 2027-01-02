import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { PfError, errorText } from '@polyforge/kernel';
import { ERROR_CODES } from '@polyforge/contract/host';
import { ctxError, runGitCtx } from './exec.ts';
import { seams } from './seams.ts';
import { diagnoseOversize, leaveOutOversize, announceOversize, escapeIgnore } from './oversize.ts';
import {
  asError,
  cleanStaleLocks,
  credentialEnv,
  hubEnv,
  lock,
  optsEnv,
  pushedRef,
  type Credential,
  type Opts,
  type CommitPushResult,
  type PushTimings,
} from './env.ts';
import {
  appendInfoExclude,
  checkUnpushedGitlinks,
  excludeTempFiles,
  inScratch,
  refuseGitlink,
  stagedGitlinks,
  uncheckedOutPath,
} from './gitlink.ts';
import { pushTaskRefsLocked } from './carrier.ts';
import { missing } from '../repo-files.ts';

export { CarrierAlerts, clearIndexLocks, type EventSink, type Opts } from './env.ts';
export { isLocalGitlink } from './gitlink.ts';
export { fetchTaskRef } from './carrier.ts';

export const ErrEmptyHistory: Error = new Error('gitops: empty capsule history (clean tree with no standing HEAD)');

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
