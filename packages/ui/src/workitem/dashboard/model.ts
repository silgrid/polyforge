// The AIHub 大盘's pure parts: no React, no request.
import type { AttentionReason, DashboardLens, DashboardLiveJob, DashboardStatus, Row, RowLive } from '@polyforge/contract';
import { harnessFacts, isCandidateHarness, workflowLabel } from '@polyforge/contract';
import { formatDuration } from '../../kit/format.ts';

/** Only the sub-pages with data; 用量 and 操作记录 are to come. */
export const dashboardTabs = [
  { id: 'overview', label: '运行态势' }, { id: 'active', label: '执行' }, { id: 'pools', label: '执行池' }, { id: 'projects', label: '项目' },
  { id: 'models', label: '模型与 harness' },
] as const;
/** A phone's 执行 is 我的工单: the page reads 只看我的 there. */
export const phoneTabs: readonly { id: (typeof dashboardTabs)[number]['id']; label: string }[] =
  [{ id: 'overview', label: '运行态势' }, { id: 'active', label: '我的工单' }];

export const lensLabels: Readonly<Record<DashboardLens, string>> = { ops: '运维视角', mine: '只看我的' };
export const lensHints: Readonly<Partial<Record<DashboardLens, string>>> = { mine: '我提的、指派给我的、在我的机器上跑的。' };

/** undefined while it is not known yet whether the key is an admin's. */
export function shownLens(saved: DashboardLens | undefined, admin: boolean | undefined): DashboardLens | undefined {
  return saved ?? (admin === undefined ? undefined : admin ? 'ops' : 'mine');
}

export const activeStatuses: readonly { id: DashboardStatus; label: string }[] = [
  { id: 'running', label: '运行中' }, { id: 'paused', label: '暂停' }, { id: 'parked', label: '搁置' }, { id: 'ready', label: '就绪（可执行）' },
];
export const isDashboardStatus = (value: unknown): value is DashboardStatus => activeStatuses.some(status => status.id === value);

/** A number the dashboard will have from a later release: which one, and why it has none now. */
export type Later = { since: string; why: string };
export const later = {
  throughput: { since: 'v0.4 M1', why: '现有工单列表按创建时间排序，算不准近 1 小时完成数' },
  successRate: { since: 'v0.4 M1', why: '要派发记录' },
  tokens: { since: 'v0.4 M1', why: '要派发记录' },
  cost: { since: 'v0.4 M1', why: '要派发记录与价格表' },
  stuck: { since: 'v0.4 M1', why: '要各步骤的历史耗时' },
  failed: { since: 'v0.4 M1', why: '要派发记录' },
} as const satisfies Record<string, Later>;
export const laterText = ({ since, why }: Later) => `${since} 起提供 · ${why}`;
/** One small line: 「v0.4 M1 起提供：A、B」, a release after another in the order first named; `reasons` is its title. */
export function laterLine(entries: readonly (readonly [string, Later])[]) {
  const releases = new Map<string, string[]>();
  for (const [name, { since }] of entries) releases.set(since, [...releases.get(since) ?? [], name]);
  return {
    text: [...releases].map(([since, names]) => `${since} 起提供：${names.join('、')}`).join('；'),
    reasons: entries.map(([name, { why }]) => `${name}：${why}`).join('\n'),
  };
}

/** — when it could not be read (or is not known), 200+ when its read stopped at 200. */
export function countText(value: number | null | undefined, capped = false) {
  if (value === null || value === undefined) return '—';
  return capped ? `${value}+` : String(value);
}

const clock = new Intl.DateTimeFormat('zh-CN', { timeStyle: 'medium' });
export const timeText = (at: number | string) => clock.format(new Date(at));

export function sinceText(at: string | undefined, now: number) {
  const time = at ? Date.parse(at) : NaN;
  return Number.isFinite(time) ? formatDuration(now - time, true) : undefined;
}

/** Fixed until v0.4 M1 has a per-step baseline. */
export const stepOverdueMinutes = 60;

/** '' in the live summary = unknown. */
export const stepStartOf = (row: Pick<Row, 'live'>) => row.live?.stepStartedAt || undefined;

export function stepOverdue(row: Pick<Row, 'live'>, now: number): boolean {
  const start = Date.parse(stepStartOf(row) ?? '');
  return Number.isFinite(start) && now - start > stepOverdueMinutes * 60_000;
}

/** The host already ordered a row's reasons. */
export const reasonLabels: Readonly<Record<AttentionReason, string>> = {
  stale: '持有机器已失联', parked: '搁置', throttled: '限流中', paused: '暂停',
};

const harnessName = (name: string) => isCandidateHarness(name) ? harnessFacts[name].displayName : name;
/** The harness alone runs its default model. */
export function modelText(live: Pick<RowLive, 'harness' | 'model'> | undefined): string | undefined {
  if (!live?.harness && !live?.model) return;
  const harness = live.harness ? harnessName(live.harness) : '';
  return live.model ? [harness, live.model].filter(Boolean).join(' · ') : `${harness} · 默认模型`;
}

export function byModel(jobs: readonly DashboardLiveJob[]): { model: string; running: number; throttled: number }[] {
  const rows = new Map<string, { model: string; running: number; throttled: number }>();
  for (const job of jobs) {
    const model = modelText(job) ?? '未上报';
    const row = rows.get(model) ?? { model, running: 0, throttled: 0 };
    row.running++;
    if (job.throttled) row.throttled++;
    rows.set(model, row);
  }
  return [...rows.values()].sort((a, b) => b.running - a.running || a.model.localeCompare(b.model));
}

export const stepText = (live: Pick<RowLive, 'step' | 'round'>, label: (step: string) => string) =>
  live.step ? live.round > 1 ? `${label(live.step)}（第 ${live.round} 轮）` : label(live.step) : undefined;

export const unreportedText = (row: Pick<Row, 'unreported'>) =>
  row.unreported ? `该机器版本不上报${row.unreported.version ? `（${row.unreported.version}）` : ''}` : undefined;

export const itemNumber = (row: Pick<Row, 'slug' | 'project'>) =>
  row.slug.startsWith(`${row.project}#`) ? row.slug.slice(row.project.length) : row.slug;
export const itemTitle = (row: Pick<Row, 'goal' | 'slug'>) => row.goal || row.slug;

/** 本机 is this host's own engine. */
export const machineLabel = (row: Pick<Row, 'local' | 'machine'>) => row.local ? '本机' : row.machine;

/**
 * What has run, or waited, the longest first (a queued one's wait by updated_at, approximate). Within the page only: the
 * pages themselves keep the AIHub's order.
 */
export function sortPage(rows: readonly Row[], status: DashboardStatus): Row[] {
  const at = (row: Row) => {
    const time = Date.parse((status === 'ready' ? row.updatedAt : row.startedAt) ?? '');
    return Number.isFinite(time) ? time : Infinity;
  };
  return rows.map((row, index) => ({ row, index })).sort((a, b) => at(a.row) - at(b.row) || a.index - b.index).map(({ row }) => row);
}

export const groupings = [
  { id: 'none', label: '不分组' }, { id: 'project', label: '项目' }, { id: 'bundle', label: '工作流' }, { id: 'machine', label: '机器' },
  { id: 'step', label: '步骤' }, { id: 'harness', label: 'harness' }, { id: 'model', label: '模型' },
] as const;
/** The groupings only running rows have, by their live summary. */
export const liveGroupings: readonly Grouping[] = ['step', 'harness', 'model'];
export type Grouping = (typeof groupings)[number]['id'];

export function groupValue(row: Row, by: Exclude<Grouping, 'none'>, label: (step: string) => string = step => step): string | undefined {
  switch (by) {
    case 'project': return row.project;
    case 'bundle': return workflowLabel(row.bundle);
    case 'machine': return machineLabel(row);
    case 'step': return row.live?.step ? label(row.live.step) : undefined;
    case 'harness': return row.live?.harness ? harnessName(row.live.harness) : undefined;
    case 'model': return modelText(row.live);
  }
}

/** In the order each group first appears; one unnamed group when not grouping. */
export function groupPage(rows: readonly Row[], by: Grouping, stepName?: (step: string) => string): { key: string; label: string; rows: Row[] }[] {
  if (by === 'none') return [{ key: '', label: '', rows: [...rows] }];
  const groups = new Map<string, { key: string; label: string; rows: Row[] }>();
  for (const row of rows) {
    const name = groupValue(row, by, stepName);
    const key = name ?? '';
    const label = `${groupings.find(group => group.id === by)!.label}：${name ?? (by === 'machine' ? '未认领' : liveGroupings.includes(by) ? '未上报' : '无')}`;
    const group = groups.get(key) ?? { key, label, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export type ActiveTag = { kind: 'stale' } | { kind: 'machine'; machine: string } | { kind: 'throttled' };
export function tagged(rows: readonly Row[], tag: ActiveTag | undefined, stale: { machines: string[]; items: string[] } | undefined) {
  if (!tag) return [...rows];
  if (tag.kind === 'machine') return rows.filter(row => row.machine === tag.machine);
  if (tag.kind === 'throttled') return rows.filter(row => row.live?.throttled);
  return rows.filter(row => (row.machine !== undefined && stale?.machines.includes(row.machine)) || stale?.items.includes(row.id));
}

export type LiveFilter = Partial<Record<'step' | 'harness' | 'model' | 'machine', string>>;
export function filtered(rows: readonly Row[], filter: LiveFilter, label?: (step: string) => string): Row[] {
  const keys = Object.entries(filter).filter((entry): entry is [keyof LiveFilter, string] => Boolean(entry[1]));
  return rows.filter(row => keys.every(([key, value]) => groupValue(row, key, label) === value));
}

export function rangeText(page: number, shown: number, perPage: number, total?: string) {
  if (!shown) return total === undefined ? '' : `共 ${total} 条`;
  const first = page * perPage + 1;
  return `第 ${first}–${first + shown - 1} 条${total === undefined ? '' : `，共 ${total} 条`}`;
}
