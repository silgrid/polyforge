import { resolve } from 'node:path';
import type {
  ConfigFile, Patch, ProjectSettings, StepSettings, Version, WorkspaceSection,
} from '@polyforge/settings';

export type { ProjectSettings, StepSettings };
export interface Workspace {
  path: string;
  name: string;
  disabled: boolean;
  projects: Record<string, ProjectSettings>;
}

export function workspaces(file: ConfigFile) {
  const read = (workspace: string) => file.read({ workspace });
  function list(): Workspace[] {
    return Object.entries(file.read().workspace).map(([path, ws]) => ({
      path, name: ws.name, disabled: ws.disabled ?? false, projects: ws.project ?? {},
    }));
  }

  async function add(workspace: string, name: string) {
    const current = read(workspace);
    if (current.value) throw new Error('目录已登记。');
    return file.update({ workspace }, { name }, current);
  }

  function update(workspace: string, patch: Patch<WorkspaceSection>, version: Version) {
    return file.update({ workspace }, patch, version);
  }

  function projects(path: string) {
    const ws = read(path).value;
    if (!ws) throw new Error('工作空间未登记。');
    return { ...ws.project };
  }

  async function mapProject(path: string, name: string, hub: string | null, version: Version) {
    const project = projects(path);
    if (hub === null) delete project[name];
    else project[name] = { ...project[name], hub };
    return update(path, { project }, version);
  }

  async function updateProject(path: string, name: string, patch: Patch<Omit<ProjectSettings, 'hub'>>, version: Version) {
    const project = projects(path);
    if (!Object.hasOwn(project, name)) throw new Error('项目未绑定。');
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) Reflect.deleteProperty(project[name], key);
      else Reflect.set(project[name], key, value);
    }
    return update(path, { project }, version);
  }

  function defaults(path: string, name: string) {
    const { host, workspace } = file.read();
    const project = workspace[path]?.project?.[name];
    if (!project) throw new Error('项目未绑定。');
    return { project, models: project.models ?? host.default_models };
  }

  function stepSettings(path: string, name: string, step: string): StepSettings {
    const { project, models } = defaults(path, name);
    return { models, ...project.step?.[step] };
  }

  function taskModels(path: string, name: string) {
    const { project, models } = defaults(path, name);
    return project.task?.models ?? models;
  }

  return {
    list, read, add, mapProject, updateProject, stepSettings, taskModels,
    rename: (path: string, name: string, version: Version) => update(path, { name }, version),
    setDisabled: (path: string, disabled: boolean, version: Version) => update(path, { disabled }, version),
    remove: (workspace: string, version: Version) => file.update({ workspace }, null, version),
    resolve(cwd: string) {
      const dir = resolve(cwd);
      return list().find(ws => !ws.disabled && (dir === ws.path || dir.startsWith(`${ws.path}/`)));
    },
  };
}
