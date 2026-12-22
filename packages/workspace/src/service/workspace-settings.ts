import { matchWorkspace, type LaneHeader, type ProjectSettings as ContractProjectSettings } from '@polyforge/contract';
import { ConfigConflict, resolvePath } from '@polyforge/settings';
import type {
  ConfigFile, Patch, ProjectBinding, ProjectSettings, Snapshot, Version, WorkspaceSection,
} from '@polyforge/settings';

export type { Patch, ProjectBinding, ProjectSettings, Snapshot, Version, WorkspaceSection };
export interface Workspace {
  path: string;
  name: string;
  disabled: boolean;
  projects: Record<string, ProjectBinding>;
}

export function projectModels(project: Pick<ContractProjectSettings, 'models'>, defaultModels?: string[]) {
  return project.models ?? defaultModels;
}

export function projectButlerModels(project: ContractProjectSettings, defaultModels?: string[]) {
  return project.butler?.project?.models ?? projectModels(project, defaultModels);
}

export function ticketButlerModels(project: ContractProjectSettings, defaultModels?: string[]) {
  return project.butler?.ticket?.models ?? projectButlerModels(project, defaultModels);
}

export function taskModels(project: ContractProjectSettings, defaultModels?: string[]) {
  return project.task?.models ?? projectModels(project, defaultModels);
}

export function staleKeys(projects: Record<string, ContractProjectSettings>, headers: readonly LaneHeader[]): string[] {
  const declared = new Map<string, Map<string, Set<string>>>();
  for (const lane of headers) {
    const steps = declared.get(lane.lane) ?? new Map<string, Set<string>>();
    for (const { id } of lane.steps) {
      const params = steps.get(id) ?? new Set<string>();
      for (const name of Object.keys(lane.params ?? {})) params.add(name);
      steps.set(id, params);
    }
    declared.set(lane.lane, steps);
  }
  const stale: string[] = [];
  for (const [name, project] of Object.entries(projects)) {
    for (const [laneName, workflow] of Object.entries(project.workflows ?? {})) {
      const laneSteps = declared.get(laneName);
      for (const [id, step] of Object.entries(workflow.step ?? {})) {
        const key = `project.${name}.workflows.${laneName}.step.${id}`;
        const params = laneSteps?.get(id);
        if (!params) stale.push(key);
        else for (const param of Object.keys(step.params ?? {})) if (!params.has(param)) stale.push(`${key}.params.${param}`);
      }
    }
  }
  return stale.sort();
}

export function workspaces(file: ConfigFile) {
  const read = (workspace: string) => file.read({ workspace });
  function entry(path: string, ws: WorkspaceSection): Workspace {
    return { path, name: ws.name, disabled: ws.disabled ?? false, projects: ws.project ?? {} };
  }

  function list(): Workspace[] {
    return Object.entries(file.read().workspace).map(([path, ws]) => entry(path, ws));
  }

  async function add(workspace: string, name: string) {
    const current = read(workspace);
    if (current.value) throw new Error('目录已登记。');
    return file.update({ workspace }, { name }, current);
  }

  function update(workspace: string, patch: Patch<WorkspaceSection>, version: Version) {
    return file.update({ workspace }, patch, version);
  }

  function projects(path: string, version: Version) {
    const { value: ws, cas } = read(path);
    if (cas !== version.cas) throw new ConfigConflict();
    if (!ws) throw new Error('工作空间未登记。');
    return { ...ws.project };
  }

  async function mapProject(path: string, name: string, hub: string | null, version: Version) {
    const project = projects(path, version);
    if (hub === null) delete project[name];
    else project[name] = { ...project[name], hub };
    return update(path, { project }, version);
  }

  return {
    list, read, add, mapProject,
    rename: (path: string, name: string, version: Version) => update(path, { name }, version),
    setDisabled: (path: string, disabled: boolean, version: Version) => update(path, { disabled }, version),
    remove: (workspace: string, version: Version) => file.update({ workspace }, null, version),
    resolve(cwd: string) {
      const dir = resolvePath(cwd);
      for (const [path, ws] of Object.entries(file.routing().workspace)) {
        if (ws.disabled || !matchWorkspace([{ path: resolvePath(path) }], dir)) continue;
        const selected = read(path).value;
        if (selected && !selected.disabled) return entry(path, selected);
      }
    },
  };
}
