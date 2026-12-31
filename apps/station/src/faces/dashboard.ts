import { RunsScope, validWorkItem, type TaskRun, type TasksReply } from '@polyforge/contract';
import { PfRefusal, settled, type Pf } from '@polyforge/contract/host';
import { dashboardTicketTrail, dashboardWork, type DashboardWorkSource } from '@polyforge/execution';
import { readRegistry, type DefaultHub } from '@polyforge/hub/host';
import { createTeamLinks, dashboardLinks } from '@polyforge/messaging/host';
import {
  collectAgentRuns, dashboardQuota, dashboardRuns, dashboardTimers, dashboardTurns, dashboardUsage,
  failureReasonOf, readSessionSnapshot, sessionProject,
  type DashboardQuotaSource, type DashboardSessionSource, type DashboardTimersSource, type LiveRunState,
} from '@polyforge/session/host';
import { workflowTasks } from '@polyforge/workflow/host';
import { createDashboardTickets, type TicketsScope } from '@polyforge/workitem/host';
import { isProfile, scopePairs, type WorkspaceScope } from '@polyforge/workspace';
import { compressedJson, HttpError, queryKeys, verifyRefusal, type Data } from '../http.ts';
import type { StationServices } from '../services.ts';
import type { PageBindings, PageCall, PageHandler } from './page.ts';

const maxMs = 8_640_000_000_000_000;
const recentCap = 14;
const maxUsageBoundaries = 32;
const hubTimeoutMs = 30_000;
const msPattern = /^\d+$/;
const agentIdPattern = /^[^\s\x00-\x1f\x7f]{1,128}$/;

export type DashboardPorts = {
  pf: Pf;
  cwd: string;
  state: string;
  scope: WorkspaceScope;
  builtin?: () => Promise<DefaultHub>;
  services: StationServices;
  harnessAccounts: DashboardQuotaSource['accounts'];
  harnessQuota: DashboardQuotaSource['quota'];
  now?: () => number;
};

function parseMs(query: URLSearchParams, key: string, required: boolean): number | undefined {
  const raw = query.get(key);
  if (raw === null) {
    if (required) throw new HttpError(400, `缺少时间参数 ${key}。`);
    return undefined;
  }
  if (!msPattern.test(raw)) throw new HttpError(400, `时间参数 ${key} 必须是有效的毫秒数。`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > maxMs) {
    throw new HttpError(400, `时间参数 ${key} 必须是有效的毫秒数。`);
  }
  return value;
}

function parseRange(query: URLSearchParams, withBefore = false): { from: number; to: number; before?: number } {
  const from = parseMs(query, 'from', true)!;
  const to = parseMs(query, 'to', true)!;
  if (from > to) throw new HttpError(400, '开始时间不能晚于结束时间。');
  const before = withBefore ? parseMs(query, 'before', false) : undefined;
  return { from, to, ...(before !== undefined && { before }) };
}

function parseProfile(query: URLSearchParams, key = 'profile'): string {
  const value = query.get(key);
  if (!isProfile(value)) throw new HttpError(400, '请指定有效的 AIHub。');
  return value;
}

function parseScope(query: URLSearchParams): TicketsScope {
  const raw = query.get('scope');
  if (raw === null) return 'mine';
  if (raw === 'mine' || raw === 'team') return raw;
  throw new HttpError(400, 'scope 只能是 mine 或 team。');
}

function parseAgent(query: URLSearchParams): string {
  const value = query.get('agent') ?? '';
  if (!agentIdPattern.test(value)) throw new HttpError(400, '智能体编号无效。');
  return value;
}

function parseWi(query: URLSearchParams): string {
  const value = query.get('wi');
  if (!validWorkItem(value)) throw new HttpError(400, '工单 ID 无效。');
  return value;
}

function parseUsageBoundaries(query: URLSearchParams): number[] {
  const boundaries = (query.get('at') ?? '').split(',').map(part => msPattern.test(part) ? Number(part) : NaN);
  const increasing = boundaries.every((value, index) =>
    value <= maxMs && (index === 0 || value > boundaries[index - 1]!));
  if (!increasing || boundaries.length < 2 || boundaries.length > maxUsageBoundaries) {
    throw new HttpError(400, `at 须为 2 到 ${maxUsageBoundaries} 个严格递增的毫秒时间戳。`);
  }
  return boundaries;
}

function mergeTasks(workflow: TasksReply, timers: TasksReply): TasksReply {
  const runs = [...workflow.runs, ...timers.runs]
    .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
  const recent: Record<string, TaskRun[]> = {};
  for (const group of [workflow.recent, timers.recent]) {
    for (const [def, list] of Object.entries(group)) {
      recent[def] = [...(recent[def] ?? []), ...list]
        .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
        .slice(0, recentCap);
    }
  }
  const before: Record<string, { runs: number; done: number }> = {};
  for (const group of [workflow.before, timers.before]) {
    for (const [key, counts] of Object.entries(group)) {
      const prev = before[key] ?? { runs: 0, done: 0 };
      before[key] = { runs: prev.runs + counts.runs, done: prev.done + counts.done };
    }
  }
  return { ...(timers.since !== undefined && { since: timers.since }), runs, recent, before };
}

export function dashboardPages({
  pf, cwd, state, scope, builtin, services, harnessAccounts, harnessQuota, now = Date.now,
}: DashboardPorts): PageBindings {
  const { store, hosts } = services.sessions;

  function liveState(id: string): LiveRunState | undefined {
    const status = hosts.get(id)?.status();
    if (status?.awaitingInput) return 'awaiting';
    if (status?.running || services.sessions.switching(id)) return 'running';
    if (status?.background) return 'background';
    return undefined;
  }

  function stepOf(id: string): { hub: string; wi: string } | undefined {
    for (const [hub, { guard }] of services.cells()) {
      const place = guard.placeOfSession(id);
      if (place) return { hub, wi: place.wi };
    }
    return undefined;
  }

  function placeOf(hub: string, wi: string): string | undefined {
    const cell = services.cells().get(hub);
    if (!cell) return undefined;
    if (hub === RunsScope.hub) {
      const bound = cell.guard.list().find(row => row.wi === wi)?.lane.boundTo;
      return typeof bound === 'string' && bound ? bound : undefined;
    }
    const project = cell.guard.placeOf(wi)?.project;
    return project ? `${hub}/${project}` : undefined;
  }

  async function workspaceProjectsReader(): Promise<(dir: string) => readonly string[]> {
    let pairs: readonly { workspace: string; profile: string; project: string }[] | undefined;
    try { pairs = await scopePairs(scope, undefined); } catch { pairs = undefined; }
    if (pairs) {
      const byRoot = new Map<string, string[]>();
      for (const { workspace, profile, project } of pairs) {
        const list = byRoot.get(workspace) ?? [];
        list.push(`${profile}/${project}`);
        byRoot.set(workspace, list);
      }
      return dir => byRoot.get(services.workspaceOf(dir) ?? dir) ?? [];
    }
    return dir => [...services.hubs.entries()].flatMap(([hub, conn]) =>
      (conn.projectsAt?.(dir) ?? []).map(project => `${hub}/${project}`));
  }

  function agentMeta() {
    const agentNames = new Map<string, string>();
    const timerOwners = new Map<string, string>();
    try {
      const { agents, timers } = services.sessions.agents.read();
      for (const agent of agents) agentNames.set(agent.id, agent.name);
      for (const [agentId, group] of Object.entries(timers ?? {})) {
        for (const timer of group.timers) timerOwners.set(timer.id, agentId);
      }
    } catch {}
    return {
      agentName: (id: string) => agentNames.get(id),
      timerName: (timerId: string, agentId?: string) => {
        const owner = agentId ?? timerOwners.get(timerId);
        return owner ? agentNames.get(owner) : undefined;
      },
    };
  }

  async function sessionSource(): Promise<DashboardTimersSource> {
    const workspaceProjects = await workspaceProjectsReader();
    const { agentName, timerName } = agentMeta();
    return {
      state,
      store,
      liveState,
      workspaceOf: dir => services.workspaceOf(dir),
      workspaceProjects,
      stepOf,
      placeOf,
      agentName,
      timerName,
      now,
    };
  }

  function workSource(): DashboardWorkSource {
    const { agentName } = agentMeta();
    return {
      state,
      store,
      hubs: services.hubs,
      letters: () => services.mailbox.all(),
      liveState,
      agentName,
      now,
    };
  }

  const readTickets = createDashboardTickets({
    cwd,
    builtin,
    now,
    source: {
      registry: () => readRegistry(pf, cwd),
      workItems: (at, params) => settled(pf.hub('dashboard work-items', { profile: at.profile, cwd: at.cwd },
        ({ hub }) => hub.dashboardWorkItems(params), { timeoutMs: at.timeoutMs, signal: at.signal })),
      async waiting(profile) {
        const facts = await services.hubs.get(profile)?.cardFacts?.();
        if (!facts) return new Set<string>();
        const ids = new Set<string>(facts.questions);
        for (const run of facts.runs) {
          if (run.status === 'needs_owner' || run.awaiting === 'owner') ids.add(run.wi);
        }
        return ids;
      },
    },
  });

  const readTeam = createTeamLinks(async (profile, params) => {
    try {
      return await pf.hub('dashboard links', { profile, cwd },
        ({ hub }) => hub.dashboardLinks(params), { timeoutMs: hubTimeoutMs });
    } catch (error) {
      if (error instanceof PfRefusal && error.cause instanceof Error) throw error.cause;
      throw error;
    }
  }, now);

  function handle(allowed: readonly string[], run: (call: PageCall) => Promise<Data> | Data): PageHandler {
    return async call => {
      queryKeys(call.url.searchParams, allowed);
      call.verify();
      const body = await run(call);
      call.verify();
      compressedJson(call.req, call.res, 200, body);
    };
  }

  return {
    'GET /api/dashboard/runs': handle(['from', 'to', 'before', 'agent'], async ({ url }) => {
      const q = url.searchParams;
      if (q.has('agent')) {
        if (q.has('from') || q.has('to') || q.has('before')) {
          throw new HttpError(400, 'agent 不能和时间参数一起传。');
        }
        const agent = parseAgent(q);
        return dashboardRuns(await sessionSource(), { agent });
      }
      const range = parseRange(q, true);
      return dashboardRuns(await sessionSource(), range);
    }),

    'GET /api/dashboard/turns': handle(['from', 'to'], async ({ url }) => {
      const range = parseRange(url.searchParams);
      return dashboardTurns(await sessionSource(), range);
    }),

    'GET /api/dashboard/quota': handle([], () => dashboardQuota({ accounts: harnessAccounts, quota: harnessQuota })),

    'GET /api/dashboard/tasks': handle(['from', 'to', 'before'], async ({ url }) => {
      const range = parseRange(url.searchParams, true);
      const source = await sessionSource();
      const snapshot = readSessionSnapshot(state, store);
      const runsCell = services.cells().get(RunsScope.hub);
      const wf: TasksReply = runsCell
        ? workflowTasks({
          source: runsCell.guard,
          from: range.from,
          to: range.to,
          before: range.before ?? range.from,
          heir: snapshot.chains.tailOf,
          reasonOf: id => failureReasonOf(snapshot.records, id, snapshot.chains),
          sessionOf: wi => runsCell.projects.rowFor(RunsScope.project, wi)?.view().sessionId,
        })
        : { runs: [], recent: {}, before: {} };
      const timers = dashboardTimers(source, range, snapshot);
      return mergeTasks(wf, timers);
    }),

    'GET /api/dashboard/links': handle(['from', 'to'], async ({ url }) => {
      const { from, to } = parseRange(url.searchParams);
      const source: DashboardSessionSource & Pick<DashboardTimersSource, 'timerName'> = await sessionSource();
      const snapshot = readSessionSnapshot(state, store);
      const { runs } = collectAgentRuns(source, snapshot, now());
      return dashboardLinks({
        runs,
        letters: services.mailbox.all(),
        from,
        to,
        heir: snapshot.chains.tailOf,
        timerName: id => source.timerName(id),
        session: id => {
          const row = store.sessions.get(id);
          if (!row) return undefined;
          const title = row.title ?? row.firstMessage ?? row.agent?.name;
          const project = sessionProject(row, source);
          return {
            ...(title && { title }),
            harness: row.harness,
            ...(project && { project }),
          };
        },
      });
    }),

    'GET /api/dashboard/tickets': handle(['profile', 'from', 'to', 'before', 'scope'], ({ url, verify }) => {
      const q = url.searchParams;
      const profile = parseProfile(q);
      const range = parseRange(q, true);
      const scopeValue = parseScope(q);
      return readTickets({ profile, ...range, scope: scopeValue }, () => verifyRefusal(verify));
    }),

    'GET /api/dashboard/work': handle(['from', 'to'], ({ url }) => {
      const range = parseRange(url.searchParams);
      return dashboardWork(workSource(), range);
    }),

    'GET /api/dashboard/ticket': handle(['hub', 'wi'], ({ url }) => {
      const hub = parseProfile(url.searchParams, 'hub');
      const wi = parseWi(url.searchParams);
      return dashboardTicketTrail(workSource(), { hub, wi });
    }),

    'GET /api/dashboard/team': handle(['profile', 'from', 'to'], ({ url }) => {
      const profile = parseProfile(url.searchParams);
      const { from, to } = parseRange(url.searchParams);
      return readTeam(profile, from, to);
    }),

    'GET /api/dashboard/usage': handle(['at'], async ({ url }) => {
      const boundaries = parseUsageBoundaries(url.searchParams);
      return dashboardUsage(await sessionSource(), boundaries);
    }),
  };
}
