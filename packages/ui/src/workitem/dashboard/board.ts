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
  TurnsReply,
  UsageReply,
  WorkReply,
} from '@polyforge/contract';
import type { HostError, OpenWorkItem } from '@polyforge/ui/kit/browser';
import type { DashboardRange, DashboardScope, DashboardTab, SettingsPage, SettingsTarget } from '@polyforge/ui/kit/state';
import type { AgentContact } from './AgentsPage.tsx';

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

export const failReasonLabels: Readonly<Record<FailReason, string>> = {
  rate: '限流',
  quota: '额度用完',
  signin: '没登录',
  timeout: '超时',
  other: '其他',
};

export const runStateLabels: Readonly<Record<RunState, string>> = {
  running: '在跑',
  awaiting: '等你回答',
  background: '后台运行',
  done: '做完',
  failed: '没做成',
  stopped: '被停下',
  broken: '中途断了',
};

const DAY_MS = 24 * 60 * 60_000;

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

export function isTicketIdle(moved: number, at: DashTicket['at'], now: number): boolean {
  return at === 'doing' && now - moved > DAY_MS;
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

export type DashboardReads = {
  runs: ReadSlice<RunsReply>;
  agentRuns: ReadSlice<RunsReply>;
  turns: ReadSlice<TurnsReply>;
  quota: ReadSlice<QuotaReply>;
  tasks: ReadSlice<TasksReply>;
  links: ReadSlice<LinksReply>;
  work: ReadSlice<WorkReply>;
  team: ReadSlice<TeamReply>;
  usage: ReadSlice<UsageReply>;
  tickets: readonly HubTicketsSlice[];
};

export type DrawerTicketEntry = {
  hub: string;
  ticket: DashTicket;
  work?: TicketWork;
  people?: Readonly<Record<string, string>>;
};

export type DrawerTicket = {
  kind: 'ticket';
  hub: string;
  id: string;
  fallback?: DrawerTicketEntry;
  story?: 'order' | 'time';
  back?: DrawerContent;
};

export type DrawerList = {
  kind: 'list';
  title: string;
  tickets?: readonly DrawerTicketEntry[];
  tasks?: readonly TaskRun[];
  runs?: readonly AgentRun[];
  letters?: readonly LinkLetter[];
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
  waitingAsks: readonly DashboardWaitingAsk[];
  waitingSessions: readonly DashboardWaitingSession[];
};
