// cwd.ts — the cwd a project-taking call runs in, resolved against the Cell index (moved from the pf CLI's
// workflows verbs, polyforge#572 T2D; Go: verbs_workflows.go cwdWorkspace): the directory's candidate Cells, or the
// routed Cell's own plan. pf's CliContext satisfies the context interface structurally.

import { resolve } from 'node:path';
import type { CwdCandidate, Plan } from '@polyforge/settings';

/**
 * The call context cwdWorkspace resolves through: the caller's directory and its Cell resolution (pf's CliContext
 * satisfies this structurally).
 */
export interface CwdContext {
  cwd: string;
  /** The Cells a directory could run in (null: the caller names its Cell, or a step or task). */
  dirCandidates(dir: string): Promise<CwdCandidate[] | null>;
  /** The same context bound to one Cell. */
  forCell(profile: string): CwdContext;
  /** The routed Cell's mapping and its config file, resolved locally (no station answer needed). */
  routedCellPlanLocal(): Promise<{ plan: Plan; file: string }>;
}

/**
 * The workspace a cwd runs in, with its projects there: the Cells the index lists for the directory — their projects
 * one list — or, for one candidate, its own plan's workspace and projects.
 */
export async function cwdWorkspace(cli: CwdContext, cwd: string) {
  const abs = resolve(cli.cwd, cwd);
  const candidates = (await cli.dirCandidates(abs)) ?? [];
  if (candidates.length > 1) {
    const projectCells = new Map<string, string>();
    for (const c of candidates) for (const p of c.projects) projectCells.set(p, c.profile);
    return { workspace: candidates[0]!.workspace, projects: [...projectCells.keys()], projectCells };
  }
  const ctx = candidates.length === 1 ? cli.forCell(candidates[0]!.profile) : cli;
  const { plan } = await ctx.routedCellPlanLocal();
  const workspace = plan.matchWorkspace(abs) || null;
  return { workspace, projects: workspace ? plan.projectsOf(workspace) ?? [] : [], projectCells: null };
}
