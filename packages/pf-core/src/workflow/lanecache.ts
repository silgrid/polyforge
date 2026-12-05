// lanecache.ts — the host's cache of public workflow versions (polyforge#286 dev.31 REG-HOST; design
// inv/dev31/workflow-design.md §5.3 rule 3; docs/reference/workflow-contract.md, "Pinned lanes"). A claim of a work
// item pinned to a public workflow version takes that version's lane from here, fetched by its content hash from
// the AIHub registry when absent:
//
//   <data-dir>/lanes/<hex>/<name>/      one version: the lane directory, named after the lane (the loader holds a
//                                       lane's `name:` to its directory name), files read-only (0444)
//   <data-dir>/lanes/.tmp-<hex>-*/      a download under way: the archive's files, re-hashed, then renamed into place
//
// An entry exists only once complete: the download lands in a temporary directory, is checked (the archive hashes
// to the content hash it was asked for, its files fit the authoring layout and limits, the written lane directory
// hashes to it again) and renamed into place in one step. A kill -9 mid-download leaves only the temporary
// directory, which sweepTemps removes; the next claim downloads again. The cache is bounded (LaneCacheMaxBytes, a
// named constant, no conf key): after a download the least recently used entries are removed until the total fits,
// never an entry an unfinished capsule of the host pins (the caller's keep set, read only when an eviction runs). A
// use touches the entry's directory time.
//
// The station fills and bounds the cache; pf fills an entry it needs to read (ensure with bound false: it never
// sweeps or evicts, so a station download in flight is never touched by it). dev.30 never reads <data-dir>/lanes.

import * as fsp from 'node:fs/promises';
import { at as crashAt } from '../crashpoint/index.ts';
import { join } from '../gostd/filepath.ts';
import {
  checkWorkflowFiles, decodeWorkflowArchive, workflowArchiveHash, WORKFLOW_NAME_RE,
} from '../aihub/workflowarchive.ts';
import { contentHash } from './snapshot.ts';

/** LaneCacheDirName: the cache root under the Host data dir. */
export const LaneCacheDirName = 'lanes';

/** LaneCacheMaxBytes: the cache's size bound (file bytes summed); over it the least recently used entries go. */
export const LaneCacheMaxBytes = 256 << 20;

/** The crash point between a download's checked files and their rename into place (kill -9 test). */
export const CrashLaneCacheStaged = 'lanes.cache.staged';

const tmpPrefix = '.tmp-';
const hashRe = /^sha256:([0-9a-f]{64})$/;

/** laneCacheRoot: the cache root of the Host data dir. */
export function laneCacheRoot(dataDir: string): string {
  return join(dataDir, LaneCacheDirName);
}

/** hexOf: the 64-hex digest of a content hash ("sha256:<hex>"); throws on any other shape. */
export function hexOf(hash: string): string {
  const m = hashRe.exec(hash);
  if (m === null) throw new Error(`${JSON.stringify(hash)} is not a content hash (sha256:<64 lowercase hex>)`);
  return m[1]!;
}

/** laneCacheDir: the lane directory of one cached version (it may not exist yet). */
export function laneCacheDir(root: string, hash: string, name: string): string {
  return join(root, hexOf(hash), name);
}

/** LaneHashMismatch: what AIHub answered (or the files written) does not hash to the content hash asked for. */
export class LaneHashMismatch extends Error {
  constructor(want: string, got: string, what: string) {
    super(`${what} hashes to ${got}, not the pinned ${want}: refused (nothing is cached)`);
    this.name = 'LaneHashMismatch';
  }
}

/** The hashes an eviction spares: a set, or a function read only when an eviction runs. */
export type KeepSet = Iterable<string> | (() => Iterable<string> | Promise<Iterable<string>>);

/** A fetch of one archive by content hash (AihubClient.workflowArchive). */
export type ArchiveFetch = (hash: string) => Promise<Uint8Array>;

/** One cache entry as the eviction weighs it. */
interface Entry {
  hex: string;
  bytes: number;
  usedMs: number;
}

async function exists(p: string): Promise<boolean> {
  try {
    await fsp.stat(p);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/** treeBytes: the bytes of every regular file under dir. */
async function treeBytes(dir: string): Promise<number> {
  let n = 0;
  for (const e of await fsp.readdir(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) n += (await fsp.stat(join(e.parentPath, e.name))).size;
  }
  return n;
}

/** removeTree: rm -rf of a tree whose files and directories may be read-only. */
export async function removeTree(dir: string): Promise<void> {
  await fsp.rm(dir, { recursive: true, force: true });
}

/** The station's cache of public workflow versions under root (one per Host data dir). */
export class LaneCache {
  readonly root: string;
  readonly maxBytes: number;
  /** downloads under way in this process: their temporary directories (sweepTemps keeps them) */
  readonly #tmps = new Set<string>();
  /** one download per hash at a time */
  readonly #inflight = new Map<string, Promise<string>>();

  constructor(root: string, maxBytes: number = LaneCacheMaxBytes) {
    this.root = root;
    this.maxBytes = maxBytes;
  }

  /** dir: the lane directory of one version (may not exist). */
  dir(hash: string, name: string): string {
    return laneCacheDir(this.root, hash, name);
  }

  /** has: the version is cached (its lane directory exists: entries appear complete or not at all). */
  async has(hash: string, name: string): Promise<boolean> {
    return exists(join(this.dir(hash, name), 'workflow.yaml'));
  }

  /**
   * ensure: the lane directory of the version hash of lane name — cached already (its use recorded), else fetched,
   * checked and renamed into place, then the cache bounded (keep: the hashes never evicted). A fetch failure, a hash
   * mismatch or an archive outside the layout throws and caches nothing.
   */
  async ensure(hash: string, name: string, fetch: ArchiveFetch, keep: KeepSet = [], opts: { bound?: boolean } = {}): Promise<string> {
    if (!WORKFLOW_NAME_RE.test(name)) throw new Error(`${JSON.stringify(name)} is not a lane name`);
    const hex = hexOf(hash);
    const dir = this.dir(hash, name);
    if (await this.has(hash, name)) {
      await this.touch(hash);
      return dir;
    }
    const key = hex + '/' + name;
    let p = this.#inflight.get(key);
    if (p === undefined) {
      p = this.#download(hash, hex, name, fetch).finally(() => this.#inflight.delete(key));
      this.#inflight.set(key, p);
    }
    const out = await p;
    // a reader outside the station (pf) fills an entry and leaves the bound — and the station's downloads — alone
    if (opts.bound === false) return out;
    // the keep set is read only now, when a download may push the cache past its bound
    try {
      const kept = typeof keep === 'function' ? await keep() : keep;
      await this.evict(new Set([...kept, hash]));
    } catch {
      // a failed bound leaves the cache larger, never a pinned entry gone
    }
    return out;
  }

  async #download(hash: string, hex: string, name: string, fetch: ArchiveFetch): Promise<string> {
    await fsp.mkdir(this.root, { recursive: true, mode: 0o755 });
    const tmp = await fsp.mkdtemp(join(this.root, tmpPrefix + hex.slice(0, 16) + '-'));
    this.#tmps.add(tmp);
    try {
      const archive = await fetch(hash);
      const got = workflowArchiveHash(archive);
      if (got !== hash) throw new LaneHashMismatch(hash, got, `the archive AIHub answered for ${name}`);
      const files = decodeWorkflowArchive(archive);
      const why = checkWorkflowFiles(files);
      if (why !== null) throw new Error(`the archive of ${name} (${hash}) is not one lane version: ${why}`);
      const laneDir = join(tmp, name);
      for (const f of files) {
        const p = join(laneDir, f.path);
        await fsp.mkdir(join(p, '..'), { recursive: true, mode: 0o755 });
        await fsp.writeFile(p, f.bytes, { mode: 0o444 });
      }
      const written = contentHash(laneDir, files.map((f) => f.path));
      if (written !== hash) throw new LaneHashMismatch(hash, written, `the lane directory written for ${name}`);
      crashAt(CrashLaneCacheStaged);
      const final = join(this.root, hex);
      try {
        await fsp.rename(tmp, final);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        // another writer landed the same content first: its entry stands
        if ((code !== 'ENOTEMPTY' && code !== 'EEXIST') || !(await this.has(hash, name))) throw err;
        await removeTree(tmp);
      }
      return join(final, name);
    } catch (err) {
      await removeTree(tmp).catch(() => {});
      throw err;
    } finally {
      this.#tmps.delete(tmp);
    }
  }

  /** touch: record a use of the version (its entry's directory time: the eviction's recency). */
  async touch(hash: string): Promise<void> {
    const now = new Date();
    await fsp.utimes(join(this.root, hexOf(hash)), now, now).catch(() => {});
  }

  /** sweepTemps: remove the temporary directories no download of this process holds (a killed download's). */
  async sweepTemps(): Promise<string[]> {
    let names: string[];
    try {
      names = await fsp.readdir(this.root);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const gone: string[] = [];
    for (const n of names) {
      const p = join(this.root, n);
      if (!n.startsWith(tmpPrefix) || this.#tmps.has(p)) continue;
      await removeTree(p);
      gone.push(n);
    }
    return gone;
  }

  /** evict: remove the least recently used entries until the cache fits maxBytes, never one keep holds; answers the removed hashes. */
  async evict(keep: ReadonlySet<string>): Promise<string[]> {
    await this.sweepTemps();
    let names: string[];
    try {
      names = await fsp.readdir(this.root);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const kept = new Set<string>();
    for (const h of keep) {
      const m = hashRe.exec(h);
      if (m !== null) kept.add(m[1]!);
    }
    const entries: Entry[] = [];
    for (const n of names) {
      if (!/^[0-9a-f]{64}$/.test(n)) continue;
      const p = join(this.root, n);
      try {
        entries.push({ hex: n, bytes: await treeBytes(p), usedMs: (await fsp.stat(p)).mtimeMs });
      } catch {
        // removed under us: nothing to weigh
      }
    }
    let total = entries.reduce((s, e) => s + e.bytes, 0);
    entries.sort((a, b) => a.usedMs - b.usedMs || (a.hex < b.hex ? -1 : 1));
    const gone: string[] = [];
    for (const e of entries) {
      if (total <= this.maxBytes) break;
      if (kept.has(e.hex)) continue;
      await removeTree(join(this.root, e.hex));
      total -= e.bytes;
      gone.push('sha256:' + e.hex);
    }
    return gone;
  }
}
