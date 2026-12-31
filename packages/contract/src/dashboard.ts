import type { AccountQuota } from './harness-quota.ts';
import type { ProjectMemberRow, ProjectRepoRow, ProjectRole, ProjectsMe } from './projects.ts';
import type { Harness } from './wire/client/contract.ts';
import type { WorkJira } from './wire/client/jobs-wire.ts';

export type DashboardLens = 'ops' | 'mine';
export type DashboardStatus = 'running' | 'paused' | 'parked' | 'ready';

export type RowLive = {
  step: string; round: number; harness: string; model: string; stepStartedAt: string; throttled: boolean;
  state: string;
  effort?: string;
};

export type Row = {
  id: string; slug: string; project: string; goal: string; status: string;
  bundle?: string;
  priority?: string; createdAt?: string; updatedAt?: string;
  reporter?: string; assignee?: string;
  machine?: string; startedAt?: string;
  local?: Record<string, never>;
  waitingFor?: { slug: string; status: string; via?: string }[];
  landingLock?: { state: string; positions: { repo: string; branch: string; position: number }[] };
  childCount?: number;
  live?: RowLive;
};

export type AttentionReason = 'stale' | 'parked' | 'throttled' | 'paused';
export type AttentionRow = Row & { reasons: AttentionReason[] };

export type DashboardIssue = {
  reason: 'inactive' | 'keyRejected' | 'unavailable'; error: string; code?: string; detail?: string;
};
export type DashboardGap = { unavailable?: string; reason?: string; detail?: string };

export type DashboardProject = {
  id: string; name: string; status: 'active' | 'deactivated'; description?: string;
  myRole: ProjectRole | null; memberCount: number; repoCount: number;
  canManage: boolean;
  bound: string[];
};

export type DashboardProjectCounts = { running: number; paused: number; parked: number; ready: number };

export type DashboardOverview = DashboardGap & {
  profile: string; lens: DashboardLens; readAt: string;
  issue?: DashboardIssue;
  me?: ProjectsMe;
  projects?: DashboardProject[];
  counts: {
    running: number | null; paused: number | null; parked: number | null; ready: number | null;
    throttled: number | null;
    capped: DashboardStatus[];
  };
  slots?: { busy: number; max: number; staleJobs: number };
  queueWait?: { p50: number; p95: number };
  stale?: { machines: string[]; items: string[] };
  byProject: Record<string, DashboardProjectCounts>;
  attention: AttentionRow[];
  attentionTotal: number;
  recent?: Row[];
};

export type DashboardActive = DashboardGap & {
  profile: string; status: DashboardStatus; lens: DashboardLens; readAt: string;
  issue?: DashboardIssue;
  items?: Row[];
  nextCursor?: string;
  capped?: true;
};

export type DashboardItem = { profile: string; readAt: string; item: Row & { content?: string; jira?: WorkJira } };

export type DashboardProjectDetail = DashboardGap & {
  profile: string; readAt: string; project: DashboardProject; members: ProjectMemberRow[]; repos: ProjectRepoRow[]; recent?: Row[];
};

export type DashboardMachine = {
  id: string; operator?: string; role?: string; launcher?: string; version?: string; mode?: string;
  heartbeatAt?: string; heartbeatAgeSeconds?: number; stale: boolean; items: string[];
  live?: { slots: DashboardSlots; drain: string };
};

export type DashboardSlots = { busy: number; max: number; pending: number; tasksBusy: number; tasksMax: number };

export type DashboardMachines = DashboardGap & { profile: string; readAt: string; issue?: DashboardIssue } & (
  | { admin: true; machines: DashboardMachine[]; staleAfter: number }
  | { admin: false; holders: { machine: string; items: string[] }[]; capped?: true });

export type DashboardLiveJob = RowLive & { wi: string; slug: string; project: string; machine: string };

export type DashboardLiveMachine = { id: string; ageSeconds: number; stale: boolean; operator?: string; slots?: DashboardSlots; drain?: string };

export type DashboardLive = DashboardGap & {
  profile: string; lens: DashboardLens; readAt: string;
  issue?: DashboardIssue;
  asOf?: string; admin?: boolean; staleAfter?: number;
  machines: DashboardLiveMachine[]; jobs: DashboardLiveJob[];
};

export type FailReason = 'rate' | 'quota' | 'signin' | 'timeout' | 'other';

export type RunState = 'running' | 'awaiting' | 'background' | 'done' | 'failed' | 'stopped' | 'broken';

export type StartedBy =
  | { kind: 'user' }
  | { kind: 'timer'; timer?: string }
  | { kind: 'session'; session: string; title: string };

export type AgentRun = {
  session: string;
  title: string;
  agent?: { id: string; name: string };
  harness: Harness;
  model?: string;
  project?: string;
  workspace?: string;
  by: StartedBy;
  at: number;
  last: number;
  worked?: number;
  state?: RunState;
  why?: FailReason;
  gone?: true;
};

export type RunsReply = {
  since?: number;
  runs: AgentRun[];
  before: Record<string, number>;
};

export type TurnRow = {
  session: string;
  at: number;
  end?: number;
  state: RunState;
  why?: FailReason;
};

export type TurnsReply = {
  since?: number;
  runs: AgentRun[];
  turns: TurnRow[];
};

export type QuotaRow = {
  harness: Harness;
  account: string;
  name: string;
  quota?: AccountQuota;
};

export type QuotaReply = {
  accounts: QuotaRow[];
};

export type TaskRun = {
  id: string;
  kind: 'workflow' | 'timer';
  def: string;
  name: string;
  project?: string;
  at: number;
  end?: number;
  state: 'running' | 'waiting' | 'done' | 'failed' | 'stopped' | 'broken';
  why?: FailReason;
  returned?: number;
  steps?: { name: string; at?: number; end?: number; state: 'next' | 'now' | 'done' | 'failed' }[];
  session?: string;
};

export type TasksReply = {
  since?: number;
  runs: TaskRun[];
  recent: Record<string, TaskRun[]>;
  before: Record<string, { runs: number; done: number }>;
};

export type LinkNode = {
  id: string;
  kind: 'person' | 'timer' | 'session' | 'agent';
  name: string;
  harness?: Harness;
};

export type LinkStart = {
  from: string;
  to: string;
  session: string;
  at: number;
  project?: string;
  live?: true;
};

export type LinkLetter = {
  from: string;
  to: string;
  at: number;
  session: string;
  project?: string;
  wi?: string;
};

export type LinksReply = {
  nodes: LinkNode[];
  starts: LinkStart[];
  letters: LinkLetter[];
};

export type DashTicket = {
  id: string;
  slug: string;
  title: string;
  project: string;
  status: string;
  at: 'draft' | 'queued' | 'doing' | 'waiting' | 'done' | 'canceled' | 'failed';
  created: number;
  started?: number;
  closed?: number;
  moved: number;
  reporter?: string;
  owner?: string;
  lane?: string;
  step?: string;
};

export type TicketsReply = {
  profile: string;
  people: Record<string, string>;
  projects: string[];
  tickets: DashTicket[];
  before: Record<string, number>;
  issue?: DashboardIssue | { reason: 'old' };
};

export type TicketWork = {
  hub: string;
  wi: string;
  main?: { session: string; title: string };
  steps?: { name: string; state: 'next' | 'now' | 'wait' | 'done' | 'failed' }[];
  wait?: { what: string; at: number };
  moved?: number;
  rounds: number;
  returned: number;
  sessions: { session: string; name: string; harness: Harness; at: number; step?: string; live?: true }[];
};

export type WorkReply = {
  since: number;
  work: TicketWork[];
};

export type TrailRow = {
  at: number;
  end?: number;
  kind: 'filed' | 'claimed' | 'start' | 'returned' | 'wait' | 'closed';
  from?: string;
  to?: string;
  session?: string;
  harness?: Harness;
  step?: string;
  round?: number;
  state?: RunState;
  why?: FailReason;
  text?: string;
};

export type TrailReply = {
  rows: TrailRow[];
  pruned?: true;
};

export type TeamStart = {
  at: number;
  person: string;
  from: string;
  to: string;
  project?: string;
  count: number;
};

export type TeamLetter = {
  at: number;
  a: string;
  b: string;
  count: number;
};

export type TeamReply = {
  people: { id: string; name: string; since?: number; busy?: number }[];
  nodes: LinkNode[];
  starts: TeamStart[];
  letters: TeamLetter[];
  issue?: DashboardIssue | { reason: 'old' };
};

export type UsageRow = {
  slot: number;
  session: string;
  title: string;
  harness: Harness;
  model?: string;
  agent?: { id: string; name: string };
  kind: 'main' | 'agent' | 'step' | 'butler';
  project?: string;
  hub?: string;
  wi?: string;
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  gone?: true;
};

export type UsageReply = {
  since?: number;
  rows: UsageRow[];
  silent: number;
};
