// The AIHub 大盘's pure parts (design v2, polyforge#286 dev.30): its sub-pages, the lens it opens on, the numbers it
// cannot have yet and when they come, and how a page of rows is counted, sorted and grouped. No React, no request.
import type { AttentionReason, DashboardLens, DashboardStatus, Row } from '@polyforge/shared';

/** The sub-pages dev.30 shows (v2 §18-Q1: only those with data; 模型与 harness, 用量, 操作记录 come with v0.4). */
export const dashboardTabs = [
  { id: 'overview', label: '运行态势' }, { id: 'active', label: '执行' }, { id: 'pools', label: '执行池' }, { id: 'projects', label: '项目' },
] as const;
export type DashboardTab = typeof dashboardTabs[number]['id'];
export const isDashboardTab = (value: unknown): value is DashboardTab => dashboardTabs.some(tab => tab.id === value);

export const lensLabels: Readonly<Record<DashboardLens, string>> = { ops: '运维视角', mine: '只看我的' };
export const isDashboardLens = (value: unknown): value is DashboardLens => value === 'ops' || value === 'mine';

/**
 * The lens the page shows (v2 §3, §18-Q3): the one the owner picked last, else 运维视角 for an AIHub admin and 只看我的
 * for anyone else; undefined while it is not known yet whether the key is an admin's.
 */
export function shownLens(saved: DashboardLens | undefined, admin: boolean | undefined): DashboardLens | undefined {
  return saved ?? (admin === undefined ? undefined : admin ? 'ops' : 'mine');
}

/** The statuses 执行 lists, in its order, with their tab labels. */
export const activeStatuses: readonly { id: DashboardStatus; label: string }[] = [
  { id: 'running', label: '运行中' }, { id: 'paused', label: '暂停' }, { id: 'blocked', label: '受阻' }, { id: 'queued', label: '排队（可执行）' },
];
export const isDashboardStatus = (value: unknown): value is DashboardStatus => activeStatuses.some(status => status.id === value);

/** A number the dashboard will have from a later release: which one, and the one-line reason it has none now (v2 §4). */
export type Later = { since: string; why: string };
export const later = {
  slots: { since: 'dev.31', why: '总槽位与已用槽位要心跳 live' },
  throughput: { since: 'v0.4 M1', why: '现有工单列表按创建时间排序，算不准近 1 小时完成数' },
  successRate: { since: 'v0.4 M1', why: '要派发记录' },
  fleetAwaiting: { since: 'dev.31', why: '他机的待答要心跳 live' },
  tokens: { since: 'v0.4 M1', why: '要派发记录' },
  cost: { since: 'v0.4 M1', why: '要派发记录与价格表' },
  stuck: { since: 'v0.4 M1', why: '要各步骤的历史耗时' },
  failed: { since: 'v0.4 M1', why: '要派发记录' },
  throttled: { since: 'dev.31', why: '要心跳 live' },
} as const satisfies Record<string, Later>;
export const laterText = ({ since, why }: Later) => `${since} 起提供 · ${why}`;

/** A count as the page writes it: — when it could not be read (or is not known), 200+ when its read stopped at 200. */
export function countText(value: number | null | undefined, capped = false) {
  if (value === null || value === undefined) return '—';
  return capped ? `${value}+` : String(value);
}

/** A span of time in seconds, coarse: 45 秒, 39 分钟, 2 小时 34 分, 3 天 2 小时. */
export function spanText(seconds: number) {
  const total = Math.max(0, Math.floor(seconds));
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时 ${minutes % 60} 分`;
  return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
}

const clock = new Intl.DateTimeFormat('zh-CN', { timeStyle: 'medium' });
/** A moment's clock time, 14:03:45. */
export const timeText = (at: number | string) => clock.format(new Date(at));

/** How long since `at` (an ISO time), or undefined without one. */
export function sinceText(at: string | undefined, now: number) {
  const time = at ? Date.parse(at) : NaN;
  return Number.isFinite(time) ? spanText((now - time) / 1000) : undefined;
}

/** 执行 marks a current step that has run longer than this many minutes (v2 §18-Q4: fixed until v0.4 M1's per-step baseline). */
export const stepOverdueMinutes = 60;

/** Since when a row's current step runs, when known: the heartbeat's (`live`) or this host's own job's (`local`). */
export const stepStartOf = (row: Pick<Row, 'live' | 'local'>) => row.live?.stepStartedAt ?? row.local?.stepStartedAt;

/** Whether the current step has run longer than stepOverdueMinutes at `now`; exactly that long is not yet. */
export function stepOverdue(row: Pick<Row, 'live' | 'local'>, now: number): boolean {
  const start = Date.parse(stepStartOf(row) ?? '');
  return Number.isFinite(start) && now - start > stepOverdueMinutes * 60_000;
}

/** 需要关注's reasons, as tags (the host already ordered them: 本机待答 > 持有机器失联 > 受阻 > 暂停). */
export const reasonLabels: Readonly<Record<AttentionReason, string>> = {
  awaiting: '本机待答', stale: '持有机器已失联', blocked: '受阻', paused: '暂停',
};

/** A work item's number within its project (`polyforge#286` → `#286`). */
export const itemNumber = (row: Pick<Row, 'slug' | 'project'>) =>
  row.slug.startsWith(`${row.project}#`) ? row.slug.slice(row.project.length) : row.slug;
export const itemTitle = (row: Pick<Row, 'goal' | 'slug'>) => row.goal || row.slug;

/** Where a row runs: 本机 for this host's own engine, else the machine that holds it. */
export const machineLabel = (row: Pick<Row, 'local' | 'machine'>) => row.local ? '本机' : row.machine;

/**
 * One page of 执行 in the order v2 §5 gives it for dev.30: running, paused and blocked work items that have run the
 * longest first, queued ones that have waited the longest first (by updated_at, approximate). Within the page only: the
 * pages themselves keep the AIHub's order.
 */
export function sortPage(rows: readonly Row[], status: DashboardStatus): Row[] {
  const at = (row: Row) => {
    const time = Date.parse((status === 'queued' ? row.updatedAt : row.startedAt) ?? '');
    return Number.isFinite(time) ? time : Infinity;
  };
  return rows.map((row, index) => ({ row, index })).sort((a, b) => at(a.row) - at(b.row) || a.index - b.index).map(({ row }) => row);
}

export const groupings = [
  { id: 'none', label: '不分组' }, { id: 'project', label: '项目' }, { id: 'bundle', label: '工作流' }, { id: 'machine', label: '机器' },
] as const;
export type Grouping = typeof groupings[number]['id'];
export const isGrouping = (value: unknown): value is Grouping => groupings.some(group => group.id === value);

/** The rows of a page in groups (in the order each group first appears); one unnamed group when not grouping. */
export function groupPage(rows: readonly Row[], by: Grouping): { key: string; label: string; rows: Row[] }[] {
  if (by === 'none') return [{ key: '', label: '', rows: [...rows] }];
  const groups = new Map<string, { key: string; label: string; rows: Row[] }>();
  for (const row of rows) {
    const name = by === 'project' ? row.project : by === 'bundle' ? row.bundle : machineLabel(row);
    const key = name ?? '';
    const label = `${groupings.find(group => group.id === by)!.label}：${name ?? (by === 'machine' ? '未认领' : '无')}`;
    const group = groups.get(key) ?? { key, label, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** 执行's 「仅看」 tags: the work items stale machines hold (an admin's), or one machine's. Both narrow the shown page. */
export type ActiveTag = { kind: 'stale' } | { kind: 'machine'; machine: string };
export function tagged(rows: readonly Row[], tag: ActiveTag | undefined, stale: { machines: string[]; items: string[] } | undefined) {
  if (!tag) return [...rows];
  if (tag.kind === 'machine') return rows.filter(row => row.machine === tag.machine);
  return rows.filter(row => (row.machine !== undefined && stale?.machines.includes(row.machine)) || stale?.items.includes(row.id));
}

/** 「第 26–50 条，共 112 条」; without a known total only the range. */
export function rangeText(page: number, shown: number, perPage: number, total?: string) {
  if (!shown) return total === undefined ? '' : `共 ${total} 条`;
  const first = page * perPage + 1;
  return `第 ${first}–${first + shown - 1} 条${total === undefined ? '' : `，共 ${total} 条`}`;
}
