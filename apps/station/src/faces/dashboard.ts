import {
  RunsScope,
  type LinksReply, type QuotaReply, type RunsReply, type TasksReply, type TeamReply,
  type TicketsReply, type TrailReply, type TurnsReply, type WorkReply,
} from '@polyforge/contract';
import { dashboardUsage, type DashboardUsageSource } from '@polyforge/session/host';
import { scopePairs, type WorkspaceScope } from '@polyforge/workspace';
import { HttpError, json, queryKeys, type Data } from '../http.ts';
import type { StationServices } from '../services.ts';
import type { PageBindings, PageHandler } from './page.ts';

export type DashboardUsageDeps = {
  state: string;
  services: Pick<StationServices, 'sessions' | 'cells'>;
  scope: WorkspaceScope;
  workspaceOf(cwd: string): string | undefined;
};

const maxUsageBoundaries = 32;

const answer = (reply: (query: URLSearchParams) => Data): PageHandler =>
  call => json(call.res, 200, reply(call.url.searchParams));

function parseUsageBoundaries(query: URLSearchParams): number[] {
  queryKeys(query, ['at']);
  const raw = query.get('at');
  if (!raw) throw new HttpError(400, 'at 须为 2 到 32 个递增的毫秒时间戳。');
  const parts = raw.split(',');
  if (parts.length < 2 || parts.length > maxUsageBoundaries) {
    throw new HttpError(400, 'at 须为 2 到 32 个递增的毫秒时间戳。');
  }
  const boundaries: number[] = [];
  for (const part of parts) {
    const value = Number(part);
    if (!part || !Number.isSafeInteger(value)) {
      throw new HttpError(400, 'at 须为 2 到 32 个递增的毫秒时间戳。');
    }
    if (boundaries.length > 0 && value <= boundaries[boundaries.length - 1]!) {
      throw new HttpError(400, 'at 须为严格递增的毫秒时间戳。');
    }
    boundaries.push(value);
  }
  return boundaries;
}

function buildUsageSource(deps: DashboardUsageDeps, pairs: readonly { workspace: string; profile: string; project: string }[]): DashboardUsageSource {
  const byWorkspace = new Map<string, string[]>();
  for (const { workspace, profile, project } of pairs) {
    const list = byWorkspace.get(workspace) ?? [];
    list.push(`${profile}/${project}`);
    byWorkspace.set(workspace, list);
  }
  const agentNames = new Map(deps.services.sessions.agents.read().agents.map(agent => [agent.id, agent.name]));
  return {
    state: deps.state,
    store: deps.services.sessions.store,
    agentName: id => agentNames.get(id),
    workspaceProjects(cwd) {
      const root = deps.workspaceOf(cwd);
      return root ? (byWorkspace.get(root) ?? []) : [];
    },
    stepOf(id) {
      for (const [hub, { guard }] of deps.services.cells()) {
        const place = guard.placeOfSession(id);
        if (place) return { hub, wi: place.wi };
      }
      return undefined;
    },
    placeOf(hub, wi) {
      const guard = deps.services.cells().get(hub)?.guard;
      if (!guard) return undefined;
      if (hub === RunsScope.hub) {
        return guard.list().find(row => row.wi === wi)?.lane.boundTo as string | undefined;
      }
      const place = guard.placeOf(wi);
      return place ? `${hub}/${place.project}` : undefined;
    },
  };
}

function usageHandler(deps: DashboardUsageDeps): PageHandler {
  return async call => {
    const boundaries = parseUsageBoundaries(call.url.searchParams);
    call.verify();
    const pairs = await scopePairs(deps.scope, undefined) ?? [];
    json(call.res, 200, dashboardUsage(buildUsageSource(deps, pairs), boundaries));
  };
}

export function dashboardPages(deps: DashboardUsageDeps): PageBindings {
  return {
    'GET /api/dashboard/runs': answer((): RunsReply => ({ runs: [], before: {} })),
    'GET /api/dashboard/turns': answer((): TurnsReply => ({ runs: [], turns: [] })),
    'GET /api/dashboard/quota': answer((): QuotaReply => ({ accounts: [] })),
    'GET /api/dashboard/tasks': answer((): TasksReply => ({ runs: [], recent: {}, before: {} })),
    'GET /api/dashboard/links': answer((): LinksReply => ({ nodes: [], starts: [], letters: [] })),
    'GET /api/dashboard/tickets': answer((query): TicketsReply =>
      ({ profile: query.get('profile') ?? '', people: {}, projects: [], tickets: [], before: {} })),
    'GET /api/dashboard/work': answer((): WorkReply => ({ since: Date.now(), work: [] })),
    'GET /api/dashboard/ticket': answer((): TrailReply => ({ rows: [] })),
    'GET /api/dashboard/team': answer((): TeamReply => ({ people: [], nodes: [], starts: [], letters: [] })),
    'GET /api/dashboard/usage': usageHandler(deps),
  };
}
