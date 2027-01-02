import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import type { AccountQuota, AgentsReply, CellRef, Harness, RunState, Workspace } from '@polyforge/contract';
import { cellLabel, useNow, usePhone, type OpenWorkItem } from '@polyforge/ui/kit/browser';
import { Button, EmptyState, ErrorDetail, Loading } from '@polyforge/ui/kit/components';
import type { ClientState, SettingsPage, SettingsTarget } from '@polyforge/ui/kit/state';
import type { AgentContact } from './AgentsPage.tsx';
import {
  dashboardPages, followProjectFilter, pageScope,
  type DashboardFilter, type DashboardNavigateIntent, type DashboardPage, type DashboardPageProps,
  type DashboardRange, type DashboardReads, type DashboardScope, type DashboardWaitingAsk,
  type DashboardWaitingSession, type DrawerContent, type DrawerTicketEntry, type HubOption,
  type HubTicketsSlice,
} from './board.ts';
import { ChartTipProvider, timeRange } from './charts/index.ts';
import { Drawer } from './Drawer.tsx';
import { Filters } from './Filters.tsx';
import { Agents } from './pages/Agents.tsx';
import { Links } from './pages/Links.tsx';
import { Overview } from './pages/Overview.tsx';
import { Tasks } from './pages/Tasks.tsx';
import { Team } from './pages/Team.tsx';
import { Tickets } from './pages/Tickets.tsx';
import { Usage } from './pages/Usage.tsx';
import { useDashboardReads } from './reads.ts';
import './dashboard.css';

type SavedKeys = 'dashboardAihub' | 'dashboardTab' | 'dashboardRange' | 'dashboardScope';

export type DashboardViewProps = {
  blocked?: string;
  connectionAction?: { label: string; run: () => void };
  cells?: readonly CellRef[];
  cellsError?: string;
  workspaces: readonly Workspace[];
  readAgents?: () => Promise<AgentsReply>;
  agent?: string;
  onClearAgent: () => void;
  liveAgentCount: number;
  waitingAsks: readonly DashboardWaitingAsk[];
  waitingSessions: readonly DashboardWaitingSession[];
  openSettings: (page: SettingsPage, target?: SettingsTarget) => void;
  onOpenWorkItem?: OpenWorkItem;
  onOpenSession: (sessionId: string) => void;
  onWrite: (to: AgentContact, anchor: HTMLElement) => void;
  renderSessionMark: (harness: Harness, state?: RunState) => ReactNode;
  renderQuotaMeters: (account?: AccountQuota) => ReactNode;
  quotaAge: (account?: AccountQuota, now?: number) => { text: string; stale: boolean };
  saved: Pick<ClientState, SavedKeys>;
  save: (patch: Partial<Pick<ClientState, SavedKeys>>) => void;
};

const navPaths: Readonly<Record<DashboardPage, string>> = {
  overview: 'M2.5 13.2h11M4 10.8V7.6m4 3.2V3m4 7.8V5.8',
  tickets: 'M4 5v6m2-2.7c3.2 0 5-1.7 5-3.3M4 5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm0 9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm7-9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z',
  tasks: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM8 5v3.2l2.2 1.4',
  agents: 'M3 5.5h10v7H3zM8 5.5V3M6.8 3h2.4M6.2 8.2v1.4M9.8 8.2v1.4M1.4 8v2.2M14.6 8v2.2',
  links: 'M3.6 5.4a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2Zm8.8 4.2a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2Zm-8.8 4.2a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2ZM5.1 4.4l5.8 2.9m0 1.4-5.8 2.9',
  team: 'M6 7.4a2.3 2.3 0 1 0 0-4.6 2.3 2.3 0 0 0 0 4.6Zm-4.2 5.8c0-2.3 1.9-3.8 4.2-3.8s4.2 1.5 4.2 3.8M10.6 3.1a2.2 2.2 0 0 1 0 4.1m1.2 2.6c1.5.5 2.4 1.7 2.4 3.4',
  usage: 'M2.4 11.6a5.9 5.9 0 1 1 11.2 0M8 9.6l2.6-3.4M8 10.6a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z',
};

const cellStates: Readonly<Record<string, string>> = { invalid: '配置无效', removed: '已移除', pending: '待应用' };

function NavIcon({ page }: { page: DashboardPage }) {
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={navPaths[page]} /></svg>;
}

function hubProblem(
  baseProblem: string | undefined,
  sliceError: boolean,
  issueReason: string | undefined,
): { problem: string; problemKind: 'down' | 'old' } | undefined {
  if (baseProblem) return { problem: baseProblem, problemKind: 'down' };
  if (sliceError) return { problem: '读取失败', problemKind: 'down' };
  if (issueReason === 'old') return { problem: '版本过低', problemKind: 'old' };
  if (issueReason) return { problem: '读取失败', problemKind: 'down' };
  return undefined;
}

function buildWorkspaceProjects(workspaces: readonly Workspace[]): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const space of workspaces) {
    for (const binding of space.bindings) {
      const set = map.get(binding.profile) ?? new Set<string>();
      for (const name of binding.projects) set.add(name);
      map.set(binding.profile, set);
    }
  }
  return map;
}

function buildBaseHubs(
  cells: readonly CellRef[] | undefined,
  workspaceProjects: ReadonlyMap<string, ReadonlySet<string>>,
): HubOption[] {
  return (cells ?? [])
    .filter(cell => !cell.placeholder)
    .map(cell => {
      const bound = [...(workspaceProjects.get(cell.profile) ?? [])];
      const problem = cell.state !== 'serving' && cell.state !== 'degraded'
        ? (cellStates[cell.state] ?? cell.state)
        : undefined;
      return {
        profile: cell.profile,
        name: cellLabel(cells, cell.profile),
        builtin: Boolean(cell.builtin),
        projects: bound,
        boundProjects: bound,
        ...(problem ? { problem } : {}),
      };
    });
}

function mergeKnownProjects(
  current: Readonly<Record<string, readonly string[]>>,
  slices: readonly HubTicketsSlice[],
): Readonly<Record<string, readonly string[]>> {
  const updates: Record<string, string[]> = {};
  for (const slice of slices) {
    const incoming = slice.value?.projects;
    if (!incoming?.length) continue;
    updates[slice.profile] = incoming;
  }
  if (!Object.keys(updates).length) return current;
  let changed = false;
  const next: Record<string, readonly string[]> = { ...current };
  for (const [profile, incoming] of Object.entries(updates)) {
    const seen = new Set(current[profile] ?? []);
    let added = false;
    for (const name of incoming) {
      if (!seen.has(name)) {
        seen.add(name);
        added = true;
      }
    }
    if (added) {
      next[profile] = [...seen];
      changed = true;
    }
  }
  return changed ? next : current;
}

function countOpenTickets(slices: readonly HubTicketsSlice[]): number {
  let total = 0;
  for (const slice of slices) {
    for (const ticket of slice.value?.tickets ?? []) {
      if (ticket.at === 'doing' || ticket.at === 'waiting') total++;
    }
  }
  return total;
}

function mergeHubs(
  baseHubs: readonly HubOption[],
  knownProjects: Readonly<Record<string, readonly string[]>>,
  slices: readonly HubTicketsSlice[],
): HubOption[] {
  return baseHubs.map(hub => {
    const slice = slices.find(item => item.profile === hub.profile);
    const merged = new Set<string>([
      ...hub.projects,
      ...(knownProjects[hub.profile] ?? []),
      ...(slice?.value?.projects ?? []),
    ]);
    const issue = hubProblem(hub.problem, Boolean(slice?.error), slice?.value?.issue?.reason);
    return {
      ...hub,
      projects: [...merged],
      ...(issue ?? {}),
    };
  });
}

function nextDrawerTicket(current: DrawerContent | undefined, entry: DrawerTicketEntry): DrawerContent {
  return {
    kind: 'ticket',
    hub: entry.hub,
    id: entry.ticket.id,
    fallback: entry,
    back: current && current.kind === 'list' ? current : undefined,
  };
}

function DashboardNav({
  headingId, phone, page, myOpenTickets, liveAgentCount, openPage,
}: {
  headingId: string;
  phone: boolean;
  page: DashboardPage;
  myOpenTickets: number;
  liveAgentCount: number;
  openPage: (next: DashboardPage) => void;
}) {
  const navRef = useRef<HTMLDivElement>(null);
  const navCentred = useRef<{ page: DashboardPage; left: number }>(undefined);

  useLayoutEffect(() => {
    if (!phone) {
      navCentred.current = undefined;
      return;
    }
    const list = navRef.current;
    const active = list?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!list || !active) return;
    const scrolledByHand = navCentred.current?.page === page && navCentred.current.left !== list.scrollLeft;
    if (scrolledByHand) return;
    const offset = active.getBoundingClientRect().left - list.getBoundingClientRect().left;
    const target = list.scrollLeft + offset - (list.clientWidth - active.clientWidth) / 2;
    list.scrollLeft = Math.max(0, Math.min(target, list.scrollWidth - list.clientWidth));
    navCentred.current = { page, left: list.scrollLeft };
  }, [phone, page, myOpenTickets, liveAgentCount]);

  return <nav className="board-nav" aria-label="大盘">
    <h1 id={headingId}>大盘</h1>
    <div ref={navRef}>
      {dashboardPages.map(item => {
        const badge = item.id === 'tickets' ? myOpenTickets : item.id === 'agents' ? liveAgentCount : 0;
        return <button
          key={item.id}
          type="button"
          aria-current={page === item.id ? 'page' : undefined}
          onClick={() => openPage(item.id)}
        >
          <NavIcon page={item.id} />
          <span>{item.label}</span>
          {badge > 0 && <small>{badge}</small>}
        </button>;
      })}
    </div>
  </nav>;
}

type DashboardPageBodyProps = {
  view: DashboardViewProps;
  scrollRef: RefObject<HTMLDivElement | null>;
  page: DashboardPage;
  teamHub?: string;
  hubs: readonly HubOption[];
  filter: DashboardFilter;
  now: number;
  phone: boolean;
  reads: DashboardReads;
  focus?: string;
  clearFocus: () => void;
  openPage: (next: DashboardPage, intent?: DashboardNavigateIntent) => void;
  setDrawer: (content: DrawerContent) => void;
  setProject: (next: string) => void;
};

function DashboardPageBody({
  view, scrollRef, page, teamHub, hubs, filter, now, phone, reads, focus,
  clearFocus, openPage, setDrawer, setProject,
}: DashboardPageBodyProps) {
  const {
    cells, cellsError, readAgents, agent, onClearAgent, liveAgentCount, waitingAsks,
    waitingSessions, openSettings, onOpenWorkItem, onOpenSession, onWrite,
    renderSessionMark, renderQuotaMeters, quotaAge, saved, save,
  } = view;
  const { range, project, scope: activeScope } = filter;
  const teamHubOptions = useMemo(() => hubs.filter(item => !item.builtin), [hubs]);

  const handleRange = (next: DashboardRange) => save({ dashboardRange: next });
  const handleScope = (next: DashboardScope) => {
    const followed = followProjectFilter(project, next, hubs, teamHub);
    setProject(followed.project);
    const patch: Partial<Pick<ClientState, SavedKeys>> = { dashboardScope: next };
    if (followed.hub && followed.hub !== saved.dashboardAihub) patch.dashboardAihub = followed.hub;
    save(patch);
  };
  const handleHub = (next: string) => {
    setProject('');
    save({ dashboardAihub: next });
  };

  const pageProps: DashboardPageProps = {
    filter,
    now,
    phone,
    hubs,
    reads,
    readAgents,
    agent,
    onClearAgent,
    focus,
    onClearFocus: clearFocus,
    onNavigate: openPage,
    onOpenDrawer: setDrawer,
    onOpenSession,
    onOpenWorkItem,
    onWrite,
    openSettings,
    renderSessionMark,
    renderQuotaMeters,
    quotaAge,
    waitingAsks,
    waitingSessions,
  };

  const pageView = page === 'overview' ? <Overview {...pageProps} />
    : page === 'tickets' ? <Tickets {...pageProps} />
      : page === 'tasks' ? <Tasks {...pageProps} />
        : page === 'agents' ? <Agents {...pageProps} />
          : page === 'links' ? <Links {...pageProps} />
            : page === 'team' ? <Team {...pageProps} />
              : <Usage {...pageProps} />;

  const showCellsError = cells === undefined && Boolean(cellsError);
  const showCellsLoading = cells === undefined && !cellsError && (page === 'overview' || page === 'tickets' || page === 'team');

  return <div className="board-main">
    <Filters
      page={page}
      range={range}
      project={project}
      scope={activeScope}
      hub={teamHub}
      hubs={hubs}
      teamHubs={teamHubOptions}
      liveCount={liveAgentCount}
      onRange={handleRange}
      onProject={setProject}
      onScope={handleScope}
      onHub={handleHub}
      onLive={() => openPage('agents', { focus: 'live' })}
    />
    <div ref={scrollRef} className="board-scroll">
      <div className="board-grid">
        {showCellsError && <section className="tile" style={{ '--cols': 12 } as CSSProperties}>
          <ErrorDetail>{cellsError}</ErrorDetail>
        </section>}
        {showCellsLoading && <section className="tile" style={{ '--cols': 12 } as CSSProperties}>
          <Loading what="AIHub 列表" />
        </section>}
        {!(page === 'team' && cells === undefined) && pageView}
      </div>
    </div>
  </div>;
}

export function DashboardView(props: DashboardViewProps) {
  const {
    blocked, connectionAction, cells, workspaces, agent, liveAgentCount,
    waitingAsks, onOpenWorkItem, onOpenSession, renderSessionMark, saved, save,
  } = props;
  const phone = usePhone();
  const now = useNow(30_000);
  const page: DashboardPage = saved.dashboardTab ?? 'overview';
  const range: DashboardRange = saved.dashboardRange ?? '7d';
  const savedScope: DashboardScope = saved.dashboardScope ?? 'mine';
  const activeScope = pageScope(page, savedScope);
  const [project, setProject] = useState('');
  const [focus, setFocus] = useState<string>();
  const [drawer, setDrawer] = useState<DrawerContent>();
  const [knownProjects, setKnownProjects] = useState<Readonly<Record<string, readonly string[]>>>({});
  const [myOpenTickets, setMyOpenTickets] = useState(0);

  const rootRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const headingId = useId();

  useLayoutEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  const workspaceProjects = useMemo(() => buildWorkspaceProjects(workspaces), [workspaces]);
  const baseHubs = useMemo(() => buildBaseHubs(cells, workspaceProjects), [cells, workspaceProjects]);

  const teamHub = useMemo(() => {
    const external = baseHubs.filter(item => !item.builtin);
    if (!external.length) return undefined;
    return external.find(item => item.profile === saved.dashboardAihub)?.profile ?? external[0]!.profile;
  }, [baseHubs, saved.dashboardAihub]);

  const reads = useDashboardReads({
    enabled: !blocked,
    page,
    scope: activeScope,
    range,
    hubs: baseHubs,
    teamHub,
    agent,
  });

  useEffect(() => {
    setKnownProjects(current => mergeKnownProjects(current, reads.tickets));
  }, [reads.tickets]);

  useEffect(() => {
    if (activeScope !== 'mine') return;
    if (!reads.tickets.some(item => item.value !== undefined)) return;
    setMyOpenTickets(countOpenTickets(reads.tickets));
  }, [activeScope, reads.tickets]);

  const hubs = useMemo(() => mergeHubs(baseHubs, knownProjects, reads.tickets), [baseHubs, knownProjects, reads.tickets]);
  const bounds = useMemo(() => timeRange(range, now), [range, now]);
  const filter = useMemo(() => ({
    range,
    from: bounds.from,
    to: bounds.to,
    before: bounds.before,
    beforeTo: bounds.beforeTo,
    project,
    scope: activeScope,
    hub: activeScope === 'team' ? teamHub : undefined,
  }), [range, bounds, project, activeScope, teamHub]);

  const openPage = useCallback((next: DashboardPage, intent?: DashboardNavigateIntent) => {
    setDrawer(undefined);
    setFocus(intent?.focus);
    const update: Partial<Pick<ClientState, SavedKeys>> = { dashboardTab: next };
    if (intent?.range) update.dashboardRange = intent.range;
    const targetProject = intent?.project !== undefined ? intent.project : project;
    const nextScope = pageScope(next, intent?.scope ?? savedScope);
    if (intent?.scope) update.dashboardScope = intent.scope;
    if (nextScope === 'team') {
      const followed = followProjectFilter(targetProject, 'team', hubs, teamHub);
      setProject(followed.project);
      if (followed.hub && followed.hub !== teamHub) update.dashboardAihub = followed.hub;
    } else if (intent?.project !== undefined) {
      setProject(intent.project);
    }
    save(update);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [hubs, project, save, savedScope, teamHub]);

  const openTicket = useCallback((entry: DrawerTicketEntry) => {
    setDrawer(current => nextDrawerTicket(current, entry));
  }, []);

  const clearFocus = useCallback(() => setFocus(undefined), []);

  if (blocked) {
    return <main
      ref={rootRef}
      className="board board-blocked"
      aria-labelledby={headingId}
      tabIndex={-1}
      data-phone={phone || undefined}
      data-agent={agent || undefined}
    >
      <h1 id={headingId} className="shell-visually-hidden">大盘</h1>
      <EmptyState actions={connectionAction && <Button onClick={connectionAction.run}>{connectionAction.label}</Button>}>
        {blocked}
      </EmptyState>
    </main>;
  }

  return <ChartTipProvider>
    <main
      ref={rootRef}
      className="board"
      aria-labelledby={headingId}
      tabIndex={-1}
      data-phone={phone || undefined}
      data-agent={agent || undefined}
    >
      <DashboardNav
        headingId={headingId} phone={phone} page={page}
        myOpenTickets={myOpenTickets} liveAgentCount={liveAgentCount} openPage={openPage}
      />
      <DashboardPageBody
        view={props} scrollRef={scrollRef} page={page} teamHub={teamHub} hubs={hubs}
        filter={filter} now={now} phone={phone} reads={reads} focus={focus}
        clearFocus={clearFocus} openPage={openPage} setDrawer={setDrawer} setProject={setProject}
      />
      <Drawer
        open={drawer}
        now={now}
        phone={phone}
        hubs={hubs}
        reads={reads}
        waitingAsks={waitingAsks}
        onClose={() => setDrawer(undefined)}
        onBack={() => setDrawer(current => current?.back)}
        onOpenTicket={openTicket}
        onOpenSession={onOpenSession}
        onOpenWorkItem={onOpenWorkItem}
        renderSessionMark={renderSessionMark}
      />
    </main>
  </ChartTipProvider>;
}
