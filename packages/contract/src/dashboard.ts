import type { WorkJira } from './wire/client/jobs-wire.ts';
import type { ProjectMemberRow, ProjectRepoRow, ProjectRole, ProjectsMe } from './projects.ts';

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
