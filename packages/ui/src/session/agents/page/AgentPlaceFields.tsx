import { useState } from 'react';
import type { Workspace } from '@polyforge/contract';
import { Field } from '@polyforge/ui/kit/components';
import { directoryLabel, projectName, projectsIn, removedWorkspaceLabel } from '../../model/session-groups.ts';
import { onlyProject } from '../ProjectRows.tsx';

export function agentPlaceText(
  target: { workspace: string; project?: string },
  workspaces: readonly Workspace[],
  onDuty: boolean,
): string {
  const workspace = workspaces.find(item => item.path === target.workspace);
  if (!workspace) {
    const base = `${directoryLabel(target.workspace)}（${removedWorkspaceLabel}）`;
    return !onDuty && target.project ? `${base} · ${projectName(target.project)}` : base;
  }
  if (onDuty) return workspace.name;
  const project = target.project || onlyProject(workspace);
  return project ? `${workspace.name} · ${projectName(project)}` : workspace.name;
}

function defaultProject(workspace: Workspace | undefined, onDuty: boolean): string | undefined {
  return onDuty || !workspace ? undefined : projectsIn(workspace)[0]?.key;
}

function workspaceOptionLabel(workspace: Workspace): string {
  const list = projectsIn(workspace);
  if (list.length === 1) return `${workspace.name}（${list[0]!.name}）`;
  if (list.length > 1) return `${workspace.name}（${list.length} 个项目）`;
  return `${workspace.name}（未绑定项目）`;
}

export function useAgentPlace(
  workspaces: readonly Workspace[],
  onDuty: boolean,
  initial?: { workspace: string; project?: string },
) {
  const enabled = workspaces.filter(item => !item.disabled);
  const initWorkspacePath = initial?.workspace ?? enabled[0]?.path ?? '';
  const initWorkspace = workspaces.find(item => item.path === initWorkspacePath);
  const initProject = onDuty ? undefined : initial?.project ?? defaultProject(initWorkspace, false);

  const [workspace, setWorkspace] = useState(initWorkspacePath);
  const [project, setProject] = useState<string | undefined>(initProject);

  const selectedWorkspace = workspaces.find(item => item.path === workspace);
  const selectedProjects = selectedWorkspace ? projectsIn(selectedWorkspace) : [];

  const currentProject = onDuty
    ? undefined
    : selectedProjects.length === 1
      ? selectedProjects[0]!.key
      : selectedProjects.length > 1
        ? (selectedProjects.some(item => item.key === project) ? project : selectedProjects[0]!.key)
        : (selectedWorkspace ? undefined : initial?.project);

  const missing = initial && !enabled.some(item => item.path === initial.workspace)
    ? {
      path: initial.workspace,
      label: selectedWorkspace
        ? `${selectedWorkspace.name}（已停用）`
        : `${directoryLabel(initial.workspace)}（${removedWorkspaceLabel}）`,
    }
    : undefined;

  function selectWorkspace(nextPath: string): string | undefined {
    const nextWs = workspaces.find(item => item.path === nextPath);
    const nextProject = defaultProject(nextWs, onDuty);
    setWorkspace(nextPath);
    setProject(nextProject);
    return nextProject;
  }

  return {
    workspace,
    currentProject,
    enabled,
    selectedProjects,
    missing,
    selectWorkspace,
    selectProject: setProject,
  };
}

export function AgentPlaceFields({
  onDuty,
  workspace,
  currentProject,
  enabled,
  selectedProjects,
  missing,
  onWorkspace,
  onProject,
}: {
  onDuty: boolean;
  workspace: string;
  currentProject?: string;
  enabled: readonly Workspace[];
  selectedProjects: readonly { key: string; name: string }[];
  missing?: { path: string; label: string };
  onWorkspace: (path: string) => void;
  onProject: (key: string) => void;
}) {
  return <>
    {enabled.length || missing ? <Field label="在哪个工作空间">
      <select className="pf-inline-select" aria-label="在哪个工作空间" value={workspace}
        onChange={event => onWorkspace(event.target.value)}>
        {missing && <option value={missing.path}>{missing.label}</option>}
        {enabled.map(item => <option key={item.path} value={item.path}>{workspaceOptionLabel(item)}</option>)}
      </select>
    </Field> : <Field label="在哪个工作空间" hint="暂无可用的工作空间，请先在「设置 › 工作空间」中登记。">{null}</Field>}
    {!onDuty && selectedProjects.length > 1 && <Field label="在哪个项目">
      <select className="pf-inline-select" aria-label="在哪个项目" value={currentProject ?? ''}
        onChange={event => onProject(event.target.value)}>
        {selectedProjects.map(item => <option key={item.key} value={item.key}>{item.name}</option>)}
      </select>
    </Field>}
  </>;
}
