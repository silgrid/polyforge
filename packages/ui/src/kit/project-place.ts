import { useRef } from 'react';
import { takenProjects } from '@polyforge/contract';
import type { BindingResult, WorkspaceBinding, WorkspaceIndex } from '@polyforge/contract';
import { toast } from './ui/toast.tsx';

/** The host's refusal of a binding, in one line. */
function refusal(result: Exclude<BindingResult, { kind: 'saved' }>): string {
  if (result.kind === 'invalid') {
    return `以下项目无法通过该 AIHub 读取，未做更改：${result.projects.filter(item => !item.ok).map(item => item.name).join('、') || '未知'}`;
  }
  if (result.code === 'CORE-409') return '配置已变，请刷新后重试。';
  return result.error || '保存被拒绝。';
}

/** The directory of the workspace holding a project of AIHub `profile`: one at most. */
export const placeOf = (index: WorkspaceIndex | undefined, profile: string, project: string) =>
  index && takenProjects(index, profile).get(project)?.path;

/** Why the projects of AIHub `profile` cannot be moved now, or undefined. */
export function placeProblem(index: WorkspaceIndex | undefined, profile: string) {
  if (!index) return;
  if (index.unavailable) return '无法读取 AIHub 配置，暂不能改工作空间。';
  return index.cells.find(cell => cell.profile === profile)?.unreadable && '无法读取此 AIHub 的配置，暂不能改工作空间。';
}

/** Moves a project to the workspace at `to`, or out of its workspace (''). */
export type MoveProject = (profile: string, project: string, to: string) => Promise<void>;

/**
 * One move at a time: each is written against the bindings and version of the index shown, so the next waits for the
 * index read again after the one before.
 */
export function useMoveProject({ workspaces, onBindWorkspace }: {
  workspaces?: WorkspaceIndex; onBindWorkspace?: (input: WorkspaceBinding) => Promise<BindingResult>;
}): MoveProject {
  const shown = useRef(workspaces);
  shown.current = workspaces;
  const turn = useRef(Promise.resolve());
  async function move(profile: string, project: string, to: string) {
    const index = shown.current;
    const from = placeOf(index, profile, project);
    const path = to || from;
    if (!index || !onBindWorkspace || !path) throw new Error('当前连接不支持修改工作空间。');
    if (from === to) return;
    const version = () => shown.current?.cells.find(cell => cell.profile === profile)?.configHash ?? null;
    const written = version();
    const bound = index.workspaces.find(row => row.path === path)?.bindings.find(row => row.profile === profile)?.projects ?? [];
    const result = await onBindWorkspace({ path, profile, projects: to ? [...bound, project] : bound.filter(name => name !== project),
      expectHash: written, ...(to && from ? { release: [from] } : {}) });
    if (result.kind !== 'saved') throw new Error(refusal(result));
    if (result.init?.ok === false) toast(`已保存，但工作空间说明没有写成：${result.init.error} 可在该工作空间的「维护」里重建。`, { tone: 'error', durationMs: 8000 });
    for (let waits = 60; version() === written && waits > 0; waits--) await new Promise(resolve => setTimeout(resolve, 50));
  }
  return (...input) => {
    const run = turn.current.then(() => move(...input));
    turn.current = run.catch(() => {});
    return run;
  };
}
