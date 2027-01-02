import { LANE_AGENT_FILE, readCandidate, TICKET_LANE_FIELDS } from '@polyforge/contract';
import { projectSettings, type ConfigFile } from '@polyforge/settings';
import { parseAgent } from '@polyforge/workflow';
import { workflow, type LaneRoots } from '@polyforge/workflow/host';
import type { workspaces } from '@polyforge/workspace';

export type ModelReferencePorts = {
  laneRoots: () => Promise<LaneRoots | null | undefined>;
  file: ConfigFile;
  spaces: Pick<ReturnType<typeof workspaces>, 'list'>;
  configPath: string;
};

export async function modelReferences(
  { laneRoots, file, spaces, configPath: path }: ModelReferencePorts,
  provider: string,
  ids: readonly string[],
) {
  try {
    const roots = await laneRoots();
    if (!roots) return;
    const { lanes } = workflow({ ...roots, fields: TICKET_LANE_FIELDS });
    const installed = await Promise.all((await lanes.list()).filter(({ error }) => !error).map(async ({ name }) => {
      const { header, files } = await lanes.read(name);
      return { name, header, agent: parseAgent(files[LANE_AGENT_FILE]) };
    }));
    const chain = file.read('host').value.default_models;
    const pairs = new Map<string, { hub: string; project: string }>();
    for (const ws of spaces.list()) {
      for (const [project, { hub }] of Object.entries(ws.projects)) {
        pairs.set(`${hub}\0${project}`, { hub, project });
      }
    }
    const hubsByProject = new Map<string, Set<string>>();
    for (const { hub, project } of pairs.values()) {
      const set = hubsByProject.get(project) ?? new Set<string>();
      set.add(hub);
      hubsByProject.set(project, set);
    }
    const laneNames = installed.map(({ name }) => name);
    const projects = [...pairs.values()].map(({ hub, project }) => ({
      label: hubsByProject.get(project)!.size > 1 ? `${hub}/${project}` : project,
      settings: projectSettings(path, hub, project, laneNames),
    }));
    return new Map(ids.map(id => {
      const names = (list?: string[]) => list?.some(candidate => {
        const read = readCandidate(candidate, { strict: false });
        return read.ok && read.harness === 'pi' && (read.model === `${provider}/${id}` || read.model === id);
      });
      const references = new Map<string, { kind: 'chain' | 'workflow'; label: string }>();
      if (names(chain)) references.set('chain:主机默认回退链', { kind: 'chain', label: '主机默认回退链' });
      for (const { name, header, agent } of installed) {
        if (names(agent.models)) {
          const label = `Workflow ${name} · 启动智能体`;
          references.set(`wf:${label}`, { kind: 'workflow', label });
        }
        for (const project of projects) {
          const wf = project.settings.workflows?.[name];
          if (names(wf?.agent?.models)) {
            const label = `项目 ${project.label} · Workflow ${name} · 启动智能体`;
            references.set(`wf:${label}`, { kind: 'workflow', label });
          }
          for (const step of header.steps) {
            if (names(wf?.step?.[step.id]?.models)) {
              const label = `项目 ${project.label} · Workflow ${name} · 步骤 ${step.id}`;
              references.set(`wf:${label}`, { kind: 'workflow', label });
            }
          }
        }
      }
      return [id, [...references.values()]] as const;
    }));
  } catch { return undefined; }
}
