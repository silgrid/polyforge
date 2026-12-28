import { isAbsolute } from 'node:path';
import { hubNamePattern, projectNamePattern } from '@polyforge/contract';
import { PfError } from '@polyforge/kernel';
import type { Pair, WorkspaceScope } from './workspace-index.ts';

const controls = /[\x00-\x1f\x7f-\x9f]/;
export { hubNamePattern as profileName, projectNamePattern as projectName };
export { isProfile, isProject } from '@polyforge/hub';
export const scopeUnavailable = '无法读取工作空间的 AIHub 配置。';
export const noPairs = '工作空间未配置 AIHub · 项目。';
export const cellOutOfScope = '该 AIHub 不属于此工作空间。';
export const pairOutOfScope = '该 AIHub · 项目不属于此工作空间。';

export type Cell = Readonly<{ profile: string; cwd: string; projects: readonly string[] }>;

export function workspaceParam(value: unknown): string | undefined {
  if (value === null || value === undefined) return;
  if (typeof value !== 'string' || value.length > 4096 || !isAbsolute(value) || controls.test(value)) throw new PfError('HTTP-400', '工作空间路径无效。');
  return value;
}

export function scopePairs(scope: WorkspaceScope, workspace: string | undefined): Promise<Pair[] | undefined> {
  return scope.pairs(workspace);
}

export function cellsOf(pairs: readonly Pair[]): Cell[] {
  const cells = new Map<string, { profile: string; cwd: string; projects: string[] }>();
  for (const { workspace, profile, project } of pairs) {
    const cell = cells.get(profile) ?? { profile, cwd: workspace, projects: [] };
    if (!cell.projects.includes(project)) cell.projects.push(project);
    cells.set(profile, cell);
  }
  return [...cells.values()];
}

export async function mapLimited<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  }));
  return results;
}
