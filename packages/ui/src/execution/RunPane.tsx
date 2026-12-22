import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText, runningTask, taskElapsed, workListing } from '@polyforge/contract';
import type { JobRow, ListFailure, Session, TaskRow, Transport, WorkRow } from '@polyforge/contract';
import { useAfterOutage, connectionLost, hostJson, formatDuration, usePhone, usePoll, call } from '@polyforge/ui/kit/browser';
import { ListNote, SidePanelTabs, sidePanelTabId } from '@polyforge/ui/kit/components';
import { ButlerHandbook } from './ButlerHandbook.tsx';
import { cardKey, cardRef, RunFlyout } from './RunFlyout.tsx';
import type { RunCard } from './RunFlyout.tsx';
import type { PrepLanes } from './PrepReady.tsx';
import { LiveRun, ProjectFeed, useInboxRefresh, useRunningJobs } from './LivePanels.tsx';
import { answerButler, butlerAttention, butlerStateLabels, kilo, readAwaitingAcceptance, readButlers, readTicketButler, restartButler, runAsks, type ButlerPending, type ButlerRow, type ButlerTicketRead, type ButlerView } from './butler-client.ts';
import { ButlerAsk, clockTime, type AskJump, type WorkLabels } from './ButlerAsk.tsx';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';
import './jobs-pane.css';
import './run-pane.css';

export type ButlerRead = { view?: ButlerView; error?: string; reload: () => void; replace: (row: ButlerRow) => void };

/** The butlers of this host, read while connected: the 运行态 button's count and the panel's tabs share one read. */
export function useButlers(connected: boolean): ButlerRead {
  const [read, setRead] = useState<{ view?: ButlerView; error?: string }>({});
  const [again, setAgain] = useState(0);
  useInboxRefresh(connected, async signal => {
    if (!connected) return;
    try {
      const view = await readButlers(signal);
      if (!signal.aborted) setRead({ view });
    } catch (error) {
      if (!signal.aborted) setRead(current => ({ view: current.view, error: errorText(error) }));
    }
  }, [connected, again]);
  const reload = useCallback(() => setAgain(value => value + 1), []);
  const replace = useCallback((row: ButlerRow) => setRead(current => current.view ? { ...current, view: { ...current.view,
    rows: current.view.rows.map(item => item.cell === row.cell && item.project === row.project ? row : item) } } : current), []);
  return useMemo(() => ({ ...read, reload, replace }), [read, reload, replace]);
}
export const butlerCount = (read: ButlerRead) => read.view ? butlerAttention(read.view.rows) : 0;

const stateLabels = butlerStateLabels;
const rowKey = (row: Pick<ButlerRow, 'cell' | 'project'>) => `${row.cell}/${row.project}`;
const title = (card: RunCard) => card.kind === 'task' ? card.row.goal.split('\n').map(line => line.trim()).find(Boolean) ?? card.row.id : card.row.goal ?? '';
const ref = (card: RunCard) => card.kind === 'task' ? '任务' : (card.kind === 'job' ? card.row.slug : card.row.slug ?? card.row.id).replace(/^.*(#\d+)$/, '$1');
const projectOf = (card: RunCard) => card.kind === 'job' ? card.row.project ?? card.row.slug.replace(/#\d+$/, '') : card.row.project;
const cardLabel = (card: RunCard) => card.kind === 'task' ? `任务 ${card.row.id}` : card.kind === 'analysis' ? `分析 ${cardRef(card)}` : card.row.slug;

/** The running work items and tasks this host reads while the panel shows. */
function useCards(transport: Transport, connectionKey: string | undefined, open: boolean, revision: number) {
  const [jobs, setJobs] = useState<{ rows?: JobRow[]; error?: string; reason?: string; failure?: ListFailure; unconfigured?: boolean }>();
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  const busy = Boolean(jobs?.rows?.length || tasks.length);
  // A read that got no answer leaves what the panel shows; it reads again once the connection is back.
  const outage = useAfterOutage();
  const read = async (signal: AbortSignal) => {
    if (!connectionKey || !open) return;
    const [jobRead, taskRead] = await Promise.allSettled([call(transport, 'jobs', { key: connectionKey }), call(transport, 'tasks', { key: connectionKey })]);
    if (signal.aborted) return;
    if (jobRead.status === 'fulfilled') {
      const result = jobRead.value;
      setJobs(result.jobs === null ? { error: result.reason || '无法读取工单列表。', failure: result.failure }
        : { rows: result.jobs, reason: result.reason, failure: result.failure, unconfigured: result.unconfigured });
    } else if (connectionLost(jobRead.reason)) outage.lost();
    else setJobs({ error: errorText(jobRead.reason) });
    if (taskRead.status === 'fulfilled') setTasks((taskRead.value.tasks ?? []).filter(row => runningTask(row.status)));
  };
  useRunningJobs(!!connectionKey && open, read, revision + outage.again);
  // Tasks without a topic need a timer. The topic hook already refreshes when the page becomes visible.
  useEffect(() => {
    if (!open || !connectionKey || !busy) return;
    const controller = new AbortController();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void read(controller.signal);
    }, 15_000);
    return () => { clearInterval(timer); controller.abort(); };
  }, [transport, connectionKey, open, revision, busy]);
  const cards = useMemo<RunCard[]>(() => [...(jobs?.rows ?? []).map(row => ({ kind: 'job' as const, row })),
    ...tasks.map(row => ({ kind: 'task' as const, row }))], [jobs?.rows, tasks]);
  return { cards, loading: !jobs, error: jobs?.error, reason: jobs?.reason, failure: jobs?.failure, unconfigured: jobs?.unconfigured };
}

/**
 * The work items whose analysis waits for the owner (needs_owner with a lane or a lane to pick, not a version ticket —
 * the ones the preparation decision answers), read through each registered workspace when the panel opens or refreshes.
 */
function useAnalyses(workspaces: readonly string[], open: boolean, revision: number) {
  const [rows, setRows] = useState<{ row: WorkRow; workspace: string }[]>([]);
  usePoll(async signal => {
    if (!open || !workspaces.length) return;
    const found = new Map<string, { row: WorkRow; workspace: string }>();
    for (const workspace of workspaces) {
      try {
        const data = await hostJson(`/api/polyforge/work-items?${new URLSearchParams({ workspace, status: 'needs_owner' })}`, { signal });
        for (const row of workListing(data, false).rows) {
          if (row.status === 'needs_owner' && !row.version && (row.bundle || row.suggestLane)) found.set(`${row.profile}/${row.id}`, { row, workspace });
        }
      } catch { /* a workspace that cannot be read adds no card; the work page says why */ }
      if (signal.aborted) return;
    }
    setRows([...found.values()]);
  }, undefined, [workspaces.join('\n'), open, revision]);
  return rows;
}

function ButlerStatus({ row, labels, catalogs, onRestart, onHandbook, onOpenModelSettings }: {
  row: ButlerRow; labels: WorkLabels; catalogs?: SettingsHarnessCatalogs; onRestart: () => Promise<void>; onHandbook: () => void;
  onOpenModelSettings?: (cwd: string) => void;
}) {
  const [state, setState] = useState<{ busy?: true; error?: string }>({});
  return <div className="butler-status" role="status" data-state={row.state}>
    <span className="butler-state">● {stateLabels[row.state]}{row.reason && (row.state === 'stopped' || row.state === 'no-model') ? `：${row.reason}` : ''}</span>
    {row.context && <span>上下文 {kilo(row.context.used)} / {kilo(row.context.threshold)}</span>}
    {row.generation > 0 && <span>第 {row.generation} 个会话</span>}
    {row.lastHandoverAt && <span>上次交接 {clockTime.format(new Date(row.lastHandoverAt))}</span>}
    {row.harness && <span>模型 {row.model ? labels.candidateLabel(`${row.harness}:${row.model}`, catalogs) : 'Pi 默认模型'}</span>}
    <button type="button" className="run-link" onClick={onHandbook}>手册</button>
    <button type="button" className="run-link" disabled={state.busy} onClick={async () => {
      setState({ busy: true });
      try { await onRestart(); setState({}); } catch (error) { setState({ error: errorText(error) }); }
    }}>{state.busy ? '正在重启…' : '重启'}</button>
    <button type="button" className="run-link" onClick={() => onOpenModelSettings?.(row.cwd)}>去设置模型 ›</button>
    {state.error && <span className="run-error" role="alert">{state.error}</span>}
  </div>;
}

/** Opens the butler's session through the connection first: the host leaves it out of the session list. */
function ButlerChat({ transport, connectionKey, row, render }: {
  transport: Transport; connectionKey: string; row: ButlerRow; render: Props['renderButler'];
}) {
  const [read, setRead] = useState<{ session?: Session; error?: string }>();
  useEffect(() => {
    let active = true;
    void call(transport, 'butlerSession', { key: connectionKey, cell: row.cell, project: row.project }).then(
      session => { if (active) setRead({ session }); },
      error => { if (active) setRead({ error: errorText(error) }); });
    return () => { active = false; };
  }, [transport, connectionKey, row.cell, row.project]);
  if (!read) return <p className="run-muted run-butler-note" role="status">正在打开管家会话…</p>;
  if (!read.session) return <p className="run-error run-butler-note" role="alert">无法打开管家会话：{read.error}</p>;
  return render(read.session, row);
}

export type RunPaneFocus = { wi: string } | AskJump;

type Props = {
  connectionKey?: string;
  transport: Transport;
  open: boolean;
  onClose: () => void;
  butlers: ButlerRead;
  /** Open this work item's card once the cards are read, or switch to and focus a butler's ask card. */
  focusRequest?: RunPaneFocus;
  onFocusDone?: () => void;
  onOpenWorkItem?: (wi: string) => void;
  onOpenTask?: (task: TaskRow) => void;
  /** The host's connected-model catalogs, which name a job's model in the flyout's detail. */
  catalogs?: SettingsHarnessCatalogs;
  /** The per-step dispatch table of a job's detail (ui/workspace's StepSettings), injected: ui-execution cannot depend on ui-workspace. */
  stepSettings?: (row: JobRow, phone: boolean) => ReactNode;
  closeIcon: ReactNode;
  workspaceRevision?: number;
  onOpenAIHubSettings?: () => void;
  onOpenModelSettings?: (cwd: string) => void;
  /** The registered workspaces: their work items whose analysis waits for the owner show as 分析 cards. */
  workspaces?: readonly string[];
  /** The work-item display vocabulary (ui/workitem's labels), injected by the shell: see WorkLabels. */
  labels: WorkLabels;
  /** The lanes a person may bind from an analysis card, injected by the shell. */
  lanes?: PrepLanes;
  /** The butler's session in the shell's own session component (its composer kept by App, like a conversation tab's). */
  renderButler: (session: Session, row: ButlerRow) => ReactNode;
  /** A Step session's record view, rendered by the app's record-mode SessionPanel. */
  renderStep: (session: string) => ReactNode;
};

/**
 * 「运行态」: the project tabs sit above the running cards and the selected butler's conversation.
 */
export function RunPane({ connectionKey, transport, open, onClose, butlers, focusRequest, onFocusDone, onOpenWorkItem, onOpenTask, catalogs, stepSettings,
  closeIcon, workspaceRevision = 0, onOpenAIHubSettings, onOpenModelSettings, workspaces = [], labels, lanes, renderButler, renderStep }: Props) {
  const phone = usePhone();
  const panelId = useId();
  const pane = useRef<HTMLElement>(null);
  const [revision, setRevision] = useState(0);
  const { cards: running, loading, error, reason, failure, unconfigured } = useCards(transport, connectionKey, open, revision + workspaceRevision);
  const analyses = useAnalyses(workspaces, open, revision + workspaceRevision);
  const cards = useMemo<RunCard[]>(() => [...running, ...analyses.map(({ row, workspace }) => ({ kind: 'analysis' as const, row, workspace }))],
    [running, analyses]);
  const [project, setProject] = useState('');
  const [selected, setSelected] = useState<string>();
  const [tab, setTab] = useState<string>();
  const [handbook, setHandbook] = useState<ButlerRow>();
  // Answered questions stay on screen greyed; the host's next read omits them.
  const [answered, setAnswered] = useState<readonly { row: string; item: ButlerPending; label: string }[]>([]);
  const [askFocus, setAskFocus] = useState<{ row: string; askId: string; serial: number }>();
  const consumed = useRef<Props['focusRequest']>(undefined);
  const shown = project ? cards.filter(card => `${card.row.profile}/${projectOf(card)}` === project) : cards;
  const card = cards.find(item => cardKey(item) === selected);
  const rows = useMemo(() => [...butlers.view?.rows ?? []].sort((a, b) => a.project.localeCompare(b.project) || a.cell.localeCompare(b.cell)), [butlers.view]);
  const ambiguous = (row: ButlerRow) => rows.filter(item => item.project === row.project).length > 1;
  const active = rows.find(row => rowKey(row) === tab) ?? rows[0];
  const unsettled = !rows.length || rows.some(row => row.state === 'starting' || row.state === 'restarting' || (row.state === 'running' && !row.sessionId));
  const [accepting, setAccepting] = useState(0);
  usePoll(async signal => {
    if (!open || !connectionKey || !rows.length) { setAccepting(0); return; }
    try { setAccepting(await readAwaitingAcceptance(rows, signal)); } catch { /* keep the last count */ }
  }, open ? 15_000 : undefined, [open, connectionKey, rows.map(rowKey).join(','), revision]);
  // The host sends no butler row state, so an open panel reads again while visible: faster until every row settles.
  useEffect(() => {
    if (!open || !connectionKey) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') butlers.reload();
    }, unsettled ? 2_000 : 15_000);
    return () => clearInterval(timer);
  }, [open, connectionKey, unsettled, butlers.reload]);

  function focusAsk(target: AskJump) {
    const key = rowKey(target);
    setTab(key);
    setProject(key);
    setSelected(undefined);
    setAskFocus(current => ({ row: key, askId: target.askId, serial: (current?.serial ?? 0) + 1 }));
  }

  useEffect(() => {
    if (!open || !focusRequest || focusRequest === consumed.current) return;
    if ('wi' in focusRequest) {
      if (loading) return;
      consumed.current = focusRequest;
      onFocusDone?.();
      const found = cards.find(item => item.kind === 'job' && item.row.wi === focusRequest.wi);
      if (found) setSelected(cardKey(found));
      return;
    }
    if (!butlers.view) return;
    consumed.current = focusRequest;
    onFocusDone?.();
    if (rows.some(row => rowKey(row) === rowKey(focusRequest))) focusAsk(focusRequest);
  }, [open, focusRequest, loading, cards, butlers.view]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!askFocus) return;
    if (!rows.some(row => rowKey(row) === askFocus.row)) { setAskFocus(undefined); return; }
    if (!active || rowKey(active) !== askFocus.row) return;
    const card = Array.from(pane.current?.querySelectorAll<HTMLElement>('[data-ask-id]') ?? [])
      .find(node => node.dataset.askId === askFocus.askId);
    if (!card) { setAskFocus(undefined); return; }
    card.scrollIntoView({ block: 'center' });
    card.focus({ preventScroll: true });
    setAskFocus(undefined);
  }, [askFocus, active, rows, butlers.view]);

  const speak = () => pane.current?.querySelector<HTMLTextAreaElement>('.butler-session textarea')?.focus();

  return <aside ref={pane} className="shell-sidepanel jobs-pane run-pane" aria-label="运行态" hidden={!open} data-phone={phone || undefined}>
    <SidePanelTabs label="运行态" panelId={panelId} active="run" onSelect={() => undefined}
      tabs={[{ id: 'run', label: '运行态', badge: <span className="side-tab-count">{cards.length}</span> }]}
      closeIcon={closeIcon} collapseLabel="关闭运行态" onCollapse={onClose}
      actions={<button type="button" className="shell-button shell-icon-button jobs-refresh" aria-label="刷新运行态" title="刷新运行态"
        disabled={!connectionKey} onClick={() => { setRevision(value => value + 1); butlers.reload(); }}>
        <svg className="shell-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"
          strokeLinejoin="round"><path d="M13.5 6a5.7 5.7 0 1 0 .1 3.8M13.5 2.5V6H10" /></svg></button>} />
    <div id={panelId} className="run-panel" role="tabpanel" aria-labelledby={sidePanelTabId(panelId, 0)}>
      {!connectionKey ? <p className="jobs-note">未连接主机</p> : <>
        <section className="run-cards" aria-label="正在运行">
          <div className="run-cards-head">
            <span className="run-cards-count"><b>正在运行</b>{!loading && !error && <span className="run-muted">{shown.length} 张</span>}
              {accepting > 0 && <span className="run-accepting-count">{accepting} 张票等验收</span>}</span>
            {(rows.length > 0 || project) && <div className="run-project-controls">
              <button type="button" className="run-butler-tab" aria-pressed={!project} onClick={() => setProject('')}>全部卡片</button>
              {rows.length > 0 && <div className="run-butler-tabs" role="tablist" aria-label="项目管家">
                {rows.map(row => {
                  const count = butlerAttention([row]);
                  return <button type="button" role="tab" key={rowKey(row)} aria-selected={row === active} className="run-butler-tab"
                    onClick={() => {
                      setTab(rowKey(row));
                      setProject(rowKey(row));
                      if (card && `${card.row.profile}/${projectOf(card)}` !== rowKey(row)) setSelected(undefined);
                    }} aria-label={`${row.project}${ambiguous(row) ? ` · ${row.cell}` : ''}${count ? `，${count} 件待处理` : ''}`}>
                    {row.project}{ambiguous(row) && <small> · {row.cell}</small>}
                    {count > 0 && <span className="run-badge" aria-hidden="true">{count}</span>}
                  </button>;
                })}
              </div>}
            </div>}
          </div>
          {loading ? <ListNote className="jobs-note" kind="loading">正在读取工单列表…</ListNote>
            : error ? <ListNote className="jobs-note" kind="error" failure={failure}>{error}</ListNote>
            : unconfigured ? <div className="jobs-note"><p>尚未关联 AIHub · 项目</p>
            <p>在 设置 → AIHub 添加 AIHub，并给工作空间关联项目后，这里会列出进行中的工单。</p>
            {onOpenAIHubSettings && <button type="button" className="shell-button jobs-link jobs-note-action" onClick={onOpenAIHubSettings}>打开 设置 → AIHub</button>}</div>
            : <>{reason && <ListNote className="jobs-note" kind="loading" failure={failure}>{reason}</ListNote>}
            {shown.length === 0 ? <p className="run-muted run-cards-empty">暂无运行中的工单</p>
            : <ul className="run-strip">{shown.map(item => {
              const key = cardKey(item);
              const parked = item.row.status === 'parked' || item.row.status === 'blocked';
              const step = item.kind === 'job' && item.row.currentStep ? labels.stepLabel(item.row.currentStep) : undefined;
              const elapsed = item.kind === 'task' ? taskElapsed(item.row) : undefined;
              return <li key={key}><button type="button" className="run-card" aria-pressed={key === selected} data-parked={parked || undefined}
                aria-label={`${cardLabel(item)} ${title(item)}`.trim()} data-kind={item.kind}
                onClick={() => setSelected(key === selected ? undefined : key)}>
                <span className="run-card-head">
                  {item.kind !== 'task' && <b title={ref(item)}>{ref(item)}</b>}
                  <small className="run-card-tag">{item.kind === 'analysis' ? '分析' : item.kind === 'task' ? '任务' : '工单'}</small>
                </span>
                <span className="run-card-title">{title(item)}</span>
                {item.kind === 'analysis' && item.row.brief && <span className="run-card-brief">
                  <span><b>做什么：</b>{item.row.brief.what}</span>
                  <span><b>为什么：</b>{item.row.brief.why}</span>
                  <span><b>做完后：</b>{item.row.brief.after}</span>
                </span>}
                <span className="run-card-meta">
                  {labels.workStatus({ value: item.row.status })}
                  {step && <small title={step}>{step}</small>}
                  {elapsed !== undefined && <small>{formatDuration(elapsed)}</small>}
                </span>
              </button></li>;
            })}</ul>}</>}
        </section>
        {rows.map(row => <ProjectFeed key={rowKey(row)} hub={row.cell} project={row.project}
          read={async () => { setRevision(n => n + 1); }} refreshButler={butlers.reload} />)}
        <section className="run-butlers" aria-label="管家">
          {butlers.error && !butlers.view ? <p className="run-error" role="alert">无法读取管家：{butlers.error}</p>
            : !butlers.view ? <p className="run-muted run-butler-note" role="status">正在读取管家…</p>
            : !rows.length ? <p className="run-muted run-butler-note">没有映射的项目，管家未启动。</p>
            : <>
              {active && <div className="run-butler" role="tabpanel" aria-label={`${active.project} 的管家`}>
                <ButlerStatus key={rowKey(active)} row={active} labels={labels} catalogs={catalogs} onHandbook={() => setHandbook(active)}
                  onOpenModelSettings={onOpenModelSettings}
                  onRestart={async () => {
                    const row = await restartButler(active.cell, active.project);
                    if (row) butlers.replace(row); else butlers.reload();
                  }} />
                {(active.pending.length > 0 || answered.some(entry => entry.row === rowKey(active))) && <div className="butler-asks">
                  {active.pending.map(item => <ButlerAsk key={item.id} item={item} onSpeak={speak} stepLabel={labels.stepLabel}
                    onAnswer={async option => {
                      await answerButler(item.id, option.id || undefined);
                      setAnswered(current => [...current, { row: rowKey(active), item, label: option.label }]);
                      butlers.replace({ ...active, pending: active.pending.filter(other => other.id !== item.id) });
                    }} />)}
                  {answered.filter(entry => entry.row === rowKey(active)).map(entry => <ButlerAsk key={`done:${entry.item.id}`} item={entry.item}
                    answered={entry.label} onSpeak={speak} stepLabel={labels.stepLabel} onAnswer={async () => undefined} />)}
                </div>}
                <div className="butler-session">
                  {active.sessionId && connectionKey ? <ButlerChat key={`${rowKey(active)}:${active.sessionId}`} transport={transport}
                    connectionKey={connectionKey} row={active} render={renderButler} />
                    : <p className="run-muted run-butler-note">{active.state === 'no-model' ? '没有可用模型，管家没有启动。请在 设置 › 模型 连接模型后点「重启」。'
                      : active.state === 'stopped' ? '管家已停止，点「重启」再试。' : '管家会话正在启动…'}</p>}
                </div>
              </div>}
            </>}
        </section>
      </>}
    </div>
    {open && card && <RunFlyout card={card} anchor={pane} phone={phone} catalogs={catalogs} stepSettings={stepSettings} renderStep={renderStep} lanes={lanes} onClose={() => setSelected(undefined)}
      onDecided={() => setRevision(value => value + 1)}
      onOpenWorkItem={onOpenWorkItem} onOpenTask={onOpenTask} labels={labels}
      asks={card.kind === 'job' ? runAsks(butlers.view?.rows, card.row.profile, projectOf(card), [card.row.wi, card.row.slug]) : undefined}
      onAskJump={focusAsk} />}
    {handbook && <ButlerHandbook cell={handbook.cell} project={handbook.project} onClose={() => setHandbook(undefined)} />}
  </aside>;
}

/**
 * One work item's ticket butler: its state (running or archived), opening its session and restarting it. An ended ticket
 * opens its latest archived session read-only; the renderer decides the session component from `session.archived`.
 */
export function TicketButler({ cell, project, wi, transport, connectionKey, renderSession }: {
  cell: string; project: string; wi: string; transport: Transport; connectionKey: string;
  renderSession: (session: Session) => ReactNode;
}) {
  const [read, setRead] = useState<ButlerTicketRead>();
  const [again, setAgain] = useState(0);
  const [error, setError] = useState<string>();
  const [session, setSession] = useState<Session>();
  const [busy, setBusy] = useState<'open' | 'restart'>();
  useEffect(() => {
    const controller = new AbortController();
    readTicketButler(cell, project, wi, controller.signal).then(
      value => { if (!controller.signal.aborted) { setRead(value); setError(undefined); } },
      reason => { if (!controller.signal.aborted) setError(errorText(reason)); });
    return () => controller.abort();
  }, [cell, project, wi, again]);
  const running = read?.running;
  const ended = read?.ended;
  if (!running && !ended) return error
    ? <section className="work-card ticket-butler" aria-label="票管家"><p className="run-error" role="alert">无法读取票管家：{error}</p></section>
    : null;
  const open = async () => {
    if (session) { setSession(undefined); return; }
    setBusy('open'); setError(undefined);
    try { setSession(await call(transport, 'butlerSession', { key: connectionKey, cell, project, wi })); }
    catch (reason) { setError(errorText(reason)); }
    finally { setBusy(undefined); }
  };
  const restart = async () => {
    setBusy('restart'); setError(undefined);
    try {
      await restartButler(cell, project, wi);
      setSession(undefined);
      setAgain(value => value + 1);
    } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(undefined); }
  };
  const state = running ? stateLabels[running.state] : '已归档';
  return <section className="work-card ticket-butler" aria-label="票管家">
    <header className="ticket-butler-head">
      <h2>票管家</h2>
      <span className="ticket-butler-state" data-state={running?.state ?? 'archived'}>● {state}
        {running?.reason && (running.state === 'stopped' || running.state === 'no-model') ? `：${running.reason}` : ''}</span>
      <span className="ticket-butler-actions">
        <button type="button" className="shell-button" disabled={Boolean(busy)} onClick={() => void open()}>
          {busy === 'open' ? '正在打开…' : session ? '收起会话' : '打开会话'}</button>
        {running && <button type="button" className="shell-button" disabled={Boolean(busy)} onClick={() => void restart()}>
          {busy === 'restart' ? '正在重启…' : '重启'}</button>}
      </span>
    </header>
    {error && <p className="run-error" role="alert">{error}</p>}
    {session && <div className="ticket-butler-session">{renderSession(session)}</div>}
  </section>;
}
