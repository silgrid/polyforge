import { resolve } from 'node:path';
import type { CliContext, FlagSet } from '../../kernel/index.ts';

export function stringFlag(fs: FlagSet, name: string): string {
  return fs.lookup(name)!.value.string();
}

export function onlyFlags(fs: FlagSet, verb: string, ...allowed: string[]): void {
  const bad: string[] = [];
  fs.visit((f) => {
    if (!allowed.includes(f.name)) bad.push('--' + f.name);
  });
  if (bad.length > 0) throw new Error(`${verb}: ${bad.join(', ')} belongs to another \`pf workflows\` subcommand (see \`pf help workflows\`)`);
}

export async function cwdWorkspace(cli: CliContext, cwd: string) {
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
