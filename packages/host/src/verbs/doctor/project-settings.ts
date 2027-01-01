import { errorText } from '@polyforge/kernel';
import { stepUsesSession, type ProjectSettings } from '@polyforge/contract';
import { isPlaceholder, projectSettings } from '@polyforge/settings';
import { staleKeys } from '@polyforge/workspace';
import type { DoctorRun } from './ladder.ts';
import { capRows, type Row } from './report.ts';

export async function projectSettingsCheck(r: DoctorRun): Promise<Row> {
  const { mapping, document } = r.cfg;
  const roots = r.status.lane_roots;
  const projects: Record<string, ProjectSettings> = {};
  for (const name of mapping.projects()) {
    try { projects[name] = projectSettings(r.hubPath, r.cell, name); }
    catch (error) { return ['fail', `${name}: ${errorText(error)}`]; }
  }
  const withSteps = Object.values(projects).filter(project =>
    Object.values(project.workflows ?? {}).some(workflow => Object.keys(workflow.step ?? {}).length)).length;
  const stale: string[] = [];
  const params: string[] = [];
  const placeholders: string[] = [];
  const missingDefault: string[] = [];
  const warnings: string[] = [];
  if (roots) {
    let lanes;
    try {
      lanes = await r.ports.laneHeaders(roots);
    } catch (err) {
      return ['fail', `the lanes in ${roots.factory} and ${roots.custom} are unreadable: ${errorText(err)}; ${r.ports.extensionsPointer}`];
    }
    const laneNames = new Set(lanes.map(lane => lane.lane));
    for (const key of staleKeys(projects, lanes)) (key.includes('.params.') ? params : stale).push(key);
    for (const [name, project] of Object.entries(projects)) {
      if (project.default_workflow && !laneNames.has(project.default_workflow)) {
        missingDefault.push(`${name} (${project.default_workflow})`);
      }
      for (const lane of lanes) {
        for (const step of lane.steps) {
          if (!stepUsesSession(step)) continue;
          const chain = project.workflows?.[lane.lane]?.step?.[step.id]?.models ?? document.host.default_models;
          if (chain?.[0] && isPlaceholder(chain[0])) placeholders.push(`${name}/${lane.lane}/${step.id} → ${chain[0]}`);
        }
      }
    }
  }
  if (!roots) {
    if (!withSteps) return ['pass', 'no mapped project declares per-step keys'];
    const reason = r.sockOK ? 'the daemon reported no workflows dir' : 'the daemon is unreachable, so its workflows dir is unknown';
    return ['warn', `${withSteps} project(s) have unchecked per-step keys: ${reason}`];
  }
  if (missingDefault.length) {
    const head = `${missingDefault.length} project(s) name a default workflow this host does not have`;
    warnings.push(`${head}: ${missingDefault.join(', ')} — choose another in project settings`);
  }
  if (stale.length) warnings.push(`${stale.length} stale key(s) name no step of a lane of this host and govern nothing: ${stale.join(', ')} — rename or delete each (see docs/upgrade.md and each lane's LANE.md)`);
  if (params.length) warnings.push(`${params.length} param value(s) set a param no lane of this host declares for its step and govern nothing: ${params.join(', ')} — declare the param in the lane header (params) or delete each`);
  if (placeholders.length) warnings.push(`${placeholders.length} step(s) would run on a placeholder model no gateway serves: ${capRows(placeholders).join(', ')} — set host.default_models or the step's models in this host's project settings`);
  if (warnings.length) return ['warn', warnings.join('; ')];
  return ['pass', `every per-step key is a step id of a lane of this host and every candidate names its harness`];
}
