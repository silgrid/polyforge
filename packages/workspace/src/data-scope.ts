import { isAbsolute } from 'node:path';
import { cellNamePattern, projectNamePattern } from '../../contract/src/index.ts';
import { HttpError } from '../../../apps/workstation/service/http.ts';
import type { Pair, WorkspaceScope } from './workspace-index.ts';

// The (workspace, Cell, project) scope the data routes (memory, work items,
// team messages) read from. Every pf call they make names its Cell with an
// explicit --profile and runs in a workspace directory of that Cell.

const controls = /[\x00-\x1f\x7f-\x9f]/;
export { cellNamePattern as profileName, projectNamePattern as projectName } from '../../contract/src/index.ts';
export const scopeUnavailable = '无法读取工作空间的 AIHub 配置。';
export const noPairs = '工作空间未配置 AIHub · 项目。';
export const cellOutOfScope = '该 AIHub 不属于此工作空间。';
export const pairOutOfScope = '该 AIHub · 项目不属于此工作空间。';

/** One Cell within a request's scope: the directory its pf calls run in and its projects there. */
export type Cell = Readonly<{ profile: string; cwd: string; projects: readonly string[] }>;

export function isProfile(value: unknown): value is string {
  return typeof value === 'string' && cellNamePattern.test(value);
}

export function isProject(value: unknown): value is string {
  return typeof value === 'string' && projectNamePattern.test(value);
}

function isPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && isAbsolute(value) && !controls.test(value);
}

/** The optional ?workspace= of a data route: an absolute path, else 400. */
export function workspaceParam(value: unknown): string | undefined {
  if (value === null || value === undefined) return;
  if (!isPath(value)) throw new HttpError(400, '工作空间路径无效。');
  return value;
}

/**
 * The pairs a request may read: one workspace's, or every registered workspace's.
 * undefined when pf cannot be read; an unregistered workspace is the scope's own error.
 */
export async function scopePairs(scope: WorkspaceScope, workspace: string | undefined): Promise<Pair[] | undefined> {
  const pairs = await scope.pairs(workspace);
  if (!Array.isArray(pairs)) return;
  const seen = new Set<string>();
  return pairs.filter(pair => {
    const key = JSON.stringify([pair?.workspace, pair?.profile, pair?.project]);
    if (!isPath(pair?.workspace) || !isProfile(pair.profile) || !isProject(pair.project) || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(({ workspace, profile, project }) => ({ workspace, profile, project }));
}

/** The pairs grouped by Cell, in first-seen order; a Cell's pf calls run in its first workspace. */
export function cellsOf(pairs: readonly Pair[]): Cell[] {
  const cells = new Map<string, { profile: string; cwd: string; projects: string[] }>();
  for (const { workspace, profile, project } of pairs) {
    const cell = cells.get(profile) ?? { profile, cwd: workspace, projects: [] };
    if (!cell.projects.includes(project)) cell.projects.push(project);
    cells.set(profile, cell);
  }
  return [...cells.values()];
}

/** Runs work over items with at most limit in flight, keeping the input order of the results. */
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
