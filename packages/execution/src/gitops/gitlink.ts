import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { PfError, writeAsync } from '@polyforge/kernel';
import { ERROR_CODES } from '@polyforge/contract/host';
import { GitignoreContent } from './layout.ts';
import { seams } from './seams.ts';
import { infoExcludePath, optsEnv, pushedRef, tempFilePattern, type Opts } from './env.ts';
import { missing } from '../repo-files.ts';

export const localGitlinkPrefix = 'LOCAL_GITLINK_DETECTED';

export function isLocalGitlink(err: unknown): boolean {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (e instanceof PfError) {
      return e.code === ERROR_CODES.ErrGitGitlink && e.detail.startsWith(localGitlinkPrefix);
    }
  }
  return false;
}

export async function stagedGitlinks(env: readonly string[] | null, dir: string): Promise<{ paths: string[]; err: Error | null }> {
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

export function inScratch(p: string): boolean {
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

export async function checkUnpushedGitlinks(o: Opts): Promise<Error | null> {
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

export async function excludeTempFiles(o: Opts): Promise<void> {
  await appendInfoExclude(o, [tempFilePattern]);
}

export async function appendInfoExclude(o: Opts, lines: readonly string[]): Promise<void> {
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
