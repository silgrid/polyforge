// laneset.ts — the lane set a work item's lane is resolved in (port of
// internal/common/workflow/laneset.go, polyforge#286 dev.29 B1;
// docs/reference/workflow-contract.md, "User lanes"): the host's installed
// lanes (which also hold the shared tree every lane falls back on) and one
// workspace's user lanes under <workspace>/.polyforge/workflows/. A name
// resolves installed first, then user: a user lane never shadows an
// installed one (WFC-122).

import { CodeShadowsBuiltin, asLoadError, sortErrors, type ContractError, type LoadError } from './contract.ts';
import { base, join } from '../gostd/filepath.ts';
import { GoOSError } from '../gostd/oserr.ts';
import { readFile } from '../gostd/fs.ts';
import { load, loadUser, type Lane, type LoadResult } from './load.ts';
import { SourceInstalled } from './snapshot.ts';
import { laneDirs, lanePresent, SharedDir, WorkflowFile } from './workflow.ts';

/** UserLanesDir: a workspace's user lane root, relative to the workspace root. */
export const UserLanesDir = '.polyforge/workflows';

/** SourceWorkspace: the snapshot source of a workspace's user lane. */
export const SourceWorkspace = 'workspace';

/** UserLanesRoot: the user lane root of the workspace at ws ("" for no workspace). */
export function userLanesRoot(ws: string): string {
  return ws === '' ? '' : join(ws, UserLanesDir);
}

/** LoadLane: a lane of the given source through the one loader (a user lane over the installed shared tree). */
export function loadLane(dir: string, source: string, shared: string): LoadResult {
  return source === SourceWorkspace ? loadUser(dir, shared) : load(dir);
}

/** SetLane: one lane directory of a set and the loader's verdict on it. */
export interface SetLane {
  name: string;
  dir: string;
  source: string;
  /** the lane as far as the loader could read it (null when unreadable) */
  lane: Lane | null;
  errors: ContractError[];
  /** a user lane whose name an installed lane carries: it never runs */
  shadowed: boolean;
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

/** LaneSet: the installed lanes under builtin ("" = none) and the user lanes under user ("" = none). */
export class LaneSet {
  readonly builtin: string;
  readonly user: string;

  constructor(builtin: string, user: string) {
    this.builtin = builtin;
    this.user = user;
  }

  /** ForWorkspace: the lane set of the workspace at ws over the installed lanes under builtin. */
  static forWorkspace(builtin: string, ws: string): LaneSet {
    return new LaneSet(builtin, userLanesRoot(ws));
  }

  /** the built-in shared tree every lane of the set falls back on */
  shared(): string {
    return join(this.builtin, SharedDir);
  }

  /** Resolve: the directory and source of the lane name in the set (installed first, then user). */
  resolve(name: string): { dir: string; source: string; ok: boolean } {
    if (this.builtin === '') return { dir: '', source: '', ok: false };
    if (lanePresent(this.builtin, name)) return { dir: join(this.builtin, name), source: SourceInstalled, ok: true };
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

  /** Lanes: every lane of the set, installed, then user, each in name order (throws an unreadable root's error). */
  lanes(): SetLane[] {
    return [...this.builtinLanes(), ...this.userLanes()];
  }

  builtinLanes(): SetLane[] {
    return laneDirsIfAny(this.builtin).map((d) => {
      const { lane, errors } = load(d);
      return { name: base(d), dir: d, source: SourceInstalled, lane, errors, shadowed: false };
    });
  }

  /** UserLanes: every user lane of the set, each judged over the built-in shared tree (WFC-122 when a built-in lane shadows it). */
  userLanes(): SetLane[] {
    if (this.builtin === '') return [];
    return laneDirsIfAny(this.user).map((d) => {
      const name = base(d);
      const { lane, errors } = loadUser(d, this.shared());
      const sl: SetLane = { name, dir: d, source: SourceWorkspace, lane, errors, shadowed: false };
      if (lanePresent(this.builtin, name)) {
        sl.shadowed = true;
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
    const all = this.builtinLanes();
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
