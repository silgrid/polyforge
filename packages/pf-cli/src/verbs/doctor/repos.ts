// repos.ts — `pf doctor`'s "workspace repo clones" row and its read-only
// git probe layer (polyforge#286 dev.29 C8; Go: internal/polyforge/cli/
// doctor_repos.go). Every directory directly under a mapped workspace's
// .repo/ carrying a .git is a scan unit (phase one), and so is each of its
// linked worktrees (`git worktree list --porcelain`, phase two). Per unit:
// the branch (detached = ""), dirty (`git status --porcelain`), unpushed
// (HEAD on no remote-tracking ref; an unborn HEAD is never unpushed). A
// dirty or unpushed unit is covered only by an in-flight work item named by
// its polyforge/<project>-<seq> delivery branch; anything else warns with
// one remediation sentence, and a unit whose cover cannot be read is a skip
// note — never a faked green. Warn-only; never writes, never fetches.

import { join, normalize } from 'node:path';
import { isRepoClone } from '@polyforge/pf-core/layout';
import { asPfError } from '@polyforge/pf-core/errors';
import type { AihubClient } from '@polyforge/pf-core/aihub';
import { readDir } from './gofs.ts';
import { isNotExist } from '@polyforge/pf-core/gostd';
import { proxyClient, type DoctorRun, type Env } from './ladder.ts';
import { probeGit } from './proc.ts';
import { capRows, type Row } from './report.ts';

/** One scanned git repo: a clone directly under .repo/ or a worktree linked to one. */
export interface RepoUnit {
  /** the unit's own directory, cleaned and absolute */
  dir: string;
  /** the basename of the .repo clone the unit hangs off */
  cloneName: string;
  /** the checked-out branch; "" = detached HEAD */
  branch: string;
  dirty: boolean;
  unpushed: boolean;
  /** "" = facts read; else the exact reason the probe failed */
  checked: string;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Go workspaceRepoUnits: the scan units of one workspace's .repo/ (none when there is no .repo/). */
export async function workspaceRepoUnits(env: Env, ws: string): Promise<RepoUnit[]> {
  const repoDir = join(ws, '.repo');
  let entries;
  try {
    entries = readDir(repoDir);
  } catch (e) {
    if (isNotExist(e)) return [];
    return [{ dir: repoDir, cloneName: '.repo', branch: '', dirty: false, unpushed: false, checked: errText(e) }];
  }
  const seen = new Set<string>();
  const units: RepoUnit[] = [];
  for (const e of entries) {
    const clone = join(repoDir, e.name);
    if (!isRepoClone(clone)) continue;
    seen.add(clone);
    const u: RepoUnit = { dir: clone, cloneName: e.name, branch: '', dirty: false, unpushed: false, checked: '' };
    await probeRepoUnit(env, u);
    units.push(u);
  }
  // phase two: each clone's linked worktrees; a phase-one unit keeps its own face
  const phaseOne = units.length;
  for (let i = 0; i < phaseOne; i++) {
    const u = units[i]!;
    let wts: string[];
    try {
      wts = await cloneWorktreeDirs(env, u.dir);
    } catch (e) {
      u.checked = errText(e);
      continue;
    }
    for (const wt of wts) {
      if (wt === u.dir || seen.has(wt)) continue;
      seen.add(wt);
      const wu: RepoUnit = { dir: wt, cloneName: u.cloneName, branch: '', dirty: false, unpushed: false, checked: '' };
      await probeRepoUnit(env, wu);
      units.push(wu);
    }
  }
  return units;
}

/** filepath.Clean of an absolute or relative path. */
function clean(p: string): string {
  if (p === '') return '.';
  let c = normalize(p);
  if (c.length > 1 && c.endsWith('/')) c = c.slice(0, -1);
  return c;
}

/** Go cloneWorktreeDirs: every `worktree <path>` row of `git worktree list --porcelain`, cleaned. */
async function cloneWorktreeDirs(env: Env, dir: string): Promise<string[]> {
  const out = await probeGit(env, dir, 'worktree', 'list', '--porcelain');
  const dirs: string[] = [];
  for (const line of out.split('\n')) if (line.startsWith('worktree ')) dirs.push(clean(line.slice('worktree '.length)));
  return dirs;
}

/** Go probeRepoUnit: one unit's local facts, or its exact failure reason. */
async function probeRepoUnit(env: Env, u: RepoUnit): Promise<void> {
  let status: string;
  try {
    status = await probeGit(env, u.dir, 'status', '--porcelain');
  } catch (e) {
    u.checked = errText(e);
    return;
  }
  u.dirty = status.trim() !== '';
  try {
    u.branch = (await probeGit(env, u.dir, 'symbolic-ref', '--short', 'HEAD')).trim();
  } catch {
    // detached HEAD: no branch
  }
  try {
    await probeGit(env, u.dir, 'rev-parse', '-q', 'HEAD');
  } catch {
    return; // unborn HEAD: judged by status alone
  }
  let contained: string;
  try {
    contained = await probeGit(env, u.dir, 'branch', '-r', '--contains', 'HEAD');
  } catch (e) {
    u.checked = errText(e);
    return;
  }
  u.unpushed = contained.trim() === '';
}

/** The WI states that cover a delivery-branch unit (queued, running, paused, blocked). */
const inFlightWI = ['queued', 'running', 'paused', 'blocked'];

/** One unit's verdict: "" none, "warn" an uncoverage with its remediation, "skip" a cover that went unread. */
interface CloneEntry {
  kind: '' | 'warn' | 'skip';
  note: string;
}

/** Go repoDeliveryBranchFace: polyforge/<project>-<seq>. */
export function repoDeliveryBranchFace(branch: string): { proj: string; seq: string } | null {
  if (!branch.startsWith('polyforge/')) return null;
  const rest = branch.slice('polyforge/'.length);
  const i = rest.lastIndexOf('-');
  if (i <= 0) return null;
  const proj = rest.slice(0, i);
  const seq = rest.slice(i + 1);
  if (!/^[0-9]+$/.test(seq) || /[# ]/.test(proj)) return null;
  return { proj, seq };
}

/** The clone→project-repo assignment face, read (once) only when a warning fires. */
export class RepoRegistry {
  #read = false;
  /** the first unanswerable read (null = every read answered) */
  answer: Error | null = null;
  #all: Map<string, string[]> | null = null;
  readonly client: AihubClient;
  readonly projects: readonly string[];
  constructor(client: AihubClient, projects: readonly string[]) {
    this.client = client;
    this.projects = projects;
  }

  /** the registering projects of name (config order) */
  async assigned(name: string): Promise<string[]> {
    if (!this.#read) {
      this.#read = true;
      this.answer = null;
      this.#all = new Map();
      for (const proj of this.projects) {
        let raw: Buffer | null;
        try {
          raw = await this.client.getProject(proj);
        } catch (e) {
          if (this.answer === null) this.answer = e as Error;
          continue;
        }
        let rec: { repos?: unknown } | null = null;
        try {
          rec = JSON.parse((raw ?? Buffer.from('null')).toString('utf8')) as { repos?: unknown } | null;
        } catch {
          rec = null;
        }
        if (rec === null || typeof rec !== 'object' || !Array.isArray(rec.repos)) continue;
        for (const repo of rec.repos as unknown[]) {
          const n = typeof repo === 'object' && repo !== null && typeof (repo as { name?: unknown }).name === 'string' ? (repo as { name: string }).name : '';
          if (n !== '') this.#all.set(n, [...(this.#all.get(n) ?? []), proj]);
        }
      }
    }
    return this.#all?.get(name) ?? [];
  }
}

/** Go cloneRemediation: the remediation sentence with the assignment facts as read. */
async function cloneRemediation(name: string, reg: RepoRegistry): Promise<string> {
  let rem = 'file a WI first (`pf file create';
  const ps = await reg.assigned(name);
  const tail = ', then carry the dirty work on its `polyforge/<project>-<seq>` delivery branch, or discard it';
  if (ps.length === 1) rem += ` --project ${ps[0]} --repo ${name}\`` + tail;
  else if (ps.length > 1) rem += ` --project ${ps[0]} --repo ${name}\` (also registered by projects ${ps.slice(1).join(', ')})` + tail;
  else if (reg.answer === null) rem += ` --repo ${name}\` (${name} is not registered in any mapped project)` + tail;
  else rem += ` --repo ${name}\`` + tail;
  return rem;
}

/** Go cloneUnitVerdict: one scanned unit's verdict. */
async function cloneUnitVerdict(u: RepoUnit, aihub: AihubClient, reg: RepoRegistry): Promise<CloneEntry> {
  if (u.checked !== '') return { kind: 'skip', note: u.dir + ': git facts not checked: ' + u.checked + ' (skipped without a faked green)' };
  if (!u.dirty && !u.unpushed) return { kind: '', note: '' };
  const facts: string[] = [];
  if (u.dirty) facts.push('uncommitted change(s) (modified, staged or untracked)');
  if (u.unpushed) facts.push('local commit(s) on no remote-tracking ref');
  const face = repoDeliveryBranchFace(u.branch);
  if (face !== null) {
    const slug = face.proj + '#' + face.seq;
    let status: string;
    try {
      status = (await aihub.getWorkItem(slug)).status ?? '';
    } catch (err) {
      const ae = asPfError(err);
      if (ae !== null && ae.httpStatus === 404) {
        return {
          kind: 'warn',
          note: `${u.dir}: branch ${u.branch} names work item ${slug} (aihub answers 404: it does not exist — the delivery face covers nothing) with ${facts.join(' and ')}; ${await cloneRemediation(u.cloneName, reg)}`,
        };
      }
      return { kind: 'skip', note: `${u.dir}: branch ${u.branch} names work item ${slug} (the delivery face): WI state not decidable — aihub answered: ${errText(err)} (skipped without a faked green)` };
    }
    if (inFlightWI.includes(status)) return { kind: '', note: '' };
    return {
      kind: 'warn',
      note: `${u.dir}: branch ${u.branch} names work item ${slug} (status ${status} — a terminal state never covers) with ${facts.join(' and ')}; ${await cloneRemediation(u.cloneName, reg)}`,
    };
  }
  const branch = u.branch === '' ? 'a detached HEAD' : u.branch;
  return { kind: 'warn', note: `${u.dir}: branch ${branch} with ${facts.join(' and ')}; ${await cloneRemediation(u.cloneName, reg)}` };
}

/** Go repoClonesCheck: every present mapped workspace's .repo/ units aggregated into one row (pass|skip|warn, never fail). */
export async function repoClonesCheck(r: DoctorRun): Promise<Row> {
  const aihub = proxyClient(r);
  const reg = new RepoRegistry(aihub, r.cfg.mapping.projects());
  const warnNotes: string[] = [];
  const skipNotes: string[] = [];
  let scanned = 0;
  for (const ws of r.present) {
    for (const u of await workspaceRepoUnits(r.env, ws)) {
      scanned++;
      const e = await cloneUnitVerdict(u, aihub, reg);
      if (e.kind === 'warn') warnNotes.push(e.note);
      else if (e.kind === 'skip') skipNotes.push(e.note);
    }
  }
  if (warnNotes.length > 0) {
    const parts = [`${warnNotes.length} .repo clone unit(s) with uncovered change(s): ${capRows(warnNotes).join('; ')} — nothing is moved or committed; the remediation is each unit's`];
    if (reg.answer !== null) parts.push(`the assignment face is incomplete: ${errText(reg.answer)}`);
    if (skipNotes.length > 0) parts.push(`also skipped (no faked green): ${capRows(skipNotes).join('; ')}`);
    return ['warn', parts.join('; ')];
  }
  if (skipNotes.length > 0) {
    return ['skip', `workspace-clone state not decidable, ${skipNotes.length} unit(s) reported without a faked green (reason per unit): ${capRows(skipNotes).join('; ')}`];
  }
  return ['pass', `${scanned} .repo clone unit(s) scanned, all clean or covered (no uncovered change)`];
}
