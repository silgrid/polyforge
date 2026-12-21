import { errorText } from '@polyforge/kernel';
import { isPlaceholder, type ProjectSettings } from '@polyforge/settings';
import { projectModels, staleKeys } from '@polyforge/workspace';
import type { DoctorRun } from './ladder.ts';
import { capRows, type Row } from './report.ts';

export async function projectSettingsCheck(r: DoctorRun): Promise<Row> {
  const { mapping, document } = r.cfg;
  const root = r.status.workflows_dir;
  const stale: string[] = [], params: string[] = [], placeholders: string[] = [], warnings: string[] = [];
  let withSteps = 0;
  for (const ws of mapping.workspaces()) {
    const projects: Record<string, ProjectSettings> = {};
    for (const name of mapping.projectsOf(ws) ?? []) {
      const project = document.workspace[ws]!.project![name]!;
      projects[name] = project;
      if (Object.keys(project.step ?? {}).length) withSteps++;
    }
    if (!root) continue;
    let lanes;
    try {
      lanes = await r.ports.laneHeaders(root, ws);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).path === root) {
        return ['fail', `${root}: the installed workflows are unreadable: ${errorText(err)}; ${r.ports.extensionsPointer}`];
      }
      warnings.push(`${ws}: its step keys are not judged — ${errorText(err)} (the \`workflow lanes\` row)`);
      continue;
    }
    for (const key of staleKeys(projects, lanes)) {
      (key.includes('.params.') ? params : stale).push(`${ws}: ${key}`);
    }
    for (const [name, project] of Object.entries(projects)) {
      for (const lane of lanes) {
        for (const step of lane.steps) {
          if (step.run !== 'session' && !(step.run === 'tool:sync' && step.brief)) continue;
          const chain = project.step?.[step.id]?.models ?? projectModels(project, document.host.default_models);
          if (chain?.[0] && isPlaceholder(chain[0])) placeholders.push(`${name}/${lane.lane}/${step.id} → ${chain[0]}`);
        }
      }
    }
  }
  if (!root) {
    if (!withSteps) return ['pass', 'no mapped project declares per-step keys'];
    const reason = r.sockOK ? 'the daemon reported no workflows dir' : 'the daemon is unreachable, so its workflows dir is unknown';
    return ['warn', `${withSteps} project(s) have unchecked per-step keys: ${reason}`];
  }
  if (stale.length) warnings.push(`${stale.length} stale key(s) name no step of an installed lane and govern nothing: ${stale.join(', ')} — rename or delete each (see docs/upgrade.md and the installed LANE.md files)`);
  if (params.length) warnings.push(`${params.length} param value(s) set a param no lane of the set declares for its step and govern nothing: ${params.join(', ')} — declare the param in the lane header (params) or delete each`);
  if (placeholders.length) warnings.push(`${placeholders.length} step(s) would run on a placeholder model no gateway serves: ${capRows(placeholders).join(', ')} — set host.default_models or the project's or step's models in config.toml`);
  if (warnings.length) return ['warn', warnings.join('; ')];
  return ['pass', `every per-step key is a step id of ${root} and every candidate names its harness`];
}
