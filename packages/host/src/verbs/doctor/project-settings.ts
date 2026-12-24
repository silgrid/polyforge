import { errorText } from '@polyforge/kernel';
import { parseProjectSettings, type ProjectSettings } from '@polyforge/contract';
import { dataDir as defaultDataDir, pendingProjectImportFiles, isPlaceholder } from '@polyforge/settings';
import { staleKeys } from '@polyforge/workspace';
import { proxyClient, type DoctorRun } from './ladder.ts';
import { capRows, type Row } from './report.ts';

export async function projectSettingsCheck(r: DoctorRun): Promise<Row> {
  const { mapping, document } = r.cfg;
  const roots = r.status.lane_roots;
  const client = proxyClient(r);
  const projects: Record<string, ProjectSettings> = {};
  for (const name of mapping.projects()) {
    let record;
    try { record = await client.getProjectSettings(name); }
    catch (error) { return ['skip', `not run: project settings of ${name} could not be read: ${errorText(error)}`]; }
    try { projects[name] = parseProjectSettings(record.settings); }
    catch (error) { return ['fail', `${name}: invalid project settings: ${errorText(error)}`]; }
  }
  const withSteps = Object.values(projects).filter(project =>
    Object.values(project.workflows ?? {}).some(workflow => Object.keys(workflow.step ?? {}).length)).length;
  const stale: string[] = [], params: string[] = [], placeholders: string[] = [], warnings: string[] = [];
  if (roots) {
    let lanes;
    try {
      lanes = await r.ports.laneHeaders(roots);
    } catch (err) {
      return ['fail', `the lanes in ${roots.factory} and ${roots.custom} are unreadable: ${errorText(err)}; ${r.ports.extensionsPointer}`];
    }
    for (const key of staleKeys(projects, lanes)) (key.includes('.params.') ? params : stale).push(key);
    for (const [name, project] of Object.entries(projects)) {
      for (const lane of lanes) {
        for (const step of lane.steps) {
          if (step.run !== 'session' && !(step.run === 'tool:sync' && step.brief)) continue;
          const chain = project.workflows?.[lane.lane]?.step?.[step.id]?.models ?? document.host.default_models;
          if (chain?.[0] && isPlaceholder(chain[0])) placeholders.push(`${name}/${lane.lane}/${step.id} → ${chain[0]}`);
        }
      }
    }
  }
  const dataDir = defaultDataDir(r.env.HOME ?? '', r.env);
  const waiting = pendingProjectImportFiles(dataDir).flatMap(file => file.entries)
    .filter(entry => entry.hub === (r.profile || r.cell) && mapping.projects().includes(entry.project));
  const pendingText = waiting.length
    ? `${waiting.length} project(s) still wait for the settings import: ${waiting.map(entry => `${entry.hub}/${entry.project}`).join(', ')} — 请 maintainer 打开项目设置确认导入`
    : '';
  if (!roots) {
    if (!withSteps && !pendingText) return ['pass', 'no mapped project declares per-step keys'];
    const reason = r.sockOK ? 'the daemon reported no workflows dir' : 'the daemon is unreachable, so its workflows dir is unknown';
    return ['warn', [pendingText, ...(withSteps ? [`${withSteps} project(s) have unchecked per-step keys: ${reason}`] : [])].filter(Boolean).join('; ')];
  }
  if (pendingText) warnings.push(pendingText);
  if (stale.length) warnings.push(`${stale.length} stale key(s) name no step of a lane of this host and govern nothing: ${stale.join(', ')} — rename or delete each (see docs/upgrade.md and each lane's LANE.md)`);
  if (params.length) warnings.push(`${params.length} param value(s) set a param no lane of this host declares for its step and govern nothing: ${params.join(', ')} — declare the param in the lane header (params) or delete each`);
  if (placeholders.length) warnings.push(`${placeholders.length} step(s) would run on a placeholder model no gateway serves: ${capRows(placeholders).join(', ')} — set host.default_models or the step's models in AIHub project settings`);
  if (warnings.length) return ['warn', warnings.join('; ')];
  return ['pass', `every per-step key is a step id of a lane of this host and every candidate names its harness`];
}
