// 重建环境 as the page reads it: GET /api/host/rebuild?workspace=<path> (workstation/service/env-rebuild.ts: the list of
// what the workspace's repositories declare, judged against this host, and the running or last rebuild) and POST
// {action:'run', workspace, plan, skip} / {action:'cancel'}. The shapes are that route's answers, kept in step by the
// tests on each side (service test/env-rebuild.test.ts, client test/rebuild-client.test.ts and rebuild.spec.ts).
import { hostJson } from '../host-login.ts';
import { object } from '../../shared/wire.ts';
import { healthRunOf } from '../settings/health-client.ts';
import type { HealthRun } from '../settings/health-client.ts';

export const rebuildPath = '/api/host/rebuild';

export type RebuildGroup = 'clone' | 'packages' | 'tools' | 'setup' | 'images' | 'harnesses' | 'skills' | 'pi' | 'manual';
export type ItemState = 'present' | 'missing' | 'different' | 'manual' | 'check';
export type RebuildItem = {
  id: string; group: RebuildGroup; label: string; state: ItemState; repos: string[]; detail?: string; command?: string; old?: string;
};
export type ResultState = 'pending' | 'running' | 'done' | 'skipped' | 'failed' | 'cancelled';
export type RebuildResult = { id: string; label: string; group: RebuildGroup; state: ResultState; message?: string };
export type RebuildJob = {
  id: string; workspace: string; state: 'running' | 'done' | 'failed' | 'cancelled'; startedAt: string; elapsedMs: number;
  results: RebuildResult[]; log: string[]; cloned: string[]; health?: HealthRun; healthError?: string;
};
export type RebuildRepo = { name: string; declared: boolean; tools: boolean; error?: string };
export type RebuildView = {
  workspace: string; repos: RebuildRepo[]; items: RebuildItem[]; credentials: { name: string; purpose: string; repos: string[] }[];
  plan: string; projectsError?: string; snapshot?: { package: string; takenAt?: string }; job?: RebuildJob;
};

/** The groups in the run's order, with the page's titles. */
export const rebuildGroups: [RebuildGroup, string][] = [
  ['clone', '项目仓库'], ['packages', '系统软件包'], ['tools', '工具链'], ['setup', '准备命令'], ['images', '容器镜像'],
  ['harnesses', 'Harness'], ['skills', 'Skill'], ['pi', 'Pi 包'], ['manual', '要手工完成的'],
];
export const itemStateText: Record<ItemState, string> = {
  present: '已有，跳过', missing: '要装', different: '版本不同', manual: '不能自动', check: '执行时检查',
};
export const resultStateText: Record<ResultState, string> = {
  pending: '等待', running: '进行中', done: '完成', skipped: '跳过', failed: '失败', cancelled: '已取消',
};
/** Whether the run would do something for an item: what the page lets the owner tick. */
export const runnable = (item: RebuildItem) => item.state === 'missing' || item.state === 'different' || item.state === 'check';

const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const groups = new Set(rebuildGroups.map(([id]) => id));
const itemStates = new Set(Object.keys(itemStateText));
const resultStates = new Set(Object.keys(resultStateText));
const jobStates = new Set(['running', 'done', 'failed', 'cancelled']);
const strings = (value: unknown) => Array.isArray(value) ? value.filter(text) : [];
const optional = (doc: Record<string, unknown>, ...keys: string[]) =>
  Object.fromEntries(keys.flatMap(key => text(doc[key]) ? [[key, doc[key]]] : []));
const invalid = () => new Error('主机返回了无效的重建清单。');

function jobOf(value: unknown): RebuildJob | undefined {
  const job = object(value);
  if (!job) return;
  if (!text(job.id) || !text(job.workspace) || !jobStates.has(job.state as string) || !text(job.startedAt) ||
      typeof job.elapsedMs !== 'number' || !Array.isArray(job.results)) throw invalid();
  const results = job.results.flatMap(item => {
    const row = object(item);
    return row && text(row.id) && text(row.label) && groups.has(row.group as RebuildGroup) && resultStates.has(row.state as string)
      ? [{ id: row.id, label: row.label, group: row.group as RebuildGroup, state: row.state as ResultState, ...optional(row, 'message') }] : [];
  });
  let health: HealthRun | undefined;
  try { health = job.health === undefined ? undefined : healthRunOf({ run: job.health }); } catch { health = undefined; }
  return { id: job.id, workspace: job.workspace, state: job.state as RebuildJob['state'], startedAt: job.startedAt, elapsedMs: job.elapsedMs,
    results, log: strings(job.log), cloned: strings(job.cloned), ...(health ? { health } : {}), ...optional(job, 'healthError') };
}

/** The route's answer, field by field; throws when it is not one. */
export function rebuildOf(value: unknown): RebuildView {
  const doc = object(value);
  if (!doc || !text(doc.workspace) || !Array.isArray(doc.repos) || !Array.isArray(doc.items) || !Array.isArray(doc.credentials) ||
      !text(doc.plan)) throw invalid();
  const repos = doc.repos.flatMap(item => {
    const row = object(item);
    return row && text(row.name) && typeof row.declared === 'boolean' && typeof row.tools === 'boolean'
      ? [{ name: row.name, declared: row.declared, tools: row.tools, ...optional(row, 'error') }] : [];
  });
  const items = doc.items.flatMap(item => {
    const row = object(item);
    return row && text(row.id) && groups.has(row.group as RebuildGroup) && text(row.label) && itemStates.has(row.state as string)
      ? [{ id: row.id, group: row.group as RebuildGroup, label: row.label, state: row.state as ItemState, repos: strings(row.repos),
        ...optional(row, 'detail', 'command', 'old') }] : [];
  });
  const credentials = doc.credentials.flatMap(item => {
    const row = object(item);
    return row && text(row.name) && text(row.purpose) ? [{ name: row.name, purpose: row.purpose, repos: strings(row.repos) }] : [];
  });
  const snapshot = object(doc.snapshot);
  const job = jobOf(doc.job);
  return { workspace: doc.workspace, repos, items, credentials, plan: doc.plan, ...optional(doc, 'projectsError'),
    ...(snapshot && text(snapshot.package) ? { snapshot: { package: snapshot.package, ...optional(snapshot, 'takenAt') } } : {}),
    ...(job ? { job } : {}) };
}

export async function rebuildRead(workspace: string, signal?: AbortSignal): Promise<RebuildView> {
  return rebuildOf(await hostJson(`${rebuildPath}?workspace=${encodeURIComponent(workspace)}`, { signal }));
}

export async function rebuildRun(workspace: string, plan: string, skip: string[]): Promise<RebuildView> {
  return rebuildOf(await hostJson(rebuildPath, { method: 'POST', body: { action: 'run', workspace, plan, skip } }));
}

/** Stops the running rebuild; its job once stopped. */
export async function rebuildCancel(): Promise<RebuildJob | undefined> {
  return jobOf((await hostJson(rebuildPath, { method: 'POST', body: { action: 'cancel' } })).job);
}
