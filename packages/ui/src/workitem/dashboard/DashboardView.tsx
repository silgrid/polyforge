import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { AgentsReply, CellRef, Harness, RunState, Workspace } from '@polyforge/contract';
import { cellLabel, useNow, usePhone, type OpenWorkItem } from '@polyforge/ui/kit/browser';
import { Button, EmptyState, ErrorDetail, Loading } from '@polyforge/ui/kit/components';
import type { ClientState, SettingsPage, SettingsTarget } from '@polyforge/ui/kit/state';
import type { AgentContact } from './AgentsPage.tsx';
import {
  dashboardPages, followProjectFilter, pageScope, rangeBounds, teamHubs as selectTeamHubs,
  type BubbleAnchor, type BubbleContent, type BubbleControl, type DashboardPage, type DashboardPageProps,
  type DashboardRange, type DashboardScope, type DashboardWaitingAsk, type DashboardWaitingSession,
  type DrawerContent, type DrawerTicketEntry, type HubOption,
} from './board.ts';
import { Drawer } from './Drawer.tsx';
import { Filters } from './Filters.tsx';
import { Agents } from './pages/Agents.tsx';
import { Links } from './pages/Links.tsx';
import { Overview } from './pages/Overview.tsx';
import { Tasks } from './pages/Tasks.tsx';
import { Tickets } from './pages/Tickets.tsx';
import { useDashboardReads } from './reads.ts';
import './dashboard.css';

type SavedKeys = 'dashboardAihub' | 'dashboardTab' | 'dashboardRange' | 'dashboardScope';

export type DashboardViewProps = {
  blocked?: string;
  connectionAction?: { label: string; run: () => void };
  cells?: readonly CellRef[];
  cellsError?: string;
  workspaces?: readonly Workspace[];
  readAgents?: () => Promise<AgentsReply>;
  agent?: string;
  onClearAgent?: () => void;
  liveAgentCount?: number;
  waitingAsks?: readonly DashboardWaitingAsk[];
  waitingSessions?: readonly DashboardWaitingSession[];
  openSettings: (page: SettingsPage, target?: SettingsTarget) => void;
  onOpenWorkItem?: OpenWorkItem;
  onOpenSession?: (sessionId: string) => void;
  onWrite: (to: AgentContact, anchor: HTMLElement) => void;
  renderSessionMark?: (harness: Harness, state?: RunState) => ReactNode;
  saved: Pick<ClientState, SavedKeys>;
  save: (patch: Partial<Pick<ClientState, SavedKeys>>) => void;
};

const navPaths: Readonly<Record<DashboardPage, string>> = {
  overview: 'M2.5 13.2h11M4 10.8V7.6m4 3.2V3m4 7.8V5.8',
  tickets: 'M4 5v6m2-2.7c3.2 0 5-1.7 5-3.3M4 5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm0 9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Zm7-9a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z',
  tasks: 'M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11ZM8 5v3.2l2.2 1.4',
  agents: 'M3 5.5h10v7H3zM8 5.5V3M6.8 3h2.4M6.2 8.2v1.4M9.8 8.2v1.4M1.4 8v2.2M14.6 8v2.2',
  links: 'M3.6 5.4a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2Zm8.8 4.2a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2Zm-8.8 4.2a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2ZM5.1 4.4l5.8 2.9m0 1.4-5.8 2.9',
};

const cellStates: Readonly<Record<string, string>> = { invalid: '配置无效', removed: '已移除', pending: '待应用' };

function NavIcon({ page }: { page: DashboardPage }) {
  return <svg className="shell-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={navPaths[page]} /></svg>;
}

function defaultSessionMark(harness: Harness): ReactNode {
  return <span className="shell-session-mark" title={harness}><span>{harness[0]!.toUpperCase()}</span></span>;
}

export function DashboardView({
  blocked, connectionAction, cells, cellsError, workspaces = [], readAgents, agent, onClearAgent,
  liveAgentCount, waitingAsks = [], waitingSessions = [], openSettings, onOpenWorkItem, onOpenSession,
  onWrite, renderSessionMark = defaultSessionMark, saved, save,
}: DashboardViewProps) {
  const phone = usePhone();
  const now = useNow(30_000);
  const page: DashboardPage = saved.dashboardTab ?? 'overview';
  const range: DashboardRange = saved.dashboardRange ?? '7';
  const savedScope: DashboardScope = saved.dashboardScope ?? 'mine';
  const activeScope = pageScope(page, savedScope);
  const [project, setProject] = useState('');
  const [drawer, setDrawer] = useState<DrawerContent>();
  const [bubbleState, setBubbleState] = useState<{ content: BubbleContent; at: BubbleAnchor }>();
  const [refreshToken, setRefreshToken] = useState(0);
  const [width, setWidth] = useState(960);

  const rootRef = useRef<HTMLElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const headingId = useId();

  useLayoutEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (agent) save({ dashboardTab: 'agents' });
  }, [agent, save]);

  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const measure = () => setWidth(node.clientWidth || 960);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [blocked]);

  const workspaceProjects = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const space of workspaces) {
      for (const binding of space.bindings) {
        const set = map.get(binding.profile) ?? new Set<string>();
        for (const name of binding.projects) set.add(name);
        map.set(binding.profile, set);
      }
    }
    return map;
  }, [workspaces]);

  const baseHubs = useMemo<HubOption[]>(() => (cells ?? [])
    .filter(cell => !cell.placeholder)
    .map(cell => ({
      profile: cell.profile,
      name: cellLabel(cells, cell.profile),
      builtin: Boolean(cell.builtin),
      projects: [...(workspaceProjects.get(cell.profile) ?? [])],
      ...(cell.state !== 'serving' && cell.state !== 'degraded'
        ? { problem: cellStates[cell.state] ?? cell.state }
        : {}),
    })), [cells, workspaceProjects]);

  const nonBuiltinHubs = useMemo(() => {
    const allowed = new Set(selectTeamHubs(cells).map(cell => cell.profile));
    return baseHubs.filter(item => allowed.has(item.profile));
  }, [baseHubs, cells]);

  const teamHub = useMemo(() => {
    if (!nonBuiltinHubs.length) return undefined;
    return nonBuiltinHubs.find(item => item.profile === saved.dashboardAihub)?.profile ?? nonBuiltinHubs[0]!.profile;
  }, [nonBuiltinHubs, saved.dashboardAihub]);

  const reads = useDashboardReads({
    enabled: !blocked,
    page,
    scope: activeScope,
    range,
    hubs: baseHubs,
    teamHub,
    agent,
    token: refreshToken,
  });

  const hubs = useMemo<HubOption[]>(() => baseHubs.map(hub => {
    const slice = reads.tickets.find(item => item.profile === hub.profile);
    const merged = new Set(hub.projects);
    for (const name of slice?.value?.projects ?? []) merged.add(name);
    const issue = slice?.value?.issue;
    const problem = hub.problem ?? (slice?.error ? '没读到' : issue ? (issue.reason === 'old' ? '还没升级' : '没读到') : undefined);
    return { ...hub, projects: [...merged], ...(problem ? { problem } : {}) };
  }), [baseHubs, reads.tickets]);

  const teamHubOptions = useMemo(() => hubs.filter(item => !item.builtin), [hubs]);

  const bounds = useMemo(() => rangeBounds(range, now), [range, now]);
  const filter = useMemo(() => ({
    range,
    from: bounds.from,
    to: bounds.to,
    before: bounds.before,
    project,
    scope: activeScope,
    hub: activeScope === 'team' ? teamHub : undefined,
  }), [range, bounds, project, activeScope, teamHub]);

  const hideBubble = useCallback(() => setBubbleState(undefined), []);
  const showBubble = useCallback((content: BubbleContent, at: BubbleAnchor) => setBubbleState({ content, at }), []);
  const bubble = useMemo<BubbleControl>(() => ({ show: showBubble, hide: hideBubble }), [showBubble, hideBubble]);

  const openPage = useCallback((next: DashboardPage, patch?: { agent?: string; scope?: DashboardScope }) => {
    setDrawer(undefined);
    hideBubble();
    const update: Partial<Pick<ClientState, SavedKeys>> = { dashboardTab: next };
    if (patch?.scope) update.dashboardScope = patch.scope;
    save(update);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [hideBubble, save]);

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

  const openTicket = useCallback((entry: DrawerTicketEntry) => {
    setDrawer(current => ({
      kind: 'ticket',
      ...entry,
      back: current && current.kind === 'list' ? current : undefined,
    }));
  }, []);

  const liveRuns = liveAgentCount ?? (reads.runs.value?.runs.filter(run => run.state === 'running' || run.state === 'awaiting').length ?? 0);
  const openTickets = reads.tickets.reduce((sum, item) => sum + (item.value?.tickets.filter(ticket => ticket.at === 'doing' || ticket.at === 'waiting').length ?? 0), 0);

  const pageProps: DashboardPageProps = {
    filter,
    now,
    width,
    phone,
    hubs,
    reads,
    readAgents,
    agent,
    onClearAgent: () => onClearAgent?.(),
    onNavigate: openPage,
    onOpenDrawer: setDrawer,
    onOpenSession: id => onOpenSession?.(id),
    onOpenWorkItem,
    onWrite,
    openSettings,
    renderSessionMark,
    waitingAsks,
    waitingSessions,
    bubble,
    refreshToken,
  };

  const pageView = page === 'overview' ? <Overview {...pageProps} />
    : page === 'tickets' ? <Tickets {...pageProps} />
      : page === 'tasks' ? <Tasks {...pageProps} />
        : page === 'agents' ? <Agents {...pageProps} />
          : <Links {...pageProps} />;

  const bubblePos = bubbleState ? {
    left: Math.max(8, Math.min(bubbleState.at.x + 14, (typeof window !== 'undefined' ? window.innerWidth : 1200) - 296)),
    top: Math.max(8, Math.min(bubbleState.at.y + 14, (typeof window !== 'undefined' ? window.innerHeight : 800) - 180)),
  } : undefined;

  if (blocked) {
    return <main ref={rootRef} className="board board-blocked" aria-labelledby={headingId} tabIndex={-1} data-phone={phone || undefined}>
      <h1 id={headingId} className="shell-visually-hidden">大盘</h1>
      <EmptyState actions={connectionAction && <Button onClick={connectionAction.run}>{connectionAction.label}</Button>}>{blocked}</EmptyState>
    </main>;
  }

  return <main ref={rootRef} className="board" aria-labelledby={headingId} tabIndex={-1} data-phone={phone || undefined}>
    <nav className="board-nav" aria-label="大盘">
      <h1 id={headingId}>大盘</h1>
      <div>
        {dashboardPages.map(item => {
          const badge = item.id === 'tickets' ? openTickets : item.id === 'agents' ? liveRuns : 0;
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
    </nav>
    <div className="board-main">
      <Filters
        page={page}
        range={range}
        project={project}
        scope={activeScope}
        hub={teamHub}
        hubs={hubs}
        teamHubs={teamHubOptions}
        liveCount={liveRuns}
        onRange={handleRange}
        onProject={setProject}
        onScope={handleScope}
        onHub={handleHub}
        onLive={() => openPage('agents')}
      />
      <div ref={scrollRef} className="board-scroll" onScroll={hideBubble}>
        <div className="board-grid">
          {cells === undefined && cellsError && <section className="tile" style={{ '--cols': 12 } as React.CSSProperties}>
            <ErrorDetail>{cellsError}</ErrorDetail>
          </section>}
          {cells === undefined && !cellsError && (page === 'overview' || page === 'tickets') && <section className="tile" style={{ '--cols': 12 } as React.CSSProperties}>
            <Loading what="AIHub 列表" />
          </section>}
          {pageView}
        </div>
      </div>
    </div>
    <Drawer
      open={drawer}
      now={now}
      hubs={hubs}
      waitingAsks={waitingAsks}
      onClose={() => setDrawer(undefined)}
      onBack={() => setDrawer(current => current?.back)}
      onOpenTicket={openTicket}
      onOpenSession={id => onOpenSession?.(id)}
      onOpenWorkItem={onOpenWorkItem}
      renderSessionMark={renderSessionMark}
    />
    <div ref={bubbleRef} className="bubble" hidden={!bubbleState} style={bubblePos}>
      {bubbleState && <>
        <strong>{bubbleState.content.title}</strong>
        {bubbleState.content.rows.map((row, index) => <div key={index}>
          <i style={row.color ? { background: `var(--${row.color})` } : undefined} />
          <b>{row.value}</b>
          <span>{row.label}</span>
        </div>)}
        {bubbleState.content.foot && <small>{bubbleState.content.foot}</small>}
      </>}
    </div>
  </main>;
}
