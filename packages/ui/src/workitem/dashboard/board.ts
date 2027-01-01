import type { ReactNode } from 'react';
import type {
  AccountQuota,
  AgentRun,
  AgentsReply,
  DashTicket,
  FailReason,
  Harness,
  LinkLetter,
  LinkNode,
  LinksReply,
  QuotaReply,
  RunState,
  RunsReply,
  TaskRun,
  TasksReply,
  TeamReply,
  TicketsReply,
  TicketWork,
  TurnRow,
  TurnsReply,
  UsageReply,
  WorkReply,
} from '@polyforge/contract';
import type { HostError, OpenWorkItem } from '@polyforge/ui/kit/browser';
import type { DashboardRange, DashboardScope, DashboardTab, SettingsPage, SettingsTarget } from '@polyforge/ui/kit/state';
import type { AgentContact } from './AgentsPage.tsx';
import type { TimeBucket } from './charts/buckets.ts';
import { idleDays } from './words.ts';

export type DashboardPage = DashboardTab;
export type { DashboardRange, DashboardScope };

export type PageSpec = {
  id: DashboardPage;
  label: string;
  localOnly?: boolean;
};

export const dashboardPages: readonly PageSpec[] = [
  { id: 'overview', label: '总览' },
  { id: 'tickets', label: '工单' },
  { id: 'tasks', label: '任务', localOnly: true },
  { id: 'agents', label: '智能体', localOnly: true },
  { id: 'links', label: '协作' },
  { id: 'team', label: '团队' },
  { id: 'usage', label: '用量', localOnly: true },
];

export const rangeChoices: readonly { id: DashboardRange; label: string }[] = [
  { id: 'today', label: '今天' },
  { id: '7d', label: '7 天' },
  { id: '30d', label: '30 天' },
];

export const scopeChoices: readonly { id: DashboardScope; label: string }[] = [
  { id: 'mine', label: '我的' },
  { id: 'team', label: '全队' },
];

export const failReasonOrder: readonly FailReason[] = ['rate', 'quota', 'signin', 'timeout', 'other'];

export const failReasonLabels: Readonly<Record<FailReason, string>> = {
  rate: '限流',
  quota: '额度用完',
  signin: '没登录',
  timeout: '超时',
  other: '其他',
};

export const runStateLabels: Readonly<Record<RunState, string>> = {
  running: '运行中',
  awaiting: '待答复',
  background: '后台运行',
  done: '已完成',
  failed: '失败',
  stopped: '已停止',
  broken: '已中断',
};

export function runStatusText(run: Pick<AgentRun, 'state' | 'why'>): string {
  if (!run.state) return '无记录';
  if (run.state === 'failed' && run.why) return `失败 · ${failReasonLabels[run.why]}`;
  return runStateLabels[run.state];
}

export function isLiveRun(run: Pick<AgentRun, 'state'>): boolean {
  return run.state === 'running' || run.state === 'awaiting' || run.state === 'background';
}

export function turnEnd(turn: Pick<TurnRow, 'at' | 'end'> & { state?: RunState }, now: number): number {
  return turn.end ?? (isLiveRun(turn) ? now : turn.at);
}

export function waitingSince(sessions: readonly DashboardWaitingSession[]): ReadonlyMap<string, number> {
  const since = new Map<string, number>();
  for (const session of sessions) {
    if (session.at !== undefined) since.set(session.id, session.at);
  }
  return since;
}

export const waitingAskKeys = (asks: readonly DashboardWaitingAsk[]): Set<string> =>
  new Set(asks.map(ask => `${ask.profile}/${ask.wi}`));

export function hasWaitingAsk(askKeys: ReadonlySet<string>, hub: string, ticket: Pick<DashTicket, 'id' | 'slug'>): boolean {
  return askKeys.has(`${hub}/${ticket.id}`) || askKeys.has(`${hub}/${ticket.slug}`);
}

export function ticketEffectiveAt(ticket: Pick<DashTicket, 'at'>, work?: Pick<TicketWork, 'wait'>, hasAsk = false): DashTicket['at'] {
  return ticket.at === 'doing' && (hasAsk || Boolean(work?.wait)) ? 'waiting' : ticket.at;
}

export function stepMeta(
  entry: Pick<DrawerTicketEntry, 'ticket' | 'work' | 'people' | 'me'>,
  now: number,
  hasAsk = false,
): { effectiveAt: DashTicket['at']; idleDays: number; stepText: string; stepTone?: 'wait' | 'idle' } {
  const { ticket, work, people, me } = entry;
  const effectiveAt = ticketEffectiveAt(ticket, work, hasAsk);
  const idle = idleDays(ticketMovedAt(ticket, work), effectiveAt, now);
  if (effectiveAt === 'queued') return { effectiveAt, idleDays: 0, stepText: '排队中' };
  if (effectiveAt === 'done') return { effectiveAt, idleDays: 0, stepText: '已完成' };
  if (effectiveAt === 'canceled') return { effectiveAt, idleDays: 0, stepText: '已取消' };
  if (effectiveAt === 'failed') return { effectiveAt, idleDays: 0, stepText: '失败' };
  if (effectiveAt === 'waiting') {
    const owner = ticket.owner ? (people?.[ticket.owner] ?? ticket.owner) : undefined;
    const mine = me !== undefined && (ticket.owner ?? ticket.reporter) === me;
    const stepText = hasAsk || work?.wait || mine ? '等你答复' : owner ? `等${owner}` : '待答复';
    return { effectiveAt, idleDays: 0, stepText, stepTone: 'wait' };
  }
  const active = work?.steps?.find(step => step.state === 'now' || step.state === 'wait' || step.state === 'failed');
  const base = ticket.lane === 'session' ? '进行中' : (active?.name ?? ticket.step ?? '进行中');
  if (idle > 0) return { effectiveAt, idleDays: idle, stepText: `${base} · ${idle} 天没动`, stepTone: 'idle' };
  if (work && work.rounds > 1) return { effectiveAt, idleDays: 0, stepText: `${base} · 第 ${work.rounds} 轮` };
  return { effectiveAt, idleDays: 0, stepText: base };
}

export function ticketMovedAt(ticket: Pick<DashTicket, 'moved'>, work?: Pick<TicketWork, 'moved'>): number {
  return Math.max(ticket.moved, work?.moved ?? 0);
}

export function ticketOwnerName(entry: Pick<DrawerTicketEntry, 'ticket' | 'work' | 'people'>): string | undefined {
  if (entry.work?.main?.title) return entry.work.main.title;
  const owner = entry.ticket.owner;
  return owner ? (entry.people?.[owner] ?? owner) : undefined;
}

export function isDoneInRange(ticket: Pick<DashTicket, 'at' | 'closed'>, from: number, to: number): boolean {
  return ticket.at === 'done' && ticket.closed !== undefined && ticket.closed >= from && ticket.closed <= to;
}

export function summarizeFailuresBy<T>(
  failed: readonly T[],
  whyOf: (item: T) => FailReason | undefined,
  entityOf: (item: T) => { id: string; name: string },
  options: { includeZero?: boolean; limit?: number; locale?: string } = {},
) {
  const { includeZero = false, limit = 4, locale } = options;
  const totals = new Map<FailReason, number>();
  const byEntity = new Map<string, { id: string; name: string; count: number; counts: Map<FailReason, number> }>();

  for (const item of failed) {
    const why: FailReason = whyOf(item) ?? 'other';
    totals.set(why, (totals.get(why) ?? 0) + 1);
    const { id, name } = entityOf(item);
    const entry = byEntity.get(id) ?? { id, name, count: 0, counts: new Map() };
    entry.count++;
    entry.counts.set(why, (entry.counts.get(why) ?? 0) + 1);
    byEntity.set(id, entry);
  }

  const keys = includeZero ? failReasonOrder : [...totals.keys()];
  const reasons = keys
    .map(why => ({ why, count: totals.get(why) ?? 0 }))
    .sort((a, b) => b.count - a.count || failReasonOrder.indexOf(a.why) - failReasonOrder.indexOf(b.why));

  const topOf = (counts: ReadonlyMap<FailReason, number>): FailReason => {
    let best: FailReason = 'other';
    let max = -1;
    for (const reason of failReasonOrder) {
      const count = counts.get(reason) ?? 0;
      if (count > max) {
        max = count;
        best = reason;
      }
    }
    return best;
  };

  const worst = [...byEntity.values()]
    .map(entry => ({ id: entry.id, name: entry.name, count: entry.count, topWhy: topOf(entry.counts) }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, locale))
    .slice(0, limit);

  return {
    total: failed.length,
    topWhy: failed.length > 0 ? reasons[0]!.why : undefined,
    reasons,
    worst,
  };
}

export function uniqueAgents(work: TicketWork | undefined): { name: string; live: boolean }[] {
  if (!work?.sessions.length) return [];
  const map = new Map<string, boolean>();
  for (const item of work.sessions) {
    map.set(item.name, Boolean(map.get(item.name) || item.live));
  }
  return [...map.entries()].map(([name, live]) => ({ name, live }));
}

export type HubProblem = {
  profile: string;
  name: string;
  kind: 'down' | 'old';
  reason: string;
  refresh?: () => void;
};

export function collectHubProblems(
  hubs: readonly HubOption[],
  slices: readonly HubTicketsSlice[],
): HubProblem[] {
  const byProfile = new Map(slices.map(slice => [slice.profile, slice]));
  const problems: HubProblem[] = [];
  for (const hub of hubs) {
    const slice = byProfile.get(hub.profile);
    const issueReason = slice?.value?.issue?.reason;
    if (issueReason === 'old' || hub.problemKind === 'old') {
      problems.push({ profile: hub.profile, name: hub.name, kind: 'old', reason: '版本过低', refresh: slice?.refresh });
    } else if (slice?.error || issueReason) {
      problems.push({ profile: hub.profile, name: hub.name, kind: 'down', reason: '读取失败', refresh: slice?.refresh });
    } else if (hub.problem) {
      problems.push({ profile: hub.profile, name: hub.name, kind: 'down', reason: hub.problem, refresh: slice?.refresh });
    }
  }
  return problems;
}

export function hubsUnread(
  hubs: readonly HubOption[],
  slices: readonly HubTicketsSlice[],
  missed: readonly HubProblem[],
): boolean {
  const settled = new Set(missed.map(item => item.profile));
  for (const slice of slices) if (slice.value !== undefined) settled.add(slice.profile);
  return hubs.some(hub => !settled.has(hub.profile));
}

export function collectTicketEntries(
  slices: readonly HubTicketsSlice[],
  workList: readonly TicketWork[] | undefined,
  projectFilter: string,
): DrawerTicketEntry[] {
  const workByKey = new Map<string, TicketWork>();
  for (const item of workList ?? []) {
    workByKey.set(`${item.hub}/${item.wi}`, item);
  }
  const entries: DrawerTicketEntry[] = [];
  for (const slice of slices) {
    for (const ticket of slice.value?.tickets ?? []) {
      if (!matchesProject(projectKey(slice.profile, ticket.project), projectFilter)) continue;
      entries.push({
        hub: slice.profile,
        ticket,
        work: workByKey.get(`${slice.profile}/${ticket.id}`),
        people: slice.value?.people,
        me: slice.value?.me,
      });
    }
  }
  return entries;
}

export function hasScopeSwitch(page: DashboardPage): boolean {
  return page === 'tickets' || page === 'links';
}

export function pageScope(page: DashboardPage, saved: DashboardScope): DashboardScope {
  if (page === 'team') return 'team';
  return hasScopeSwitch(page) ? saved : 'mine';
}

export function projectKey(profile: string, project: string): string {
  return `${profile}/${project}`;
}

export type ParsedProjectFilter =
  | { kind: 'all' }
  | { kind: 'hub'; profile: string }
  | { kind: 'project'; profile: string; project: string };

export function parseProjectFilter(filter: string): ParsedProjectFilter {
  if (!filter) return { kind: 'all' };
  if (filter.startsWith('hub:')) return { kind: 'hub', profile: filter.slice(4) };
  const slash = filter.indexOf('/');
  if (slash > 0) return { kind: 'project', profile: filter.slice(0, slash), project: filter.slice(slash + 1) };
  return { kind: 'all' };
}

export function matchesProject(key: string | undefined, filter: string): boolean {
  const parsed = parseProjectFilter(filter);
  if (parsed.kind === 'all') return true;
  if (!key) return false;
  if (parsed.kind === 'hub') return key.startsWith(`${parsed.profile}/`);
  return key === projectKey(parsed.profile, parsed.project);
}

export type HubOption = {
  profile: string;
  name: string;
  builtin: boolean;
  projects: readonly string[];
  boundProjects?: readonly string[];
  problem?: string;
  problemKind?: 'down' | 'old';
};

export function followProjectFilter(
  project: string,
  scope: DashboardScope,
  hubs: readonly HubOption[],
  currentHub: string | undefined,
): { hub: string | undefined; project: string } {
  if (scope !== 'team' || !project) return { hub: currentHub, project };
  const parsed = parseProjectFilter(project);
  if (parsed.kind === 'all') return { hub: currentHub, project };
  const target = hubs.find(item => item.profile === parsed.profile);
  if (!target || target.builtin) return { hub: currentHub, project: '' };
  if (parsed.kind === 'hub') return { hub: target.profile, project: '' };
  return { hub: target.profile, project };
}

export function projectDisplay(key: string, hubs: readonly HubOption[]): string {
  const slash = key.indexOf('/');
  if (slash <= 0) return key;
  const profile = key.slice(0, slash);
  const name = key.slice(slash + 1);
  if (hubs.length <= 1) return name;
  const hub = hubs.find(item => item.profile === profile);
  return hub ? `${hub.name}·${name}` : `${profile}·${name}`;
}

export type DashboardFilter = {
  range: DashboardRange;
  from: number;
  to: number;
  before: number;
  beforeTo: number;
  project: string;
  scope: DashboardScope;
  hub?: string;
};

export type ReadSlice<T> = {
  value?: T;
  error?: HostError;
  reading: boolean;
  refresh: () => void;
};

export type HubTicketsSlice = ReadSlice<TicketsReply> & {
  profile: string;
  name: string;
  builtin: boolean;
};

export type UsageReadReply = UsageReply & {
  buckets: readonly TimeBucket[];
};

export type DashboardReads = {
  runs: ReadSlice<RunsReply>;
  agentRuns: ReadSlice<RunsReply>;
  turns: ReadSlice<TurnsReply>;
  quota: ReadSlice<QuotaReply>;
  tasks: ReadSlice<TasksReply>;
  links: ReadSlice<LinksReply>;
  work: ReadSlice<WorkReply>;
  team: ReadSlice<TeamReply>;
  usage: ReadSlice<UsageReadReply>;
  tickets: readonly HubTicketsSlice[];
};

export type DrawerTicketEntry = {
  hub: string;
  ticket: DashTicket;
  work?: TicketWork;
  people?: Readonly<Record<string, string>>;
  me?: string;
};

export type DrawerTicket = {
  kind: 'ticket';
  hub: string;
  id: string;
  fallback?: DrawerTicketEntry;
  story?: 'order' | 'time';
  back?: DrawerContent;
};

export type DrawerRecord = {
  title: string;
  detail?: string;
};

export type DrawerRecords = {
  label: string;
  items: readonly DrawerRecord[];
  note?: string;
};

export type DrawerSessionItem = {
  session: string;
  title: string;
  harness: Harness;
  meta?: string;
  value?: string;
  gone?: true;
};

export type DrawerList = {
  kind: 'list';
  title: string;
  tickets?: readonly DrawerTicketEntry[];
  tasks?: readonly TaskRun[];
  runs?: readonly AgentRun[];
  sessions?: readonly DrawerSessionItem[];
  letters?: readonly LinkLetter[];
  records?: DrawerRecords;
  nodes?: readonly LinkNode[];
  back?: DrawerContent;
};

export type DrawerContent = DrawerTicket | DrawerList;

export type DashboardWaitingAsk = {
  id: string;
  profile: string;
  project: string;
  wi: string;
  title: string;
  at?: number;
  render: () => ReactNode;
};

export type DashboardWaitingSession = {
  id: string;
  title: string;
  harness: Harness;
  at?: number;
  project?: string;
};

export type DashboardNavigateIntent = {
  scope?: DashboardScope;
  project?: string;
  range?: DashboardRange;
  focus?: string;
};

export type DashboardPageProps = {
  filter: DashboardFilter;
  now: number;
  phone: boolean;
  hubs: readonly HubOption[];
  reads: DashboardReads;
  readAgents?: () => Promise<AgentsReply>;
  agent?: string;
  onClearAgent: () => void;
  focus?: string;
  onClearFocus: () => void;
  onNavigate: (page: DashboardPage, intent?: DashboardNavigateIntent) => void;
  onOpenDrawer: (content: DrawerContent) => void;
  onOpenSession: (sessionId: string) => void;
  onOpenWorkItem?: OpenWorkItem;
  onWrite: (to: AgentContact, anchor: HTMLElement) => void;
  openSettings: (page: SettingsPage, target?: SettingsTarget) => void;
  renderSessionMark: (harness: Harness, state?: RunState) => ReactNode;
  renderQuotaMeters: (account?: AccountQuota) => ReactNode;
  quotaAge: (account?: AccountQuota, now?: number) => { text: string; stale: boolean };
  waitingAsks: readonly DashboardWaitingAsk[];
  waitingSessions: readonly DashboardWaitingSession[];
};
