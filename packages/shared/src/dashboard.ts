// The AIHub 大盘's wire shapes (polyforge#286 dev.30, design v2 §13): what the host service's dashboard.ts answers and
// the page's dashboard/ reads. A field the host does not have yet is absent, never a made-up value: the page shows its
// placeholder from its own table (v2 §4).
import type { ProjectMemberRow, ProjectRepoRow, ProjectRole, ProjectsMe } from './projects.ts';

/**
 * `ops` 运维视角: everything the key may read; `mine` 只看我的: reported by me ∪ assigned to me ∪ in a session on a machine I
 * operate — the AIHub's own filter (`pf queue --mine any`, dev.31).
 */
export type DashboardLens = 'ops' | 'mine';
/** The four unfinished statuses the dashboard lists; `queued` counts and lists only executable work items (with a lane). */
export type DashboardStatus = 'running' | 'paused' | 'blocked' | 'queued';

/**
 * The live face of a work item a host runs, from that host's heartbeat summary (`pf fleet live`, dev.31): its step and
 * round (0 = none), harness and model ('' = unknown or the harness's default), since when the step's dispatch runs ('' =
 * unknown), whether it waits out a rate-limit backoff, and the summary of the question it waits on (≤200 characters).
 */
export type RowLive = {
  step: string; round: number; harness: string; model: string; stepStartedAt: string; throttled: boolean; question?: string;
  /** the job's state on its host: claiming, running, needs_input, recovering, sealing, paused */
  state: string;
  effort?: string;
};

/**
 * One work item as the dashboard lists it. A running, paused or blocked row of 执行 and an item read are AIHub's full
 * rows, a count's rows and a queued row are summary rows (`waitingFor` and `landingLock` only there); both carry
 * `reporter`, `assignee` (who claimed it: the machine's operator), `machine` and `startedAt` (its session).
 */
export type Row = {
  id: string; slug: string; project: string; goal: string; status: string;
  /** the lane; absent: a registered work item, which runs nothing */
  bundle?: string;
  priority?: string; createdAt?: string; updatedAt?: string;
  reporter?: string; assignee?: string;
  /** the machine that holds its session, and since when */
  machine?: string; startedAt?: string;
  /** a job of this host's own engine (本机); `awaiting` while it waits for the owner's answer (本机待答) */
  local?: { awaiting?: true };
  /** the unfinished blockers of a queued work item (`via: 'child'`: a child of a lane-bound parent) */
  waitingFor?: { slug: string; status: string; via?: string }[];
  /** its place in the landing-lock queues: one entry per lock key it waits on (1 = next) */
  landingLock?: { state: string; positions: { repo: string; branch: string; position: number }[] };
  /** a work item with children is an epic */
  childCount?: number;
  /** its host's live summary of it (dev.31, `pf fleet live`) */
  live?: RowLive;
  /**
   * running, but the machine holding it sends no live summary (a version before dev.31): its `version` when the key
   * may read the machine list
   */
  unreported?: { version?: string };
};

/**
 * Why a row needs attention, in the order the owner can act on it: 本机待答 > 持有机器失联 > 受阻 > 限流中 > 他机待答 >
 * 暂停 (the last two from the live summaries, dev.31).
 */
export type AttentionReason = 'awaiting' | 'stale' | 'blocked' | 'throttled' | 'awaitingElsewhere' | 'paused';
/** One work item that needs attention: once, with every reason it has, most urgent first. */
export type AttentionRow = Row & { reasons: AttentionReason[] };

/**
 * Why nothing could be read: `inactive` the AIHub connection is not serving, `stopped` the host's built-in AIHub is not
 * running, `keyRejected` the AIHub refused the host's key (AUTH-401), `unsupported` the AIHub predates the dashboard's
 * reads, `mineUnsupported` (lens=mine) it predates the `mine` filter of dev.31 — 运维视角 still reads —,
 * `unavailable` pf or the AIHub failed (`detail`: what 「复制详情」 copies).
 */
export type DashboardIssue = {
  reason: 'inactive' | 'stopped' | 'keyRejected' | 'unsupported' | 'mineUnsupported' | 'unavailable'; error: string; code?: string; detail?: string;
};
/** A part of an answer that could not be read while the rest could: the sentence, its one-line cause, 「复制详情」. */
export type DashboardGap = { unavailable?: string; reason?: string; detail?: string };

/** A readable project: deactivated ones too. `bound`: the paths of this host's workspaces that map it on this AIHub. */
export type DashboardProject = {
  id: string; name: string; status: 'active' | 'deactivated'; description?: string;
  /** null: not a member (an admin reads every project) */
  myRole: ProjectRole | null; memberCount: number; repoCount: number;
  /** an admin of the project or its maintainer: 设置 manages its members and repos */
  canManage: boolean;
  bound: string[];
};

/** Per project: how many of its work items run, wait, are paused or blocked (lens=mine: mine). */
export type DashboardProjectCounts = { running: number; paused: number; blocked: number; queued: number };

/**
 * GET /api/dashboard?profile[&project][&lens]: 运行态势. A count is null when its read failed (the gap says why);
 * `capped` names the statuses whose read stopped at 200 work items (the page shows 200+). lens=mine counts mine only
 * (the AIHub's filter) and has no `queueWait`.
 */
export type DashboardOverview = DashboardGap & {
  profile: string; lens: DashboardLens; readAt: string;
  issue?: DashboardIssue;
  /** the user the host's key for this AIHub answers for (`pf whoami`) */
  me?: ProjectsMe;
  /** absent when the project list could not be read */
  projects?: DashboardProject[];
  counts: {
    running: number | null; paused: number | null; blocked: number | null; queued: number | null;
    /** this host's engine's jobs that wait for the owner's answer (本机待答) */
    awaitingLocal: number | null;
    /** from the live summaries (null: the AIHub has none, `live`): other machines' jobs waiting for an answer, rate-limited jobs */
    awaitingElsewhere: number | null; throttled: number | null;
    capped: DashboardStatus[];
  };
  /**
   * An admin's unscoped key, from the live summaries: the slots in use and in all of the machines reporting fresh ones,
   * and the jobs stale machines still hold
   */
  slots?: { busy: number; max: number; staleJobs: number };
  /** `unsupported`: the AIHub predates the live view (`/fleet/live`), so the numbers from it are absent */
  live?: 'unsupported';
  /**
   * How long the queued executable work items have waited, in seconds, nearest rank over the ones read: from their
   * updated_at, so approximate (a later change of the item restarts it). Absent: nothing queued, or lens=mine.
   */
  queueWait?: { p50: number; p95: number };
  /** an admin only: the machines whose heartbeat is older than the AIHub's limit, and the work items they hold */
  stale?: { machines: string[]; items: string[] };
  byProject: Record<string, DashboardProjectCounts>;
  /** at most 8, most urgent first; `attentionTotal` counts them all */
  attention: AttentionRow[];
  attentionTotal: number;
  /** lens=mine: my latest 8 running, paused or blocked work items (我的执行) */
  recent?: Row[];
};

/**
 * GET /api/dashboard/active?profile&status[&project][&bundle][&lens][&cursor]: 执行. Paused, blocked and queued: one page,
 * at most 25 rows in the AIHub's order (newest first), paged at the AIHub (lens=mine with its own filter); `nextCursor`:
 * the page after it, passed back as `cursor` unchanged; a queued page may hold fewer than 25 rows (registered work items,
 * without a lane, are left out). Running (dev.31): every running work item at once (up to 200, `capped` past that),
 * each with its live summary — the page pages, filters and groups them itself; `live: 'unsupported'` when the AIHub
 * predates the live view.
 */
export type DashboardActive = DashboardGap & {
  profile: string; status: DashboardStatus; lens: DashboardLens; readAt: string;
  issue?: DashboardIssue;
  items?: Row[];
  nextCursor?: string;
  capped?: true;
  live?: 'unsupported';
};

/** GET /api/dashboard/item?profile&wi: one work item as its detail shows it (404 when the key cannot read it). */
export type DashboardItem = { profile: string; readAt: string; item: Row & { content?: string } };

/**
 * GET /api/dashboard/project?profile&project: one project's members, repos and latest 20 work items (summary rows).
 * `recent` is absent when its read failed (the gap says why).
 */
export type DashboardProjectDetail = DashboardGap & {
  profile: string; readAt: string; project: DashboardProject; members: ProjectMemberRow[]; repos: ProjectRepoRow[]; recent?: Row[];
};

/** A machine as an admin reads it (`pf machines list`); `items`: the work items it holds, by slug where readable. */
export type DashboardMachine = {
  id: string; operator?: string; role?: string; launcher?: string; version?: string; mode?: string;
  heartbeatAt?: string; heartbeatAgeSeconds?: number; stale: boolean; items: string[];
  /**
   * its live summary (dev.31): its slots and drain (`upgrade`, `connection`, `remote`; '' = taking work); absent when it
   * sends none (a version before dev.31, or the AIHub predates the live view)
   */
  live?: { slots: DashboardSlots; drain: string };
};

/** A host Cell's slots as its live summary reports them: jobs in use, at most, waiting to start; one-off tasks. */
export type DashboardSlots = { busy: number; max: number; pending: number; tasksBusy: number; tasksMax: number };

/**
 * GET /api/dashboard/machines?profile: 执行池. An admin: every machine and the AIHub's stale limit (seconds). Anyone
 * else: the machines that hold a running or paused work item they may read (from at most 200 of each; `capped`: more).
 */
export type DashboardMachines = DashboardGap & { profile: string; readAt: string; issue?: DashboardIssue } & (
  | { admin: true; machines: DashboardMachine[]; staleAfter: number; live?: 'unsupported' }
  | { admin: false; holders: { machine: string; items: string[] }[]; capped?: true });

/** One job of AIHub's live view: its work item, the machine running it and its live summary. */
export type DashboardLiveJob = RowLive & { wi: string; slug: string; project: string; machine: string };

/** One machine of AIHub's live view; an admin's unscoped key also gets its operator, slots and drain. */
export type DashboardLiveMachine = { id: string; ageSeconds: number; stale: boolean; operator?: string; slots?: DashboardSlots; drain?: string };

/**
 * GET /api/dashboard/live?profile[&project][&lens][&machine]: AIHub's live view of the fleet (`pf fleet live`, dev.31),
 * the jobs of the work items the key may read and, for an admin's unscoped key, every machine reporting one. Read at
 * most once every 10 s, shared by every page. `unsupported`: the AIHub predates the view (nothing else is read).
 */
export type DashboardLive = DashboardGap & {
  profile: string; lens: DashboardLens; readAt: string;
  issue?: DashboardIssue;
  unsupported?: true;
  /** the AIHub's clock, whether this is its admin view, and after how many seconds a summary counts as stale */
  asOf?: string; admin?: boolean; staleAfter?: number;
  machines: DashboardLiveMachine[]; jobs: DashboardLiveJob[];
};
