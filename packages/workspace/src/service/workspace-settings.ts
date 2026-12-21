import { matchWorkspace, type LaneHeader, type ProjectSettings as ContractProjectSettings } from '@polyforge/contract';
import { ConfigConflict, resolvePath } from '@polyforge/settings';
import type {
  ConfigFile, Patch, ProjectSettings, Snapshot, StepSettings, Version, WorkspaceSection,
} from '@polyforge/settings';

export type { Patch, ProjectSettings, Snapshot, StepSettings, Version, WorkspaceSection };
export interface Workspace {
  path: string;
  name: string;
  disabled: boolean;
  projects: Record<string, ProjectSettings>;
}

export function projectModels(project: Pick<ContractProjectSettings, 'models'>, defaultModels?: string[]) {
  return project.models ?? defaultModels;
}

export function taskModels(project: ContractProjectSettings, defaultModels?: string[]) {
  return project.task?.models ?? projectModels(project, defaultModels);
}

export function staleKeys(projects: Record<string, ContractProjectSettings>, headers: readonly LaneHeader[]): string[] {
  const declared = new Map<string, Set<string>>();
  for (const lane of headers) for (const { id } of lane.steps) {
    const params = declared.get(id) ?? new Set<string>();
    for (const name of Object.keys(lane.params ?? {})) params.add(name);
    declared.set(id, params);
  }
  const stale: string[] = [];
  for (const [name, project] of Object.entries(projects)) {
    for (const [id, step] of Object.entries(project.step ?? {})) {
      const key = `project.${name}.step.${id}`;
      const params = declared.get(id);
      if (!params) stale.push(key);
      else for (const param of Object.keys(step.params ?? {})) if (!params.has(param)) stale.push(`${key}.params.${param}`);
    }
  }
  return stale.sort();
}

function active(ws: WorkspaceSection | undefined, name: string) {
  if (!ws?.disabled && ws?.project && Object.hasOwn(ws.project, name)) return ws.project[name];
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

  async function updateProject(path: string, name: string, patch: Patch<Omit<ProjectSettings, 'hub'>>, version: Version) {
    const project = projects(path, version);
    if (!Object.hasOwn(project, name)) throw new Error('项目未绑定。');
    if (Object.hasOwn(patch, 'hub')) throw new Error('请通过工作空间绑定修改 AIHub。');
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) Reflect.deleteProperty(project[name], key);
      else Reflect.set(project[name], key, value);
    }
    return update(path, { project }, version);
  }

  function defaults(path: string, name: string) {
    const project = active(read(path).value, name);
    if (!project) throw new Error('工作空间已停用或项目未绑定。');
    return { project, models: file.read('host').value.default_models };
  }

  function stepSettings(path: string, name: string, step: string): StepSettings {
    const { project, models } = defaults(path, name);
    return { models: projectModels(project, models), ...project.step?.[step] };
  }

  return {
    list, read, add, mapProject, updateProject, stepSettings,
    project: (path: string, name: string) => active(read(path).value, name),
    taskModels(path: string, name: string) {
      const { project, models } = defaults(path, name);
      return taskModels(project, models);
    },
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
