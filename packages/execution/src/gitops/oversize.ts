// The hub's pre-receive hook refuses a blob over MaxBlobBytes, and one such file blocks every later push of the work item.
// Runs before `git add -A`, so a multi-GB file is never hashed.

import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { writeAsync, errorText } from '@polyforge/kernel';
import { DirDownloads, MaxBlobBytes, OversizeManifest } from './layout.ts';
import { compareNames, manifestTime, missing } from '../repo-files.ts';
import { seams } from './seams.ts';
import { optsEnv, pushedRef, type Opts } from './gitops.ts';

export const EventChainOversizeLeftOut = 'chain_oversize_left_out';

export interface OversizeFile {
  path: string;
  size: number;
  sha256?: string;
  modified: string;
}

interface OversizeManifestDoc {
  limit: number;
  files: OversizeFile[] | null;
}

export interface RefusedBlob {
  path: string;
  blob: string;
  size: number;
  commit?: string;
}

function oversizeFile(p: string, size: number, sha256: string, modified: string): OversizeFile {
  return sha256 !== '' ? { path: p, size, sha256, modified } : { path: p, size, modified };
}

export const oversizeBlockBegin = '# pf-oversize:begin (daemon-owned: files over the capsule chain\'s blob limit, rebuilt before every commit)';
export const oversizeBlockEnd = '# pf-oversize:end';

export function infoExcludePath(o: Opts): string {
  const gitDir = o.gitDir !== '' ? o.gitDir : path.join(o.capsuleDir, '.git');
  return path.join(gitDir, 'info', 'exclude');
}

export async function readOversizeBlock(p: string): Promise<{ outside: string[]; held: string[] }> {
  let raw = '';
  try {
    raw = await fsp.readFile(p, 'utf8');
  } catch (err) {
    if (!missing(err)) throw err;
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

export function escapeIgnore(p: string): string {
  let b = '';
  for (const r of p) {
    if ('\\*?[ !#'.includes(r)) b += '\\';
    b += r;
  }
  return b;
}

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

/** A path holding a line break cannot be written as a pattern; the staged-tree check keeps it out of the commit. */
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
    if (!missing(err)) throw err;
    raw = '';
  }
  if (raw === want) return;
  await fsp.mkdir(path.dirname(p), { recursive: true, mode: 0o755 });
  await writeAsync(p, Buffer.from(want, 'utf8'), 0o644);
}

async function readOversizeManifest(capsuleDir: string): Promise<{ prior: Map<string, OversizeFile>; exists: boolean }> {
  let raw: string;
  try {
    raw = await fsp.readFile(path.join(capsuleDir, OversizeManifest), 'utf8');
  } catch (err) {
    return { prior: new Map(), exists: !missing(err) };
  }
  let m: OversizeManifestDoc;
  try {
    m = JSON.parse(raw);
    if ((m.limit != null && !Number.isInteger(m.limit)) || (m.files != null && (!Array.isArray(m.files) || m.files.some(f =>
      !f || typeof f !== 'object' || Array.isArray(f) || (f.size != null && !Number.isInteger(f.size)) ||
      [f.path, f.sha256, f.modified].some(v => v != null && typeof v !== 'string'))))) {
      return { prior: new Map(), exists: true };
    }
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

async function fileSHA256(p: string): Promise<string> {
  const h = createHash('sha256');
  try {
    await pipeline(fs.createReadStream(p), h);
  } catch {
    return '';
  }
  return h.digest('hex');
}

function underDownloads(p: string): boolean {
  return p.startsWith(DirDownloads + '/');
}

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
  const paths = [...candidates].sort(compareNames);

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
    const modified = manifestTime(st.mtimeNs);
    const was = prior.get(p);
    const sha =
      was && was.size === size && was.modified === modified && (was.sha256 ?? '') !== '' ? was.sha256! : await fileSHA256(abs);
    files.push(oversizeFile(p, size, sha, modified));
    leftPaths.push(p);
    if (inIndex.has(p)) untrack.push(p);
  }
  await writeOversizeBlock(exclude, outside, leftPaths);
  for (let i = 0; i < untrack.length; i += 200) {
    const r = await seams.git(env, dir, '--literal-pathspecs', 'rm', '--cached', '-q', '--ignore-unmatch', '--', ...untrack.slice(i, i + 200));
    if (r.err) throw r.err;
  }
  if (files.length > 0 || manifestExists) {
    const blob = Buffer.from(JSON.stringify({ limit: MaxBlobBytes, files }, null, 2) + '\n', 'utf8');
    const mpath = path.join(dir, OversizeManifest);
    let same = false;
    try {
      same = (await fsp.readFile(mpath)).equals(blob);
    } catch {}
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

export function announceOversize(o: Opts, files: readonly OversizeFile[]): void {
  if (files.length === 0 || !o.eventSink) return;
  o.eventSink(EventChainOversizeLeftOut, { files: [...files], limit: MaxBlobBytes, manifest: OversizeManifest });
}

export class OversizeRefusal extends Error {
  readonly limit: number;
  readonly range: string;
  readonly blobs: RefusedBlob[];
  readonly push: Error | null;
  constructor(limit: number, range: string, blobs: RefusedBlob[], push: Error | null) {
    super(refusalText(limit, range, blobs, push), push ? { cause: push } : undefined);
    this.name = 'OversizeRefusal';
    this.limit = limit;
    this.range = range;
    this.blobs = blobs;
    this.push = push;
  }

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

const blobLimitRe = /blob exceeds the ([0-9]+)-byte limit: /;
const refusedBlobRe = /\b([0-9a-f]{40}(?:[0-9a-f]{24})?) \(([0-9]+) bytes\)/g;

export async function diagnoseOversize(o: Opts, perr: Error): Promise<Error> {
  const msg = errorText(perr);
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
      const f = line.slice(0, i).match(/\P{White_Space}+/gu) ?? [];
      if (f.length !== 5) continue;
      if (sizes.has(f[3]!)) {
        const p = line.slice(i + 1);
        commits.set(f[3]! + '\x00' + p, { blob: f[3]!, path: p, commit });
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
    found.sort((a, b) => compareNames(a.path, b.path));
    blobs.push(...found);
  }
  return new OversizeRefusal(limit, rng, blobs, perr);
}
