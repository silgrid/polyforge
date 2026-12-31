import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  DashboardItem,
  LinksReply,
  QuotaReply,
  RunsReply,
  TasksReply,
  TeamReply,
  TicketsReply,
  TrailReply,
  TurnsReply,
  WorkReply,
} from '@polyforge/contract';
import { HostError, readDashboard, usePoll, usePolledRead } from '@polyforge/ui/kit/browser';
import type {
  DashboardPage,
  DashboardRange,
  DashboardReads,
  DashboardScope,
  HubOption,
  HubTicketsSlice,
  ReadSlice,
} from './board.ts';
import { rangeBounds } from './board.ts';

export const pollEveryMs = 30_000;

function query(values: Record<string, string | number | undefined>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== '') params.set(key, String(value));
  }
  return params.toString();
}

export const dashApi = {
  runs: (params: { from?: number; to?: number; before?: number; agent?: string }) =>
    `/api/dashboard/runs?${query(params)}`,
  turns: (from: number, to: number) =>
    `/api/dashboard/turns?${query({ from, to })}`,
  quota: () => '/api/dashboard/quota',
  tasks: (from: number, to: number, before: number) =>
    `/api/dashboard/tasks?${query({ from, to, before })}`,
  links: (from: number, to: number) =>
    `/api/dashboard/links?${query({ from, to })}`,
  tickets: (profile: string, from: number, to: number, before: number, scope: DashboardScope) =>
    `/api/dashboard/tickets?${query({ profile, from, to, before, scope })}`,
  work: (from: number, to: number) =>
    `/api/dashboard/work?${query({ from, to })}`,
  ticket: (hub: string, wi: string) =>
    `/api/dashboard/ticket?${query({ hub, wi })}`,
  team: (profile: string, from: number, to: number) =>
    `/api/dashboard/team?${query({ profile, from, to })}`,
  agents: (profile: string) =>
    `/api/dashboard/agents?${query({ profile })}`,
  item: (profile: string, wi: string) =>
    `/api/dashboard/item?${query({ profile, wi })}`,
};

async function readTyped<T>(path: string, signal: AbortSignal): Promise<T> {
  return await readDashboard(path, signal) as T;
}

export async function readTrail(hub: string, wi: string, signal: AbortSignal): Promise<TrailReply> {
  return readTyped<TrailReply>(dashApi.ticket(hub, wi), signal);
}

export async function readTicketItem(profile: string, wi: string, signal: AbortSignal): Promise<DashboardItem> {
  const data = await readDashboard(dashApi.item(profile, wi), signal) as Partial<DashboardItem>;
  if (!data.item) throw new HostError('主机返回的详情与所选工单不符。');
  return data as DashboardItem;
}

type HubEntryState = {
  key: string;
  value?: TicketsReply;
  error?: HostError;
  reading: boolean;
};

function useHubTickets(
  hubs: readonly HubOption[],
  enabled: boolean,
  range: DashboardRange,
  scope: DashboardScope,
  teamHub: string | undefined,
  token: number,
): readonly HubTicketsSlice[] {
  const activeHubs = useMemo(() => {
    if (!enabled) return [];
    if (scope === 'team') return hubs.filter(item => item.profile === teamHub && !item.builtin);
    return [...hubs];
  }, [hubs, enabled, scope, teamHub]);

  const [entries, setEntries] = useState<Readonly<Record<string, HubEntryState>>>({});
  const [retries, setRetries] = useState<Readonly<Record<string, number>>>({});

  const retryHub = useCallback((profile: string) => {
    setRetries(current => ({ ...current, [profile]: (current[profile] ?? 0) + 1 }));
  }, []);

  const readHub = useCallback(async (hub: HubOption, key: string, signal: AbortSignal) => {
    setEntries(current => ({
      ...current,
      [hub.profile]: current[hub.profile]?.key === key
        ? { ...current[hub.profile]!, reading: true }
        : { key, reading: true },
    }));
    const { from, to, before } = rangeBounds(range, Date.now());
    const path = dashApi.tickets(hub.profile, from, to, before, scope);
    try {
      const value = await readTyped<TicketsReply>(path, signal);
      if (signal.aborted) return;
      setEntries(current => ({ ...current, [hub.profile]: { key, value, reading: false } }));
    } catch (error) {
      if (signal.aborted) return;
      const hostError = error instanceof HostError ? error : new HostError('无法读取工单数据。');
      setEntries(current => ({
        ...current,
        [hub.profile]: {
          key,
          value: current[hub.profile]?.key === key ? current[hub.profile]?.value : undefined,
          error: hostError,
          reading: false,
        },
      }));
    }
  }, [range, scope]);

  const hubSignature = activeHubs.map(item => `${item.profile}:${retries[item.profile] ?? 0}`).join('|');

  usePoll(useCallback(async (signal: AbortSignal) => {
    if (!activeHubs.length) return;
    await Promise.all(activeHubs.map(hub => {
      const key = `${hub.profile}:${range}:${scope}`;
      return readHub(hub, key, signal);
    }));
  }, [activeHubs, range, scope, readHub]), activeHubs.length ? pollEveryMs : undefined, [hubSignature, range, scope, token]);

  useEffect(() => {
    if (!activeHubs.length) return;
    const activeSet = new Set(activeHubs.map(item => item.profile));
    setEntries(current => {
      const kept: Record<string, HubEntryState> = {};
      for (const [profile, entry] of Object.entries(current)) {
        if (activeSet.has(profile)) kept[profile] = entry;
      }
      return kept;
    });
  }, [activeHubs]);

  return useMemo(() => activeHubs.map(hub => {
    const key = `${hub.profile}:${range}:${scope}`;
    const state = entries[hub.profile];
    const current = state?.key === key ? state : undefined;
    return {
      profile: hub.profile,
      name: hub.name,
      builtin: hub.builtin,
      value: current?.value,
      error: current?.error,
      reading: current?.reading ?? true,
      refresh: () => retryHub(hub.profile),
    };
  }), [activeHubs, entries, range, scope, retryHub]);
}

function readRuns(_key: string, signal: AbortSignal): Promise<RunsReply> {
  const [mode, value] = _key.split(':', 2);
  if (mode === 'agent') return readTyped<RunsReply>(dashApi.runs({ agent: value }), signal);
  const { from, to, before } = rangeBounds(value as DashboardRange, Date.now());
  return readTyped<RunsReply>(dashApi.runs({ from, to, before }), signal);
}

function readTurns(_key: string, signal: AbortSignal): Promise<TurnsReply> {
  const { from, to } = rangeBounds('today', Date.now());
  return readTyped<TurnsReply>(dashApi.turns(from, to), signal);
}

function readQuota(_key: string, signal: AbortSignal): Promise<QuotaReply> {
  return readTyped<QuotaReply>(dashApi.quota(), signal);
}

function readTasks(key: string, signal: AbortSignal): Promise<TasksReply> {
  const { from, to, before } = rangeBounds(key as DashboardRange, Date.now());
  return readTyped<TasksReply>(dashApi.tasks(from, to, before), signal);
}

function readLinks(key: string, signal: AbortSignal): Promise<LinksReply> {
  const { from, to } = rangeBounds(key as DashboardRange, Date.now());
  return readTyped<LinksReply>(dashApi.links(from, to), signal);
}

function readWork(key: string, signal: AbortSignal): Promise<WorkReply> {
  const { from, to } = rangeBounds(key as DashboardRange, Date.now());
  return readTyped<WorkReply>(dashApi.work(from, to), signal);
}

function readTeam(key: string, signal: AbortSignal): Promise<TeamReply> {
  const [profile, range] = key.split(':', 2);
  const { from, to } = rangeBounds(range as DashboardRange, Date.now());
  return readTyped<TeamReply>(dashApi.team(profile!, from, to), signal);
}

export function useDashboardReads(input: {
  enabled: boolean;
  page: DashboardPage;
  scope: DashboardScope;
  range: DashboardRange;
  hubs: readonly HubOption[];
  teamHub?: string;
  agent?: string;
  token: number;
}): DashboardReads {
  const { enabled, page, scope, range, hubs, teamHub, agent, token } = input;
  const needRuns = enabled && (page === 'overview' || page === 'agents');
  const needTurns = enabled && (page === 'overview' || page === 'agents');
  const needQuota = enabled && page === 'overview';
  const needTasks = enabled && (page === 'overview' || page === 'tasks');
  const needLinks = enabled && (page === 'overview' || (page === 'links' && scope === 'mine'));
  const needWork = enabled && (page === 'overview' || (page === 'tickets' && scope === 'mine') || (page === 'links' && scope === 'mine'));
  const needTickets = enabled && (page === 'overview' || page === 'tickets');
  const needTeam = enabled && page === 'links' && scope === 'team' && Boolean(teamHub);

  const runsKey = needRuns ? (page === 'agents' && agent ? `agent:${agent}` : `range:${range}`) : undefined;
  const turnsKey = needTurns ? 'today' : undefined;
  const quotaKey = needQuota ? 'quota' : undefined;
  const tasksKey = needTasks ? range : undefined;
  const linksKey = needLinks ? range : undefined;
  const workKey = needWork ? range : undefined;
  const teamKey = needTeam && teamHub ? `${teamHub}:${range}` : undefined;

  const runs = usePolledRead<RunsReply>(runsKey, readRuns, pollEveryMs, token) as ReadSlice<RunsReply>;
  const turns = usePolledRead<TurnsReply>(turnsKey, readTurns, pollEveryMs, token) as ReadSlice<TurnsReply>;
  const quota = usePolledRead<QuotaReply>(quotaKey, readQuota, pollEveryMs, token) as ReadSlice<QuotaReply>;
  const tasks = usePolledRead<TasksReply>(tasksKey, readTasks, pollEveryMs, token) as ReadSlice<TasksReply>;
  const links = usePolledRead<LinksReply>(linksKey, readLinks, pollEveryMs, token) as ReadSlice<LinksReply>;
  const work = usePolledRead<WorkReply>(workKey, readWork, pollEveryMs, token) as ReadSlice<WorkReply>;
  const team = usePolledRead<TeamReply>(teamKey, readTeam, pollEveryMs, token) as ReadSlice<TeamReply>;
  const tickets = useHubTickets(hubs, needTickets, range, scope, teamHub, token);

  return useMemo(() => ({
    runs,
    turns,
    quota,
    tasks,
    links,
    work,
    team,
    tickets,
  }), [runs, turns, quota, tasks, links, work, team, tickets]);
}
