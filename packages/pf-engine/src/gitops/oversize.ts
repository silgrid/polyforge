// Go: internal/polyforge/gitops/oversize.go (polyforge#286 dev.29 D3b).
//
// The capsule chain's blob-size guard. The hub's pre-receive hook refuses
// every chain push that carries a blob over capsule.MaxBlobBytes, so one such
// file committed into the chain blocks every later push of the work item.
//
//   - Before every chain commit (commitPush) a file over the limit is left
//     out: an untracked one through a daemon-owned block of the capsule
//     git-dir's info/exclude (never the tracked .gitignore), a tracked one by
//     dropping it from the index. Each is listed with path, size and sha256
//     in the tracked manifest capsule.OversizeManifest and announced once in
//     an EventChainOversizeLeftOut event. The working-tree pass runs before
//     `git add -A` (a multi-GB file is never hashed); the staged tree is
//     checked again after it, and a commit whose tree would still hold a blob
//     over the limit is refused. Tracked files under capsule.DirDownloads
//     leave the index the same way.
//   - A push the hook still refuses for size answers an OversizeRefusal
//     naming each refused blob's path, the commit that records it and the
//     unpushed range.

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { go, decode, marshalIndent, type GoType } from '@polyforge/pf-core/contract';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { DirDownloads, MaxBlobBytes, OversizeManifest } from '@polyforge/pf-core/capsule';
import { formatRFC3339NanoUTC } from '@polyforge/pf-core/gostd';
import { byteCompare } from '../taskrepo/taskrepo.ts';
import { errText } from './exec.ts';
import { seams } from './seams.ts';
import { fields, optsEnv, pushedRef, type Opts } from './gitops.ts';

/** The event raised when a chain commit leaves files out for their size (body: files, limit, manifest). */
export const EventChainOversizeLeftOut = 'chain_oversize_left_out';

/** One file left out of the capsule chain for its size (JSON field names, Go order). */
export interface OversizeFile {
  path: string;
  size: number;
  /** "" / absent when the file could not be read */
  sha256?: string;
  /** mtime, RFC 3339 nanoseconds, UTC */
  modified: string;
}
export const OversizeFile: GoType<OversizeFile> = go.struct('gitops.OversizeFile', () => [
  go.field('path', go.string),
  go.field('size', go.int),
  go.field('sha256', go.string, 'omitempty'),
  go.field('modified', go.string),
]);

/** oversizeManifest is capsule.OversizeManifest: the files the chain currently leaves out for their size. */
interface OversizeManifestDoc {
  limit: number;
  files: OversizeFile[] | null;
}
const OversizeManifestDoc: GoType<OversizeManifestDoc> = go.struct('gitops.oversizeManifest', () => [
  go.field('limit', go.int),
  go.field('files', go.slice(OversizeFile)),
]);

/** One blob a chain push was refused for, resolved against the unpushed range. */
export interface RefusedBlob {
  /** "" when no commit of the range names it */
  path: string;
  blob: string;
  size: number;
  /** the oldest commit of the range that records the blob at path */
  commit?: string;
}
export const RefusedBlob: GoType<RefusedBlob> = go.struct('gitops.RefusedBlob', () => [
  go.field('path', go.string),
  go.field('blob', go.string),
  go.field('size', go.int),
  go.field('commit', go.string, 'omitempty'),
]);

/** oversizeFile builds an OversizeFile in Go's field order, sha256 present only when non-empty (omitempty). */
function oversizeFile(p: string, size: number, sha256: string, modified: string): OversizeFile {
  return sha256 !== '' ? { path: p, size, sha256, modified } : { path: p, size, modified };
}

/** The daemon-owned block of info/exclude: one anchored literal pattern per left-out path between the two marker lines. */
export const oversizeBlockBegin = '# pf-oversize:begin (daemon-owned: files over the capsule chain\'s blob limit, rebuilt before every commit)';
export const oversizeBlockEnd = '# pf-oversize:end';

/** infoExcludePath answers the capsule git-dir's info/exclude. */
export function infoExcludePath(o: Opts): string {
  const gitDir = o.gitDir !== '' ? o.gitDir : path.join(o.capsuleDir, '.git');
  return path.join(gitDir, 'info', 'exclude');
}

function isNotExist(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
}

/** readOversizeBlock answers info/exclude's lines outside the oversize block and the paths the block holds. */
export async function readOversizeBlock(p: string): Promise<{ outside: string[]; held: string[] }> {
  let raw = '';
  try {
    raw = await fsp.readFile(p, 'utf8');
  } catch (err) {
    if (!isNotExist(err)) throw err;
  }
  const outside: string[] = [];
  const held: string[] = [];
  let inBlock = false;
  for (const line of (raw.endsWith('\n') ? raw.slice(0, -1) : raw).split('\n')) {
    if (line.startsWith('# pf-oversize:begin')) {
      inBlock = true;
    } else if (line === oversizeBlockEnd) {
      inBlock = false;
    } else if (inBlock) {
      const q = unescapeIgnore(line.startsWith('/') ? line.slice(1) : line);
      if (q !== '') held.push(q);
    } else if (line !== '' || outside.length > 0) {
      outside.push(line);
    }
  }
  return { outside, held };
}

/** escapeIgnore escapes a literal path for a gitignore pattern. */
export function escapeIgnore(p: string): string {
  let b = '';
  for (const r of p) {
    if ('\\*?[ !#'.includes(r)) b += '\\';
    b += r;
  }
  return b;
}

/** unescapeIgnore inverts escapeIgnore. */
export function unescapeIgnore(p: string): string {
  let b = '';
  let esc = false;
  for (const r of p) {
    if (r === '\\' && !esc) {
      esc = true;
      continue;
    }
    esc = false;
    b += r;
  }
  return b;
}

/**
 * writeOversizeBlock rewrites info/exclude with the block holding paths (no
 * block when there are none); nothing is written when it already reads so.
 * A path holding a line break cannot be written as a pattern: it stays out
 * of the block, and the staged-tree check keeps it out of the commit.
 */
export async function writeOversizeBlock(p: string, outside: readonly string[], paths: readonly string[]): Promise<void> {
  const lines = [...outside];
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const block: string[] = [];
  for (const q of paths) {
    if (!/[\n\r]/.test(q)) block.push('/' + escapeIgnore(q));
  }
  if (block.length > 0) lines.push(oversizeBlockBegin, ...block, oversizeBlockEnd);
  const want = lines.length > 0 ? lines.join('\n') + '\n' : '';
  let raw: string | null = null;
  try {
    raw = await fsp.readFile(p, 'utf8');
  } catch (err) {
    if (!isNotExist(err)) throw err;
    raw = '';
  }
  if (raw === want) return;
  await fsp.mkdir(path.dirname(p), { recursive: true, mode: 0o755 });
  await writeAsync(p, Buffer.from(want, 'utf8'), 0o644);
}

/** readOversizeManifest answers the manifest's entries by path (none when absent or unreadable) and whether the file exists. */
async function readOversizeManifest(capsuleDir: string): Promise<{ prior: Map<string, OversizeFile>; exists: boolean }> {
  let raw: string;
  try {
    raw = await fsp.readFile(path.join(capsuleDir, OversizeManifest), 'utf8');
  } catch (err) {
    return { prior: new Map(), exists: !isNotExist(err) };
  }
  let m: OversizeManifestDoc;
  try {
    m = decode(OversizeManifestDoc, raw);
  } catch {
    return { prior: new Map(), exists: true };
  }
  const out = new Map<string, OversizeFile>();
  for (const f of m.files ?? []) {
    out.set(f.path ?? '', {
      path: f.path ?? '',
      size: Number(f.size ?? 0),
      sha256: f.sha256 ?? '',
      modified: f.modified ?? '',
    });
  }
  return { prior: out, exists: true };
}

/** fileSHA256 answers the hex sha256 of a regular file ("" when it cannot be read). */
async function fileSHA256(p: string): Promise<string> {
  const h = createHash('sha256');
  try {
    await pipeline(fs.createReadStream(p), h);
  } catch {
    return '';
  }
  return h.digest('hex');
}

/** underDownloads reports whether a capsule-relative path lies in the raw downloads directory. */
function underDownloads(p: string): boolean {
  return p.startsWith(DirDownloads + '/');
}

/**
 * leaveOutOversize is the guard's pass over the capsule, run under the
 * per-WI lock before a commit: the index's paths, the untracked not-ignored
 * ones and those the oversize block holds are measured (lstat; only regular
 * files count), and every one over capsule.MaxBlobBytes — plus each of
 * forced, whatever its size reads now — is left out: the block is rewritten
 * to exactly that set, the ones in the index leave it with every tracked
 * path under capsule.DirDownloads, and the manifest is rewritten when it
 * changed. Answers the entries the previous manifest did not list with the
 * same size and sha256. Every path goes to git as a literal path
 * (--literal-pathspecs).
 */
export async function leaveOutOversize(o: Opts, env: readonly string[] | null, forced: readonly string[]): Promise<OversizeFile[]> {
  const dir = o.capsuleDir;
  const exclude = infoExcludePath(o);
  const { outside, held } = await readOversizeBlock(exclude);
  const tracked = await seams.git(env, dir, 'ls-files', '-z', '--cached');
  if (tracked.err) throw tracked.err;
  const others = await seams.git(env, dir, 'ls-files', '-z', '--others', '--exclude-standard');
  if (others.err) throw others.err;
  const inIndex = new Set<string>();
  const candidates = new Set<string>();
  const untrack: string[] = [];
  for (const p of tracked.out.split('\x00')) {
    if (p === '' || inIndex.has(p)) continue;
    inIndex.add(p);
    if (underDownloads(p)) untrack.push(p);
    else candidates.add(p);
  }
  for (const p of others.out.split('\x00')) candidates.add(p);
  for (const p of held) candidates.add(p);
  const force = new Set<string>();
  for (const p of forced) {
    candidates.add(p);
    force.add(p);
  }
  candidates.delete('');
  const paths = [...candidates].sort(byteCompare);

  const { prior, exists: manifestExists } = await readOversizeManifest(dir);
  const files: OversizeFile[] = [];
  const leftPaths: string[] = [];
  for (const p of paths) {
    const abs = path.join(dir, p);
    let st: fs.BigIntStats;
    try {
      st = await fsp.lstat(abs, { bigint: true });
    } catch {
      continue;
    }
    const size = Number(st.size);
    if (!st.isFile() || (size <= MaxBlobBytes && !force.has(p))) continue;
    const modified = formatRFC3339NanoUTC(st.mtimeNs);
    const was = prior.get(p);
    const sha =
      was && was.size === size && was.modified === modified && (was.sha256 ?? '') !== '' ? was.sha256! : await fileSHA256(abs);
    files.push(oversizeFile(p, size, sha, modified));
    leftPaths.push(p);
    if (inIndex.has(p)) untrack.push(p);
  }
  // the block before the index: a path that leaves the index is already
  // excluded when `add -A` runs
  await writeOversizeBlock(exclude, outside, leftPaths);
  for (let i = 0; i < untrack.length; i += 200) {
    const r = await seams.git(env, dir, '--literal-pathspecs', 'rm', '--cached', '-q', '--ignore-unmatch', '--', ...untrack.slice(i, i + 200));
    if (r.err) throw r.err;
  }
  if (files.length > 0 || manifestExists) {
    const blob = Buffer.from(marshalIndent(OversizeManifestDoc, { limit: MaxBlobBytes, files }, '', '  ') + '\n', 'utf8');
    const mpath = path.join(dir, OversizeManifest);
    let same = false;
    try {
      same = (await fsp.readFile(mpath)).equals(blob);
    } catch {
      // rewritten below
    }
    if (!same) {
      await fsp.mkdir(path.dirname(mpath), { recursive: true, mode: 0o755 });
      await writeAsync(mpath, blob, 0o644);
    }
  }
  const fresh: OversizeFile[] = [];
  for (const f of files) {
    const was = prior.get(f.path);
    if (!was || was.size !== f.size || (was.sha256 ?? '') !== (f.sha256 ?? '')) fresh.push(f);
  }
  return fresh;
}

/** stagedOversize answers the paths whose blob in the staged tree is over capsule.MaxBlobBytes. */
async function stagedOversize(env: readonly string[] | null, dir: string): Promise<string[]> {
  const tree = await seams.git(env, dir, 'write-tree');
  if (tree.err) throw tree.err;
  const r = await seams.git(env, dir, 'ls-tree', '-r', '-l', '-z', tree.out.trim());
  if (r.err) throw r.err;
  const over: string[] = [];
  for (const rec of r.out.split('\x00')) {
    const i = rec.indexOf('\t');
    if (i < 0) continue;
    const f = fields(rec.slice(0, i)); // mode type sha size
    if (f.length !== 4 || f[1] !== 'blob') continue;
    if (/^[0-9]+$/.test(f[3]!) && Number(f[3]) > MaxBlobBytes) over.push(rec.slice(i + 1));
  }
  return over;
}

/**
 * guardStagedTree is the guard's check of the staged tree, after `git add
 * -A`: every path whose staged blob is over the limit is left out
 * (leaveOutOversize, forced) and the rewritten manifest is staged; a tree
 * that still holds such a blob unstages everything and refuses the commit.
 */
export async function guardStagedTree(o: Opts, env: readonly string[] | null): Promise<void> {
  const late = await stagedOversize(env, o.capsuleDir);
  if (late.length === 0) return;
  const fresh = await leaveOutOversize(o, env, late);
  announceOversize(o, fresh);
  const a = await seams.git(env, o.capsuleDir, '--literal-pathspecs', 'add', '--', OversizeManifest);
  if (a.err) throw a.err;
  let still: string[];
  try {
    still = await stagedOversize(env, o.capsuleDir);
  } catch (err) {
    await seams.git(env, o.capsuleDir, 'reset', '-q');
    throw err;
  }
  if (still.length > 0) {
    await seams.git(env, o.capsuleDir, 'reset', '-q');
    throw new Error(`gitops: no commit was created: the staged tree still holds a blob over the ${MaxBlobBytes}-byte chain limit at ${still.join(', ')}`);
  }
}

/** announceOversize raises one EventChainOversizeLeftOut for files (none when files is empty or no sink is bound). */
export function announceOversize(o: Opts, files: readonly OversizeFile[]): void {
  if (files.length === 0 || !o.eventSink) return;
  o.eventSink(EventChainOversizeLeftOut, { files: [...files], limit: MaxBlobBytes, manifest: OversizeManifest });
}

/**
 * A chain push the hub refused for its blob size limit, resolved to the
 * refused blobs' paths and commits and the unpushed range. Its cause is the
 * push's own error, so every classifier of push errors reads it unchanged.
 */
export class OversizeRefusal extends Error {
  readonly limit: number;
  /** `<pushed>..<head>`, or `<head>` when nothing of the chain was pushed yet */
  readonly range: string;
  readonly blobs: RefusedBlob[];
  /** the push's own error (git's output included) */
  readonly push: Error | null;
  constructor(limit: number, range: string, blobs: RefusedBlob[], push: Error | null) {
    super(refusalText(limit, range, blobs, push), push ? { cause: push } : undefined);
    this.name = 'OversizeRefusal';
    this.limit = limit;
    this.range = range;
    this.blobs = blobs;
    this.push = push;
  }

  /** The refusal in one sentence, naming every path and the range. */
  summary(): string {
    return refusalSummary(this.limit, this.range, this.blobs);
  }
}

function refusalSummary(limit: number, range: string, blobs: readonly RefusedBlob[]): string {
  const parts = blobs.map((b) =>
    b.path === ''
      ? `blob ${b.blob} (${b.size} bytes; no commit of the range records it)`
      : `${b.path} (${b.size} bytes, blob ${b.blob}, committed in ${b.commit ?? ''})`,
  );
  return (
    `the hub refused the chain push: ${blobs.length} file(s) over its ${limit}-byte blob limit in the unpushed commits ${range}: ${parts.join('; ')}. ` +
    `Drop them from those commits (pause the work item and keep a copy of the chain first); new commits leave such files out on their own (${OversizeManifest})`
  );
}

function refusalText(limit: number, range: string, blobs: readonly RefusedBlob[], push: Error | null): string {
  const s = refusalSummary(limit, range, blobs);
  return push ? s + ' — ' + push.message : s;
}

/** asOversizeRefusal is errors.As(err, &*OversizeRefusal) along the cause chain. */
function asOversizeRefusal(err: unknown): OversizeRefusal | null {
  for (let e: unknown = err; e instanceof Error; e = e.cause) {
    if (e instanceof OversizeRefusal) return e;
  }
  return null;
}

/** Answers the structured facts a push_failed event carries beside its error: { range, oversize } for a size refusal; null otherwise. */
export function pushFailureFacts(err: unknown): Record<string, unknown> | null {
  const r = asOversizeRefusal(err);
  if (!r) return null;
  return { range: r.range, oversize: r.blobs };
}

/** The hook's size refusal: "blob exceeds the <limit>-byte limit: " then one "<sha> (<size> bytes)" per refused blob. */
const blobLimitRe = /blob exceeds the ([0-9]+)-byte limit: /;
const refusedBlobRe = /\b([0-9a-f]{40}(?:[0-9a-f]{24})?) \(([0-9]+) bytes\)/g;

/**
 * diagnoseOversize answers perr resolved into an OversizeRefusal when the
 * hub refused the chain push for its blob limit (perr unchanged otherwise):
 * each refused blob is looked up in the unpushed range.
 */
export async function diagnoseOversize(o: Opts, perr: Error): Promise<Error> {
  const msg = errText(perr);
  const loc = blobLimitRe.exec(msg);
  if (!loc) return perr;
  const limit = Number(loc[1]);
  const sizes = new Map<string, number>();
  const order: string[] = [];
  for (const m of msg.slice(loc.index + loc[0].length).matchAll(refusedBlobRe)) {
    if (!sizes.has(m[1]!)) order.push(m[1]!);
    sizes.set(m[1]!, Number(m[2]));
  }
  if (order.length === 0) return perr;
  const env = optsEnv(o);
  const h = await seams.git(env, o.capsuleDir, 'rev-parse', 'HEAD');
  if (h.err) return perr;
  let rng = h.out.trim();
  const pushed = await seams.git(env, o.capsuleDir, 'rev-parse', '--verify', '-q', pushedRef);
  if (!pushed.err) rng = pushed.out.trim() + '..' + rng;
  // (blob, path) -> the oldest commit of the range recording it
  const commits = new Map<string, { blob: string; path: string; commit: string }>();
  const log = await seams.git(env, o.capsuleDir, 'log', '-m', '--root', '--no-renames', '--raw', '--no-abbrev', '--format=commit %H', rng);
  if (!log.err) {
    let commit = '';
    for (const line of log.out.split('\n')) {
      if (line.startsWith('commit ')) {
        commit = line.slice('commit '.length);
        continue;
      }
      const i = line.indexOf('\t');
      if (i < 0) continue;
      const f = fields(line.slice(0, i)); // :oldmode newmode oldsha newsha status
      if (f.length !== 5) continue;
      if (sizes.has(f[3]!)) {
        const p = line.slice(i + 1);
        commits.set(f[3]! + '\x00' + p, { blob: f[3]!, path: p, commit }); // newest first: the last one seen is the oldest
      }
    }
  }
  const blobs: RefusedBlob[] = [];
  for (const blob of order) {
    let found: RefusedBlob[] = [];
    for (const c of commits.values()) {
      if (c.blob === blob) found.push({ path: c.path, blob, size: sizes.get(blob)!, commit: c.commit });
    }
    if (found.length === 0) found = [{ path: '', blob, size: sizes.get(blob)! }];
    found.sort((a, b) => byteCompare(a.path, b.path));
    blobs.push(...found);
  }
  return new OversizeRefusal(limit, rng, blobs, perr);
}
