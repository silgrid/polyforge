// mapping.ts — the workspace→projects plan of record read from cli.toml's
// `[workspace."<path>"]` sections and its inverse view (Go:
// internal/polyforge/mapping/plan.go, polyforge#113). One workspace maps many
// projects; the inverse — every project resolves to exactly one workspace —
// is validated at build time, so capsule routing is a total function.
//
// Go's nil *Plan reads as an empty plan everywhere; the TS port always holds
// a Plan (Plan.empty() where Go has nil): no method distinguishes the two.

import { diagnosticString as goQuote } from '@polyforge/kernel';
import { trimSpace } from '@polyforge/contract/host';
import { normalize as clean, isAbsolute as isAbs, join } from 'node:path';
import { configEnv, type Env } from '@polyforge/settings';

/** One `[workspace."<key>"]` section as written: the key as spelled and its projects. */
export interface Entry {
  workspace: string;
  projects: string[];
}

/** The typed inverse-mapping miss: the project has no workspace on this machine. */
export class UnmappedError extends Error {
  readonly project: string;
  /** The mapping file whose [workspace] sections should list the project ("" = cli.toml). */
  readonly file: string;
  constructor(project: string, file = '') {
    const f = file === '' ? 'cli.toml' : file;
    super(`project ${goQuote(project)} is not mapped on this machine — placement needs a home: add a [workspace."<path>"] section listing ${goQuote(project)} in ${f} (\`pf doctor\` checks the mapping)`);
    this.name = 'UnmappedError';
    this.project = project;
    this.file = file;
  }
}

/** A malformed workspace key (relative after ~ expansion, or a trailing separator). */
export class KeyError extends Error {
  readonly key: string;
  readonly reason: string;
  constructor(key: string, reason: string) {
    super(`workspace key ${goQuote(key)}: ${reason}`);
    this.name = 'KeyError';
    this.key = key;
    this.reason = reason;
  }
}

/** A project listed twice within one workspace's projects array. */
export class DuplicateError extends Error {
  readonly project: string;
  readonly workspace: string;
  constructor(project: string, workspace: string) {
    super(`project ${goQuote(project)} is listed twice in workspace ${workspace}'s projects array — remove the duplicate entry`);
    this.name = 'DuplicateError';
    this.project = project;
    this.workspace = workspace;
  }
}

/** A project mapped under two workspaces: the inverse would not be a function. */
export class AmbiguityError extends Error {
  readonly project: string;
  readonly workspaces: string[];
  constructor(project: string, workspaces: string[]) {
    super(`project ${goQuote(project)} is mapped under two workspaces (${workspaces[0]} and ${workspaces[1]}) — the project→workspace inverse must be a function; keep it in exactly one [workspace] section`);
    this.name = 'AmbiguityError';
    this.project = project;
    this.workspaces = workspaces;
  }
}

/** os.UserHomeDir on Unix: $HOME, "" when unset (Go's error is ignored by every caller here); env: configEnv(). */
export function userHomeDir(env: Env = configEnv()): string {
  return env.HOME ?? '';
}

/** The validated mapping: the ordered workspace→projects view plus the project→workspace inverse. */
export class Plan {
  private readonly entries: Entry[];
  private readonly inverse: Map<string, string>;

  private constructor(entries: Entry[], inverse: Map<string, string>) {
    this.entries = entries;
    this.inverse = inverse;
  }

  /** The empty plan (Go's nil or zero *Plan). */
  static empty(): Plan {
    return new Plan([], new Map());
  }

  /**
   * mapping.Build: validates the ordered entries. `~` (alone or as `~/`)
   * expands to the home directory; the result must be absolute; a trailing
   * separator, an empty key, an empty project name, a project twice in one
   * list or under two workspaces are refusals naming the offender.
   */
  static build(entries: readonly Entry[]): Plan {
    const out: Entry[] = [];
    const inverse = new Map<string, string>();
    const home = userHomeDir();
    const claim = new Map<string, string>();
    for (const e of entries) {
      const key = expandKey(e.workspace, home);
      const seen = new Set<string>();
      for (const proj of e.projects) {
        if (trimSpace(proj) === '') throw new Error(`workspace ${key}: projects entries must be non-empty names`);
        if (seen.has(proj)) throw new DuplicateError(proj, key);
        seen.add(proj);
        const first = claim.get(proj);
        if (first !== undefined) throw new AmbiguityError(proj, [first, key]);
        claim.set(proj, key);
        inverse.set(proj, key);
      }
      out.push({ workspace: key, projects: [...e.projects] });
    }
    return new Plan(out, inverse);
  }

  /** The plan carries no workspace. */
  isEmpty(): boolean {
    return this.entries.length === 0;
  }

  /** Same workspaces, same projects per workspace, same order (empty equals empty). */
  equal(other: Plan | null | undefined): boolean {
    const o = other ?? Plan.empty();
    if (this.entries.length !== o.entries.length) return false;
    for (let i = 0; i < this.entries.length; i++) {
      const a = this.entries[i]!;
      const b = o.entries[i]!;
      if (a.workspace !== b.workspace || a.projects.length !== b.projects.length) return false;
      for (let j = 0; j < a.projects.length; j++) if (a.projects[j] !== b.projects[j]) return false;
    }
    return true;
  }

  /** The mapped workspace paths in declaration order. */
  workspaces(): string[] {
    return this.entries.map((e) => e.workspace);
  }

  /** The longest mapped root that equals the cleaned cwd or contains it at a path boundary ("" = none). */
  matchWorkspace(cwd: string): string {
    const c = clean(cwd);
    let best = '';
    for (const r of this.workspaces()) {
      const root = clean(r);
      if (c !== root && !c.startsWith(root + '/')) continue;
      if (root.length > best.length) best = root;
    }
    return best;
  }

  /** Every mapped project in declaration order. */
  projects(): string[] {
    return this.entries.flatMap((e) => e.projects);
  }

  /** The projects one workspace maps (null when the workspace is not mapped). */
  projectsOf(workspace: string): string[] | null {
    for (const e of this.entries) if (e.workspace === workspace) return [...e.projects];
    return null;
  }

  /** The one workspace whose list carries project, else UnmappedError. */
  workspaceFor(project: string): string {
    const ws = this.inverse.get(project);
    if (ws === undefined) throw new UnmappedError(project);
    return ws;
  }
}

function expandKey(key: string, home: string): string {
  if (key === '') throw new KeyError(key, 'empty workspace key');
  let expanded = key;
  if (key === '~') {
    if (home === '') throw new KeyError(key, 'cannot expand ~: home directory unknown');
    expanded = home;
  } else if (key.startsWith('~/')) {
    if (home === '') throw new KeyError(key, 'cannot expand ~: home directory unknown');
    expanded = join(home, key.slice(2));
  }
  if (expanded.endsWith('/')) {
    throw new KeyError(key, 'trailing path separator — write the workspace path without it');
  }
  if (!isAbs(expanded)) {
    throw new KeyError(key, 'workspace keys must be absolute after ~ expansion (a relative path cannot anchor capsule placement)');
  }
  return expanded;
}
