// laneset.ts — the lane set a work item's lane is resolved in (port of
// internal/common/workflow/laneset.go, polyforge#286 dev.29 B1;
// docs/reference/workflow-contract.md, "User lanes"): the built-in lanes a
// release ships (which also hold the shared tree every lane falls back on),
// the public workflow versions the project installed (dev.31 REG-HOST: each
// read from the host's lane cache, lanecache.ts) and one workspace's user
// lanes under <workspace>/.polyforge/workflows/. A name resolves built-in
// first, then installed, then user: a user lane never shadows a built-in one
// (WFC-122); an installed public workflow named like a built-in lane is not
// selectable on this host (shadowed); a user lane named like an installed one
// is shadowed by it (pf doctor warns).

import { CodeShadowsBuiltin, asLoadError, sortErrors, type ContractError, type LoadError } from './contract.ts';
import { base, join } from '../gostd/filepath.ts';
import { GoOSError } from '../gostd/oserr.ts';
import { readFile } from '../gostd/fs.ts';
import { load, loadUser, type Lane, type LoadResult } from './load.ts';
import { SourceInstalled } from './snapshot.ts';
import { laneDirs, lanePresent, SharedDir, WorkflowFile } from './workflow.ts';
import { laneCacheDir } from './lanecache.ts';

/** UserLanesDir: a workspace's user lane root, relative to the workspace root. */
export const UserLanesDir = '.polyforge/workflows';

/** SourceWorkspace: the snapshot source of a workspace's user lane. */
export const SourceWorkspace = 'workspace';

/** SourcePublic: the snapshot source of a public workflow version (the AIHub registry), read from the host's lane cache. */
export const SourcePublic = 'public';

/** InstalledLane: one public workflow version a project installed and the directory its lane is read from (it may not exist yet). */
export interface InstalledLane {
  name: string;
  version: number;
  hash: string;
  dir: string;
}

/** One project install as AIHub answers it (api.WorkflowInstall's fields read here). */
export interface InstallRow {
  name: string;
  version: number;
  content_hash: string;
  status: string;
}

/**
 * installedLanes: the selectable installs of rows over the lane cache at cacheRoot — a deleted workflow is not
 * (no new work item may pick it), nor a row whose name or hash is malformed.
 */
export function installedLanes(rows: readonly InstallRow[] | null, cacheRoot: string): InstalledLane[] {
  const out: InstalledLane[] = [];
  for (const r of rows ?? []) {
    if (r.status === 'deleted') continue;
    let dir: string;
    try {
      dir = laneCacheDir(cacheRoot, r.content_hash, r.name);
    } catch {
      continue;
    }
    out.push({ name: r.name, version: Number(r.version), hash: r.content_hash, dir });
  }
  return out;
}

/** UserLanesRoot: the user lane root of the workspace at ws ("" for no workspace). */
export function userLanesRoot(ws: string): string {
  return ws === '' ? '' : join(ws, UserLanesDir);
}

/** LoadLane: a lane of the given source through the one loader (a user or public lane over the built-in shared tree). */
export function loadLane(dir: string, source: string, shared: string): LoadResult {
  return source === SourceWorkspace || source === SourcePublic ? loadUser(dir, shared) : load(dir);
}

/** SetLane: one lane directory of a set and the loader's verdict on it. */
export interface SetLane {
  name: string;
  dir: string;
  source: string;
  /** the lane as far as the loader could read it (null when unreadable) */
  lane: Lane | null;
  errors: ContractError[];
  /** a user lane whose name a built-in or installed lane carries, or an installed one a built-in lane's name: it never runs */
  shadowed: boolean;
  /** what shadows it: 'builtin' or 'public' (absent when not shadowed) */
  shadowedBy?: string;
  /** a public lane's version and content hash */
  version?: number;
  hash?: string;
}

/** UserLanesError: a workspace's user lane root is unreadable (the built-in lanes still answer). */
export class UserLanesError extends Error {
  readonly root: string;
  readonly err: Error;
  constructor(root: string, err: Error) {
    super('the user lanes ' + root + ' are unreadable: ' + err.message);
    this.name = 'UserLanesError';
    this.root = root;
    this.err = err;
  }
}

/** A set of step ids and the set's error (Go's (map, error)). */
export interface IDsResult {
  ids: Set<string> | null;
  error: Error | null;
}

/** nameLine: the line of the `name:` key of the workflow.yaml at file (0 when none). */
function nameLine(file: string): number {
  let raw: Uint8Array;
  try {
    raw = readFile(file);
  } catch (e) {
    if (e instanceof GoOSError) return 0;
    throw e;
  }
  // bufio.Scanner: lines split at \n, a trailing \r dropped; a token over 64 KiB stops the scan
  const text = Buffer.from(raw).toString('latin1');
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  let n = 1;
  for (let line of lines) {
    if (line.length >= 65536) return 0;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line.startsWith('name:')) return n;
    n++;
  }
  return 0;
}

/** laneDirsIfAny: LaneDirs answering nothing for a missing (or unset) root. */
function laneDirsIfAny(root: string): string[] {
  if (root === '') return [];
  try {
    return laneDirs(root);
  } catch (e) {
    if (e instanceof GoOSError && e.code === 'ENOENT') return [];
    throw e;
  }
}

/**
 * LaneSet: the built-in lanes under builtin ("" = none), the project's installed public lanes (none by default) and
 * the user lanes under user ("" = none).
 */
export class LaneSet {
  readonly builtin: string;
  readonly user: string;
  readonly installed: readonly InstalledLane[];

  constructor(builtin: string, user: string, installed: readonly InstalledLane[] = []) {
    this.builtin = builtin;
    this.user = user;
    this.installed = installed;
  }

  /** ForWorkspace: the lane set of the workspace at ws over the built-in lanes under builtin and the project's installs. */
  static forWorkspace(builtin: string, ws: string, installed: readonly InstalledLane[] = []): LaneSet {
    return new LaneSet(builtin, userLanesRoot(ws), installed);
  }

  /** installedLane: the selectable install named name (none when a built-in lane carries the name). */
  installedLane(name: string): InstalledLane | null {
    if (this.builtin !== '' && lanePresent(this.builtin, name)) return null;
    return this.installed.find((l) => l.name === name) ?? null;
  }

  /** the built-in shared tree every lane of the set falls back on */
  shared(): string {
    return join(this.builtin, SharedDir);
  }

  /** Resolve: the directory and source of the lane name in the set (built-in first, then installed, then user). */
  resolve(name: string): { dir: string; source: string; ok: boolean } {
    if (this.builtin === '') return { dir: '', source: '', ok: false };
    if (lanePresent(this.builtin, name)) return { dir: join(this.builtin, name), source: SourceInstalled, ok: true };
    const inst = this.installedLane(name);
    if (inst !== null) return { dir: inst.dir, source: SourcePublic, ok: true };
    if (this.user !== '' && lanePresent(this.user, name)) return { dir: join(this.user, name), source: SourceWorkspace, ok: true };
    return { dir: '', source: '', ok: false };
  }

  /** Load: the lane name through the one loader (lane null and error null when the set lacks it). */
  load(name: string): { lane: Lane | null; source: string; error: LoadError | null } {
    const r = this.resolve(name);
    if (!r.ok) return { lane: null, source: '', error: null };
    const { lane, errors } = loadLane(r.dir, r.source, this.shared());
    const err = asLoadError(r.dir, errors);
    if (err !== null) return { lane: null, source: r.source, error: err };
    return { lane, source: r.source, error: null };
  }

  /** Lanes: every lane of the set, built-in, then installed, then user, each in name order (throws an unreadable root's error). */
  lanes(): SetLane[] {
    return [...this.builtinLanes(), ...this.publicLanes(), ...this.userLanes()];
  }

  builtinLanes(): SetLane[] {
    return laneDirsIfAny(this.builtin).map((d) => {
      const { lane, errors } = load(d);
      return { name: base(d), dir: d, source: SourceInstalled, lane, errors, shadowed: false };
    });
  }

  /**
   * PublicLanes: every installed public lane of the set in name order, each judged over the built-in shared tree; one a
   * built-in lane's name carries is shadowed (not selectable on this host: AIHub cannot know a later release's names).
   */
  publicLanes(): SetLane[] {
    if (this.builtin === '') return [];
    return [...this.installed].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((l) => {
      const { lane, errors } = loadUser(l.dir, this.shared());
      const sl: SetLane = { name: l.name, dir: l.dir, source: SourcePublic, lane, errors, shadowed: false, version: l.version, hash: l.hash };
      if (lanePresent(this.builtin, l.name)) {
        sl.shadowed = true;
        sl.shadowedBy = SourceInstalled;
      }
      return sl;
    });
  }

  /** UserLanes: every user lane of the set, each judged over the built-in shared tree (WFC-122 when a built-in lane shadows it). */
  userLanes(): SetLane[] {
    if (this.builtin === '') return [];
    return laneDirsIfAny(this.user).map((d) => {
      const name = base(d);
      const { lane, errors } = loadUser(d, this.shared());
      const sl: SetLane = { name, dir: d, source: SourceWorkspace, lane, errors, shadowed: false };
      if (!lanePresent(this.builtin, name) && this.installedLane(name) !== null) {
        // the install wins: the user lane is kept, never run (pf doctor warns)
        sl.shadowed = true;
        sl.shadowedBy = SourcePublic;
      }
      if (lanePresent(this.builtin, name)) {
        sl.shadowed = true;
        sl.shadowedBy = SourceInstalled;
        const file = join(d, WorkflowFile);
        sl.errors = [{ code: CodeShadowsBuiltin, file, line: nameLine(file), path: 'name',
          message: 'a built-in lane is named ' + name + ': a user lane never shadows it, so every work item bound to ' + name + ' runs the built-in lane and this one never runs — rename it (its directory and name)' }, ...sl.errors];
        sortErrors(sl.errors);
      }
      return sl;
    });
  }

  /** runnable: the lanes a work item can be bound to (and a UserLanesError for an unreadable user root). */
  runnable(): { lanes: Lane[]; error: Error | null } {
    const all = [...this.builtinLanes(), ...this.publicLanes()];
    let uerr: Error | null = null;
    try {
      all.push(...this.userLanes());
    } catch (e) {
      uerr = new UserLanesError(this.user, e as Error);
    }
    const lanes: Lane[] = [];
    for (const sl of all) if (sl.lane !== null && !sl.shadowed) lanes.push(sl.lane);
    return { lanes, error: uerr };
  }

  /** keyLanes: runnable's lanes, after the built-in lanes root reads at all (throws otherwise). */
  keyLanes(): { lanes: Lane[]; error: Error | null } {
    laneDirs(this.builtin);
    return this.runnable();
  }

  private ids(keep: (s: Lane['steps'][number]) => boolean): IDsResult {
    let r: { lanes: Lane[]; error: Error | null };
    try {
      r = this.keyLanes();
    } catch (e) {
      return { ids: null, error: e as Error };
    }
    const ids = new Set<string>();
    for (const lane of r.lanes) for (const st of lane.steps) if (st.id !== '' && keep(st)) ids.add(st.id);
    return { ids, error: r.error };
  }

  /** StepIDs: the step ids the lanes of the set declare. */
  stepIDs(): IDsResult {
    return this.ids(() => true);
  }

  /** SkippableSteps: the step ids some lane declares `skippable: true`. */
  skippableSteps(): IDsResult {
    return this.ids((s) => s.skippable);
  }

  /** HumanMergeableSteps: the step ids some lane declares `human_mergeable: true`. */
  humanMergeableSteps(): IDsResult {
    return this.ids((s) => s.humanMergeable);
  }

  /** DeclaredParams: per step id, the param names some lane of the set declares on it. */
  declaredParams(): { params: Map<string, Set<string>> | null; error: Error | null } {
    let r: { lanes: Lane[]; error: Error | null };
    try {
      r = this.keyLanes();
    } catch (e) {
      return { params: null, error: e as Error };
    }
    const out = new Map<string, Set<string>>();
    for (const lane of r.lanes) {
      for (const st of lane.steps) {
        for (const name of st.params?.keys() ?? []) {
          let s = out.get(st.id);
          if (s === undefined) out.set(st.id, (s = new Set()));
          s.add(name);
        }
      }
    }
    return { params: out, error: r.error };
  }
}
