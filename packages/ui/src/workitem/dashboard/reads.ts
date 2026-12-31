import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  UsageReply,
  WorkReply,
} from '@polyforge/contract';
import { HostError, readDashboard, usePolledRead } from '@polyforge/ui/kit/browser';
import type {
  DashboardPage,
  DashboardRange,
  DashboardReads,
  DashboardScope,
  HubOption,
  HubTicketsSlice,
  ReadSlice,
  UsageReadReply,
} from './board.ts';
import { timeBuckets, timeRange } from './charts/buckets.ts';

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
  usage: (at: readonly number[]) =>
    `/api/dashboard/usage?at=${at.join(',')}`,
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

type HubPoller = {
  refresh: () => void;
  stop: () => void;
};

function startHubPoller(
  profile: string,
  range: DashboardRange,
  scope: DashboardScope,
  key: string,
  setEntries: (updater: (current: Readonly<Record<string, HubEntryState>>) => Readonly<Record<string, HubEntryState>>) => void,
): HubPoller {
  let controller = new AbortController();
  let stopped = false;
  let busy = false;

  const run = async (force = false) => {
    if (stopped) return;
    if (busy) {
      if (!force) return;
      controller.abort();
      controller = new AbortController();
    }
    const signal = controller.signal;
    busy = true;
    setEntries(current => ({
      ...current,
      [profile]: current[profile]?.key === key
        ? { ...current[profile]!, reading: true }
        : { key, reading: true },
    }));
    const { from, to, before } = timeRange(range, Date.now());
    const path = dashApi.tickets(profile, from, to, before, scope);
    try {
      const value = await readTyped<TicketsReply>(path, signal);
      if (signal.aborted) return;
      setEntries(current => ({ ...current, [profile]: { key, value, reading: false } }));
    } catch (error) {
      if (signal.aborted) return;
      const hostError = error instanceof HostError ? error : new HostError('无法读取工单数据。');
      setEntries(current => ({
        ...current,
        [profile]: {
          key,
          value: current[profile]?.key === key ? current[profile]?.value : undefined,
          error: hostError,
          reading: false,
        },
      }));
    } finally {
      if (controller.signal === signal) busy = false;
    }
  };

  const tick = () => {
    if (document.visibilityState === 'visible') void run();
  };
  if (document.visibilityState === 'visible') void run();
  const timer = setInterval(tick, pollEveryMs);
  document.addEventListener('visibilitychange', tick);

  return {
    refresh: () => void run(true),
    stop: () => {
      stopped = true;
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    },
  };
}

function useHubTickets(
  hubs: readonly HubOption[],
  enabled: boolean,
  range: DashboardRange,
  scope: DashboardScope,
  teamHub: string | undefined,
): readonly HubTicketsSlice[] {
  const activeHubs = useMemo(() => {
    if (!enabled) return [];
    const readable = hubs.filter(item => !item.problem);
    if (scope === 'team') return readable.filter(item => item.profile === teamHub && !item.builtin);
    return readable;
  }, [hubs, enabled, scope, teamHub]);

  const [entries, setEntries] = useState<Readonly<Record<string, HubEntryState>>>({});
  const pollers = useRef(new Map<string, HubPoller>());

  const activeKeys = useMemo(
    () => activeHubs.map(hub => ({ hub, key: `${range}:${scope}:${hub.profile}` })),
    [activeHubs, range, scope],
  );
  const signature = activeKeys.map(item => item.key).join('\0');

  useEffect(() => {
    const wanted = new Set(activeKeys.map(item => item.key));
    for (const [key, poller] of pollers.current) {
      if (wanted.has(key)) continue;
      poller.stop();
      pollers.current.delete(key);
    }
    for (const { hub, key } of activeKeys) {
      if (pollers.current.has(key)) continue;
      pollers.current.set(key, startHubPoller(hub.profile, range, scope, key, setEntries));
    }
  }, [signature]);

  useEffect(() => () => {
    for (const poller of pollers.current.values()) poller.stop();
    pollers.current.clear();
  }, []);

  const retryHub = useCallback((key: string) => {
    pollers.current.get(key)?.refresh();
  }, []);

  return useMemo(() => activeKeys.map(({ hub, key }) => {
    const state = entries[hub.profile];
    const current = state?.key === key ? state : undefined;
    return {
      profile: hub.profile,
      name: hub.name,
      builtin: hub.builtin,
      value: current?.value,
      error: current?.error,
      reading: current?.reading ?? true,
      refresh: () => retryHub(key),
    };
  }), [activeKeys, entries, retryHub]);
}

function readRuns(key: string, signal: AbortSignal): Promise<RunsReply> {
  const { from, to, before } = timeRange(key as DashboardRange, Date.now());
  return readTyped<RunsReply>(dashApi.runs({ from, to, before }), signal);
}

function readAgentRuns(key: string, signal: AbortSignal): Promise<RunsReply> {
  return readTyped<RunsReply>(dashApi.runs({ agent: key }), signal);
}

function readTurns(key: string, signal: AbortSignal): Promise<TurnsReply> {
  const { from, to } = timeRange(key as DashboardRange, Date.now());
  return readTyped<TurnsReply>(dashApi.turns(from, to), signal);
}

function readQuota(_key: string, signal: AbortSignal): Promise<QuotaReply> {
  return readTyped<QuotaReply>(dashApi.quota(), signal);
}

function readTasks(key: string, signal: AbortSignal): Promise<TasksReply> {
  const { from, to, before } = timeRange(key as DashboardRange, Date.now());
  return readTyped<TasksReply>(dashApi.tasks(from, to, before), signal);
}

function readLinks(key: string, signal: AbortSignal): Promise<LinksReply> {
  const { from, to } = timeRange(key as DashboardRange, Date.now());
  return readTyped<LinksReply>(dashApi.links(from, to), signal);
}

function readWork(key: string, signal: AbortSignal): Promise<WorkReply> {
  const { from, to } = timeRange(key as DashboardRange, Date.now());
  return readTyped<WorkReply>(dashApi.work(from, to), signal);
}

function readTeam(key: string, signal: AbortSignal): Promise<TeamReply> {
  const sep = key.indexOf(':');
  const range = key.slice(0, sep) as DashboardRange;
  const profile = key.slice(sep + 1);
  const { from, to } = timeRange(range, Date.now());
  return readTyped<TeamReply>(dashApi.team(profile, from, to), signal);
}

function bucketEdges(buckets: readonly { from: number; to: number }[]): number[] {
  return [...buckets.map(bucket => bucket.from), buckets[buckets.length - 1]!.to];
}

export function usageBoundaries(range: DashboardRange, now: number = Date.now()): number[] {
  return bucketEdges(timeBuckets(range, now));
}

async function readUsage(key: string, signal: AbortSignal): Promise<UsageReadReply> {
  const buckets = timeBuckets(key as DashboardRange, Date.now());
  const reply = await readTyped<UsageReply>(dashApi.usage(bucketEdges(buckets)), signal);
  return { ...reply, buckets };
}

export function useDashboardReads(input: {
  enabled: boolean;
  page: DashboardPage;
  scope: DashboardScope;
  range: DashboardRange;
  hubs: readonly HubOption[];
  teamHub?: string;
  agent?: string;
}): DashboardReads {
  const { enabled, page, scope, range, hubs, teamHub, agent } = input;
  const needRuns = enabled && (page === 'overview' || page === 'agents');
  const needAgentRuns = enabled && page === 'agents' && Boolean(agent);
  const needTurns = enabled && (page === 'overview' || page === 'agents');
  const needQuota = enabled && (page === 'overview' || page === 'usage');
  const needTasks = enabled && (page === 'overview' || page === 'tasks');
  const needLinks = enabled && (page === 'overview' || (page === 'links' && scope === 'mine'));
  const needWork = enabled && (page === 'overview' || (page === 'tickets' && scope === 'mine') || (page === 'links' && scope === 'mine') || page === 'usage');
  const needTickets = enabled && (page === 'overview' || page === 'tickets' || (page === 'links' && scope === 'mine') || page === 'team' || page === 'usage');
  const needTeam = enabled && (page === 'links' || page === 'team') && scope === 'team' && Boolean(teamHub);
  const needUsage = enabled && page === 'usage';

  const runsKey = needRuns ? range : undefined;
  const agentRunsKey = needAgentRuns ? agent : undefined;
  const turnsKey = needTurns ? 'today' : undefined;
  const quotaKey = needQuota ? 'quota' : undefined;
  const tasksKey = needTasks ? range : undefined;
  const linksKey = needLinks ? range : undefined;
  const workKey = needWork ? range : undefined;
  const teamKey = needTeam && teamHub ? `${range}:${teamHub}` : undefined;
  const usageKey = needUsage ? range : undefined;

  const runs = usePolledRead<RunsReply>(runsKey, readRuns, pollEveryMs) as ReadSlice<RunsReply>;
  const agentRuns = usePolledRead<RunsReply>(agentRunsKey, readAgentRuns, pollEveryMs) as ReadSlice<RunsReply>;
  const turns = usePolledRead<TurnsReply>(turnsKey, readTurns, pollEveryMs) as ReadSlice<TurnsReply>;
  const quota = usePolledRead<QuotaReply>(quotaKey, readQuota, pollEveryMs) as ReadSlice<QuotaReply>;
  const tasks = usePolledRead<TasksReply>(tasksKey, readTasks, pollEveryMs) as ReadSlice<TasksReply>;
  const links = usePolledRead<LinksReply>(linksKey, readLinks, pollEveryMs) as ReadSlice<LinksReply>;
  const work = usePolledRead<WorkReply>(workKey, readWork, pollEveryMs) as ReadSlice<WorkReply>;
  const team = usePolledRead<TeamReply>(teamKey, readTeam, pollEveryMs) as ReadSlice<TeamReply>;
  const usage = usePolledRead<UsageReadReply>(usageKey, readUsage, pollEveryMs) as ReadSlice<UsageReadReply>;
  const tickets = useHubTickets(hubs, needTickets, range, scope, teamHub);

  return useMemo(() => ({
    runs,
    agentRuns,
    turns,
    quota,
    tasks,
    links,
    work,
    team,
    usage,
    tickets,
  }), [runs, agentRuns, turns, quota, tasks, links, work, team, usage, tickets]);
}
