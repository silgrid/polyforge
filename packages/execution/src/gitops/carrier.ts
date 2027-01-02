import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { errorText } from '@polyforge/kernel';
import { decode } from '@polyforge/contract/host';
import { CapsuleJSON, DirRepos, Identity } from './layout.ts';
import { environ, exitCode, type GitResult } from './exec.ts';
import { seams } from './seams.ts';
import {
  asError,
  carrierRefFailed,
  credentialEnv,
  emptyGlobalConfig,
  eventDetail,
  EventTaskRefDiverged,
  firstDiverged,
  gitT,
  hubEnv,
  isNonFastForward,
  lock,
  lstatOrNull,
  type Credential,
  type Opts,
} from './env.ts';
import { compareNames, missing } from '../repo-files.ts';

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
