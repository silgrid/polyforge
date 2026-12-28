import { diagnosticString as goQuote } from '@polyforge/kernel';
import { trimSpace } from '@polyforge/contract/host';
import { normalize as clean, isAbsolute as isAbs, join } from 'node:path';
import type { ConfigDocument } from '../model/config-file.ts';
import { userHomeDir } from './host.ts';

// Placement must be unique per hub, not across unrelated hubs.
export interface Entry {
  workspace: string;
  projects: string[];
}

export class UnmappedError extends Error {
  readonly project: string;
  readonly file: string;
  constructor(project: string, file = '') {
    super(`project ${goQuote(project)} is not mapped on this machine — placement needs a home: add a [workspace."<path>".project.${goQuote(project)}] section in ${file || 'config.toml'} (\`pf doctor\` checks the mapping)`);
    this.name = 'UnmappedError';
    this.project = project;
    this.file = file;
  }
}

/** Relative after ~ expansion, or with a trailing separator. */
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

/** Within one workspace's list. */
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

/** The inverse would not be a function. */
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

export function workspacePlan(doc: ConfigDocument, hub: string): Plan {
  const entries: Entry[] = [];
  for (const [workspace, ws] of Object.entries(doc.workspace)) {
    if (ws.disabled) continue;
    const projects = Object.entries(ws.project ?? {}).filter(([, p]) => p.hub === hub).map(([name]) => name);
    if (projects.length) entries.push({ workspace, projects });
  }
  return Plan.build(entries);
}

export class Plan {
  private readonly entries: Entry[];
  private readonly inverse: Map<string, string>;

  private constructor(entries: Entry[], inverse: Map<string, string>) {
    this.entries = entries;
    this.inverse = inverse;
  }

  static empty(): Plan {
    return new Plan([], new Map());
  }

  /** `~` (alone or as `~/`) expands to the home directory. Every refusal names the offender. */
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

  isEmpty(): boolean {
    return this.entries.length === 0;
  }

  /** Order counts, and empty equals empty. */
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

  workspaces(): string[] {
    return this.entries.map((e) => e.workspace);
  }

  /** "" = none; the longest root wins, and one contains cwd only at a path boundary. */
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

  projects(): string[] {
    return this.entries.flatMap((e) => e.projects);
  }

  /** null = not mapped */
  projectsOf(workspace: string): string[] | null {
    for (const e of this.entries) if (e.workspace === workspace) return [...e.projects];
    return null;
  }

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
