import { wistatus } from '@polyforge/contract/host';
import { join, normalize } from 'node:path';
import { isRepoClone } from '@polyforge/workspace';
import { asPfError, errorText } from '@polyforge/kernel';
import type { AihubClient } from '@polyforge/hub';
import { DefaultProfile, workspacePlan } from '@polyforge/settings';
import { missing, readDir } from './gofs.ts';
import { proxyClient, type DoctorRun, type Env } from './ladder.ts';
import { probeGit } from './proc.ts';
import { capRows, type Row } from './report.ts';

export interface RepoUnit {
  dir: string;
  cloneName: string;
  branch: string;
  dirty: boolean;
  unpushed: boolean;
  checked: string;
}

export async function workspaceRepoUnits(env: Env, ws: string): Promise<RepoUnit[]> {
  const repoDir = join(ws, '.repo');
  let entries;
  try {
    entries = readDir(repoDir);
  } catch (e) {
    if (missing(e)) return [];
    return [{ dir: repoDir, cloneName: '.repo', branch: '', dirty: false, unpushed: false, checked: errorText(e) }];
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
  const phaseOne = units.length;
  for (let i = 0; i < phaseOne; i++) {
    const u = units[i]!;
    let wts: string[];
    try {
      wts = await cloneWorktreeDirs(env, u.dir);
    } catch (e) {
      u.checked = errorText(e);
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

async function cloneWorktreeDirs(env: Env, dir: string): Promise<string[]> {
  const out = await probeGit(env, dir, 'worktree', 'list', '--porcelain');
  const dirs: string[] = [];
  for (const line of out.split('\n')) if (line.startsWith('worktree ')) dirs.push(normalize(line.slice('worktree '.length)).replace(/(.)\/$/, '$1'));
  return dirs;
}

async function probeRepoUnit(env: Env, u: RepoUnit): Promise<void> {
  let status: string;
  try {
    status = await probeGit(env, u.dir, 'status', '--porcelain');
  } catch (e) {
    u.checked = errorText(e);
    return;
  }
  u.dirty = status.trim() !== '';
  try {
    u.branch = (await probeGit(env, u.dir, 'symbolic-ref', '--short', 'HEAD')).trim();
  } catch {
  }
  try {
    await probeGit(env, u.dir, 'rev-parse', '-q', 'HEAD');
  } catch {
    return;
  }
  let contained: string;
  try {
    contained = await probeGit(env, u.dir, 'branch', '-r', '--contains', 'HEAD');
  } catch (e) {
    u.checked = errorText(e);
    return;
  }
  u.unpushed = contained.trim() === '';
}

const inFlightWI: readonly string[] = wistatus.Statuses.filter((s) => !wistatus.isTerminal(s));

interface CloneEntry {
  kind: '' | 'warn' | 'skip';
  note: string;
}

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

type Owned = { proj: string; ws: string; client: AihubClient };

export class RepoRegistry {
  #read = false;
  answer: Error | null = null;
  #all: Map<string, Owned[]> | null = null;
  readonly projects: readonly Owned[];
  constructor(projects: readonly Owned[]) {
    this.projects = projects;
  }

  async assigned(name: string, ws: string): Promise<string[]> {
    if (!this.#read) {
      this.#read = true;
      this.answer = null;
      this.#all = new Map();
      for (const own of this.projects) {
        let raw: Buffer | null;
        try {
          raw = await own.client.getProject(own.proj);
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
          if (n !== '') this.#all.set(n, [...(this.#all.get(n) ?? []), own]);
        }
      }
    }
    return (this.#all?.get(name) ?? []).filter(own => own.ws === ws).map(own => own.proj);
  }
}

async function cloneRemediation(name: string, ws: string, reg: RepoRegistry): Promise<string> {
  let rem = 'file a WI first (`pf file create';
  const ps = await reg.assigned(name, ws);
  const tail = ', then carry the dirty work on its `polyforge/<project>-<seq>` delivery branch, or discard it';
  if (ps.length === 1) rem += ` --project ${ps[0]} --repo ${name}\`` + tail;
  else if (ps.length > 1) rem += ` --project ${ps[0]} --repo ${name}\` (also registered by projects ${ps.slice(1).join(', ')})` + tail;
  else if (reg.answer === null) rem += ` --repo ${name}\` (${name} is not registered in any project of this workspace)` + tail;
  else rem += ` --repo ${name}\`` + tail;
  return rem;
}

async function cloneUnitVerdict(u: RepoUnit, ws: string, aihub: AihubClient, reg: RepoRegistry): Promise<CloneEntry> {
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
      const owner = reg.projects.find(own => own.ws === ws && own.proj === face.proj)?.client ?? aihub;
      status = (await owner.getWorkItem(slug)).status ?? '';
    } catch (err) {
      const ae = asPfError(err);
      if (ae !== null && ae.httpStatus === 404) {
        return {
          kind: 'warn',
          note: `${u.dir}: branch ${u.branch} names work item ${slug} (aihub answers 404: it does not exist — the delivery face covers nothing) with ${facts.join(' and ')}; ${await cloneRemediation(u.cloneName, ws, reg)}`,
        };
      }
      return { kind: 'skip', note: `${u.dir}: branch ${u.branch} names work item ${slug} (the delivery face): WI state not decidable — aihub answered: ${errorText(err)} (skipped without a faked green)` };
    }
    if (inFlightWI.includes(status)) return { kind: '', note: '' };
    return {
      kind: 'warn',
      note: `${u.dir}: branch ${u.branch} names work item ${slug} (status ${status} — a terminal state never covers) with ${facts.join(' and ')}; ${await cloneRemediation(u.cloneName, ws, reg)}`,
    };
  }
  const branch = u.branch === '' ? 'a detached HEAD' : u.branch;
  return { kind: 'warn', note: `${u.dir}: branch ${branch} with ${facts.join(' and ')}; ${await cloneRemediation(u.cloneName, ws, reg)}` };
}

export async function repoClonesCheck(r: DoctorRun): Promise<Row> {
  const aihub = proxyClient(r);
  const reg = new RepoRegistry(Object.keys(r.cfg.document.hub).flatMap(cell => {
    const plan = workspacePlan(r.cfg.document, cell), client = proxyClient({ ...r, profile: cell === DefaultProfile ? '' : cell });
    return r.present.flatMap(ws => (plan.projectsOf(ws) ?? []).map(proj => ({ proj, ws, client })));
  }));
  const warnNotes: string[] = [];
  const skipNotes: string[] = [];
  let scanned = 0;
  for (const ws of r.present) {
    for (const u of await workspaceRepoUnits(r.env, ws)) {
      scanned++;
      const e = await cloneUnitVerdict(u, ws, aihub, reg);
      if (e.kind === 'warn') warnNotes.push(e.note);
      else if (e.kind === 'skip') skipNotes.push(e.note);
    }
  }
  if (warnNotes.length > 0) {
    const parts = [`${warnNotes.length} .repo clone unit(s) with uncovered change(s): ${capRows(warnNotes).join('; ')} — nothing is moved or committed; the remediation is each unit's`];
    if (reg.answer !== null) parts.push(`the assignment face is incomplete: ${errorText(reg.answer)}`);
    if (skipNotes.length > 0) parts.push(`also skipped (no faked green): ${capRows(skipNotes).join('; ')}`);
    return ['warn', parts.join('; ')];
  }
  if (skipNotes.length > 0) {
    return ['skip', `workspace-clone state not decidable, ${skipNotes.length} unit(s) reported without a faked green (reason per unit): ${capRows(skipNotes).join('; ')}`];
  }
  return ['pass', `${scanned} .repo clone unit(s) scanned, all clean or covered (no uncovered change)`];
}
