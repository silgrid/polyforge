import { RunsScope, validWorkItem, type TasksReply } from '@polyforge/contract';
import { settled, type Pf } from '@polyforge/contract/host';
import { dashboardTicketTrail, dashboardWork, runPlaceOf, waitingTickets, type DashboardWorkSource } from '@polyforge/execution';
import { readRegistry, type DefaultHub } from '@polyforge/hub/host';
import { createTeamLinks, dashboardLinks } from '@polyforge/messaging/host';
import {
  collectAgentRuns, dashboardQuota, dashboardRuns, dashboardTimers, dashboardTurns, dashboardUsage,
  failureReasonOf, readSessionSnapshot, sessionLiveState, sessionSummary,
  type DashboardQuotaSource, type DashboardSessionSource, type DashboardTimersSource,
} from '@polyforge/session/host';
import { workflowTasks } from '@polyforge/workflow/host';
import { createDashboardTickets, type TicketsScope } from '@polyforge/workitem/host';
import { isProfile } from '@polyforge/workspace';
import { compressedJson, HttpError, queryKeys, verifyRefusal, type Data } from '../http.ts';
import type { StationServices } from '../services.ts';
import type { PageBindings, PageCall, PageHandler } from './page.ts';

const maxMs = 8_640_000_000_000_000;
const maxUsageBoundaries = 32;
const msPattern = /^\d+$/;
const agentIdPattern = /^[^\s\x00-\x1f\x7f]{1,128}$/;

export type DashboardPorts = {
  pf: Pf;
  cwd: string;
  state: string;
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
  const before = { ...workflow.before };
  for (const [project, counts] of Object.entries(timers.before)) {
    const other = before[project];
    before[project] = {
      runs: counts.runs + (other?.runs ?? 0),
      done: counts.done + (other?.done ?? 0),
    };
  }
  return {
    ...timers,
    runs: [...workflow.runs, ...timers.runs].sort((a, b) => b.at - a.at || b.id.localeCompare(a.id)),
    recent: { ...workflow.recent, ...timers.recent },
    before,
  };
}

export function dashboardPages({
  pf, cwd, state, builtin, services, harnessAccounts, harnessQuota, now = Date.now,
}: DashboardPorts): PageBindings {
  const { store } = services.sessions;
  const liveState = (id: string) => sessionLiveState(services.sessions, id);
  const placeOf = (hub: string, wi: string) => runPlaceOf(services.cells(), hub, wi);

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

  function sessionSource(): DashboardTimersSource {
    const workspaceProjects = services.workspaceProjects();
    const { agentName, timerName } = agentMeta();
    return {
      state,
      store,
      liveState,
      workspaceOf: dir => services.workspaceOf(dir),
      workspaceProjects,
      stepOf: services.stepOf,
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
      waiting: async profile => waitingTickets(await services.hubs.get(profile)?.cardFacts?.()),
    },
  });

  const readTeam = createTeamLinks((profile, params, timeoutMs) => pf.hub('dashboard links', { profile, cwd },
    ({ hub }) => hub.dashboardLinks(params), { timeoutMs }), now);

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
    'GET /api/dashboard/runs': handle(['from', 'to', 'before', 'agent'], ({ url }) => {
      const q = url.searchParams;
      if (q.has('agent')) {
        if (q.has('from') || q.has('to') || q.has('before')) {
          throw new HttpError(400, 'agent 不能和时间参数一起传。');
        }
        const agent = parseAgent(q);
        return dashboardRuns(sessionSource(), { agent });
      }
      const range = parseRange(q, true);
      return dashboardRuns(sessionSource(), range);
    }),

    'GET /api/dashboard/turns': handle(['from', 'to'], ({ url }) => {
      const range = parseRange(url.searchParams);
      return dashboardTurns(sessionSource(), range);
    }),

    'GET /api/dashboard/quota': handle([], () => dashboardQuota({ accounts: harnessAccounts, quota: harnessQuota })),

    'GET /api/dashboard/tasks': handle(['from', 'to', 'before'], ({ url }) => {
      const range = parseRange(url.searchParams, true);
      const source = sessionSource();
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

    'GET /api/dashboard/links': handle(['from', 'to'], ({ url }) => {
      const { from, to } = parseRange(url.searchParams);
      const source: DashboardSessionSource & Pick<DashboardTimersSource, 'timerName'> = sessionSource();
      const snapshot = readSessionSnapshot(state, store);
      const { runs } = collectAgentRuns(source, snapshot, now());
      return dashboardLinks({
        runs,
        letters: services.mailbox.all(),
        from,
        to,
        heir: snapshot.chains.tailOf,
        timerName: id => source.timerName(id),
        session: id => sessionSummary(store.sessions.get(id), source),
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

    'GET /api/dashboard/usage': handle(['at'], ({ url }) => {
      const boundaries = parseUsageBoundaries(url.searchParams);
      return dashboardUsage(sessionSource(), boundaries);
    }),
  };
}
