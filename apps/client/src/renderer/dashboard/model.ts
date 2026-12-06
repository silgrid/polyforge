// The AIHub 大盘's pure parts (design v2, polyforge#286 dev.30): its sub-pages, the lens it opens on, the numbers it
// cannot have yet and when they come, and how a page of rows is counted, sorted and grouped. No React, no request.
import type { AttentionReason, DashboardLens, DashboardLiveJob, DashboardStatus, Row, RowLive } from '@polyforge/shared';

/**
 * The sub-pages shown (v2 §18-Q1: only those with data): dev.30's four, and 模型与 harness from dev.31 (its 现在在跑, from
 * the live view); 用量 and 操作记录 come with v0.4.
 */
export const dashboardTabs = [
  { id: 'overview', label: '运行态势' }, { id: 'active', label: '执行' }, { id: 'pools', label: '执行池' }, { id: 'projects', label: '项目' },
  { id: 'models', label: '模型与 harness' },
] as const;
export type DashboardTab = typeof dashboardTabs[number]['id'];
/** A phone's two (polyforge#318): 运行态势, and 执行 as 我的工单 — the page reads 只看我的 there. */
export const phoneTabs: readonly { id: DashboardTab; label: string }[] = [{ id: 'overview', label: '运行态势' }, { id: 'active', label: '我的工单' }];
export const isDashboardTab = (value: unknown): value is DashboardTab => dashboardTabs.some(tab => tab.id === value);

export const lensLabels: Readonly<Record<DashboardLens, string>> = { ops: '运维视角', mine: '只看我的' };
/** What a lens shows, as its button's description (R7: no banner under the bar). */
export const lensHints: Readonly<Partial<Record<DashboardLens, string>>> = { mine: '我提的、指派给我的、在我的机器上跑的。' };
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
  throughput: { since: 'v0.4 M1', why: '现有工单列表按创建时间排序，算不准近 1 小时完成数' },
  successRate: { since: 'v0.4 M1', why: '要派发记录' },
  tokens: { since: 'v0.4 M1', why: '要派发记录' },
  cost: { since: 'v0.4 M1', why: '要派发记录与价格表' },
  stuck: { since: 'v0.4 M1', why: '要各步骤的历史耗时' },
  failed: { since: 'v0.4 M1', why: '要派发记录' },
} as const satisfies Record<string, Later>;
export const laterText = ({ since, why }: Later) => `${since} 起提供 · ${why}`;
/**
 * The numbers of a block the dashboard does not have yet, as one small line under it (owner 12-06, replacing design v2
 * B4's dashed cells): 「v0.4 M1 起提供：A、B」, a release after another in the order first named; `reasons`, one line each,
 * for the line's title.
 */
export function laterLine(entries: readonly (readonly [string, Later])[]) {
  const releases = new Map<string, string[]>();
  for (const [name, { since }] of entries) releases.set(since, [...releases.get(since) ?? [], name]);
  return {
    text: [...releases].map(([since, names]) => `${since} 起提供：${names.join('、')}`).join('；'),
    reasons: entries.map(([name, { why }]) => `${name}：${why}`).join('\n'),
  };
}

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

/** Since when a row's current step runs, when known: its host's live summary ('' there = unknown). */
export const stepStartOf = (row: Pick<Row, 'live'>) => row.live?.stepStartedAt || undefined;

/** Whether the current step has run longer than stepOverdueMinutes at `now`; exactly that long is not yet. */
export function stepOverdue(row: Pick<Row, 'live'>, now: number): boolean {
  const start = Date.parse(stepStartOf(row) ?? '');
  return Number.isFinite(start) && now - start > stepOverdueMinutes * 60_000;
}

/** 需要关注's reasons, as tags (the host already ordered them: 本机待答 > 持有机器失联 > 受阻 > 限流中 > 他机待答 > 暂停). */
export const reasonLabels: Readonly<Record<AttentionReason, string>> = {
  awaiting: '本机待答', stale: '持有机器已失联', blocked: '受阻', throttled: '限流中', awaitingElsewhere: '他机待答', paused: '暂停',
};

const harnessNames: Readonly<Record<string, string>> = { pi: 'Pi', claude: 'Claude Code' };
/** A live face's harness and model, `Claude Code · claude-opus-5-5`; the harness alone runs its default model. */
export function modelText(live: Pick<RowLive, 'harness' | 'model'> | undefined): string | undefined {
  if (!live?.harness && !live?.model) return;
  const harness = live.harness ? harnessNames[live.harness] ?? live.harness : '';
  return live.model ? [harness, live.model].filter(Boolean).join(' · ') : `${harness} · 默认模型`;
}

/** 模型与 harness's 现在在跑: one row per harness and model with its jobs, rate-limited and waiting ones; the most jobs first. */
export function byModel(jobs: readonly DashboardLiveJob[]): { model: string; running: number; throttled: number; awaiting: number }[] {
  const rows = new Map<string, { model: string; running: number; throttled: number; awaiting: number }>();
  for (const job of jobs) {
    const model = modelText(job) ?? '未上报';
    const row = rows.get(model) ?? { model, running: 0, throttled: 0, awaiting: 0 };
    row.running++;
    if (job.throttled) row.throttled++;
    if (job.question !== undefined) row.awaiting++;
    rows.set(model, row);
  }
  return [...rows.values()].sort((a, b) => b.running - a.running || a.model.localeCompare(b.model));
}

/** The step a live face names, with its round past the first: `构建（第 2 轮）`. */
export const stepText = (live: Pick<RowLive, 'step' | 'round'>, label: (step: string) => string) =>
  live.step ? live.round > 1 ? `${label(live.step)}（第 ${live.round} 轮）` : label(live.step) : undefined;

/** Why a running row has no live face: its machine's version sends none (the version, when known). */
export const unreportedText = (row: Pick<Row, 'unreported'>) =>
  row.unreported ? `该机器版本不上报${row.unreported.version ? `（${row.unreported.version}）` : ''}` : undefined;

/** Why no running row has a live face: the AIHub predates the live view. */
export const liveUnsupportedText = '此 AIHub 版本不提供实时数据：步骤、模型、待答与限流要 AIHub 升级后才有';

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
  { id: 'step', label: '步骤' }, { id: 'harness', label: 'harness' }, { id: 'model', label: '模型' },
] as const;
/** The groupings only running rows have (their live face's): the other statuses group by project, workflow or machine. */
export const liveGroupings: readonly Grouping[] = ['step', 'harness', 'model'];
export type Grouping = typeof groupings[number]['id'];
export const isGrouping = (value: unknown): value is Grouping => groupings.some(group => group.id === value);

/** What a row is grouped and filtered by, for one grouping: undefined when it has none (no live face, no lane, …). */
export function groupValue(row: Row, by: Exclude<Grouping, 'none'>, label: (step: string) => string = step => step): string | undefined {
  switch (by) {
    case 'project': return row.project;
    case 'bundle': return row.bundle;
    case 'machine': return machineLabel(row);
    case 'step': return row.live?.step ? label(row.live.step) : undefined;
    case 'harness': return row.live?.harness ? harnessNames[row.live.harness] ?? row.live.harness : undefined;
    case 'model': return modelText(row.live);
  }
}

/** The rows in groups (in the order each group first appears); one unnamed group when not grouping. */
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

/**
 * 执行's 「仅看」 tags: the work items stale machines hold (an admin's), one machine's, the rate-limited ones and the ones
 * waiting for an answer (this host's or another's; dev.31's live faces). Each narrows the rows shown.
 */
export type ActiveTag = { kind: 'stale' } | { kind: 'machine'; machine: string } | { kind: 'throttled' } | { kind: 'awaiting' };
export function tagged(rows: readonly Row[], tag: ActiveTag | undefined, stale: { machines: string[]; items: string[] } | undefined) {
  if (!tag) return [...rows];
  if (tag.kind === 'machine') return rows.filter(row => row.machine === tag.machine);
  if (tag.kind === 'throttled') return rows.filter(row => row.live?.throttled);
  if (tag.kind === 'awaiting') return rows.filter(row => row.local?.awaiting || row.live?.question !== undefined);
  return rows.filter(row => (row.machine !== undefined && stale?.machines.includes(row.machine)) || stale?.items.includes(row.id));
}

/** 执行's filters of running rows by their live faces and machine (dev.31): each one a value groupValue answers. */
export type LiveFilter = Partial<Record<'step' | 'harness' | 'model' | 'machine', string>>;
export function filtered(rows: readonly Row[], filter: LiveFilter, label?: (step: string) => string): Row[] {
  const keys = Object.entries(filter).filter((entry): entry is [keyof LiveFilter, string] => Boolean(entry[1]));
  return rows.filter(row => keys.every(([key, value]) => groupValue(row, key, label) === value));
}

/** 「第 26–50 条，共 112 条」; without a known total only the range. */
export function rangeText(page: number, shown: number, perPage: number, total?: string) {
  if (!shown) return total === undefined ? '' : `共 ${total} 条`;
  const first = page * perPage + 1;
  return `第 ${first}–${first + shown - 1} 条${total === undefined ? '' : `，共 ${total} 条`}`;
}
