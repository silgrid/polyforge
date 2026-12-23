import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { cardGroups, errorText } from '@polyforge/contract';
import type { CardRow, Session, Transport } from '@polyforge/contract';
import { usePhone, call, dateMinute } from '@polyforge/ui/kit/browser';
import { ListNote, SidePanelTabs, sidePanelTabId } from '@polyforge/ui/kit/components';
import { ButlerHandbook } from './ButlerHandbook.tsx';
import { cardKey, cardRef, RunFlyout } from './RunFlyout.tsx';
import type { RunCard } from './RunFlyout.tsx';
import type { PrepLanes } from './PrepReady.tsx';
import type { RunSettingsHook, RunTicketButler } from './RunView.tsx';
import { ProjectFeed, useInboxRefresh } from './LivePanels.tsx';
import { answerButler, butlerStateLabels, kilo, readButlers, restartButler, runAsks, type ButlerPending, type ButlerRow, type ButlerSession, type ButlerView } from './butler-client.ts';
import { ButlerAsk, clockTime, type AskJump, type WorkLabels } from './ButlerAsk.tsx';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';
import { groupRunCards, type CardsRead, type WaitingLine } from './cards.ts';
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

const stateLabels = butlerStateLabels;
const rowKey = (row: Pick<ButlerRow, 'cell' | 'project'>) => `${row.cell}/${row.project}`;
const title = (card: RunCard) => card.kind === 'task'
  ? (card.row.goal ?? '').split('\n').map(line => line.trim()).find(Boolean) ?? card.row.taskId ?? ''
  : card.row.goal ?? '';
const ref = (card: RunCard) => card.kind === 'task' ? '任务' : (card.row.slug ?? card.row.wi ?? card.row.key).replace(/^.*(#\d+)$/, '$1');
const projectOf = (card: RunCard) => card.row.project;
const cardLabel = (card: RunCard) => card.kind === 'task' ? `任务 ${card.row.taskId ?? card.row.key}`
  : card.row.status === 'awaiting_analysis' ? `分析 ${cardRef(card)}` : card.row.slug ?? card.row.wi ?? card.row.key;
const runCard = (row: CardRow): RunCard => row.taskId !== undefined && row.wi === undefined ? { kind: 'task', row } : { kind: 'ticket', row };

function sessionName(row: ButlerRow, labels: WorkLabels, catalogs?: SettingsHarnessCatalogs) {
  if (!row.harness) return row.model ?? '模型未知';
  return row.model ? labels.candidateLabel(`${row.harness}:${row.model}`, catalogs) : 'Pi 默认模型';
}

function ButlerStatus({ row, labels, catalogs, onRestart, onHandbook, onOpenModelSettings, pastSessionId, onSelectSession }: {
  row: ButlerRow; labels: WorkLabels; catalogs?: SettingsHarnessCatalogs; onRestart: () => Promise<void>; onHandbook: () => void;
  onOpenModelSettings?: (cwd: string) => void; pastSessionId?: string; onSelectSession: (sessionId?: string) => void;
}) {
  const [state, setState] = useState<{ busy?: true; error?: string }>({});
  const [open, setOpen] = useState(false);
  const sessions = [...(row.sessions ?? [])].sort((a, b) => b.generation - a.generation || Date.parse(b.startedAt) - Date.parse(a.startedAt));
  const older = sessions.filter(item => item.sessionId !== row.sessionId);
  const selectable = Boolean(row.sessionId && sessions.some(item => item.sessionId === row.sessionId) && older.length);
  const previous = older.find(item => item.generation < row.generation) ?? older[0];
  const selected = sessions.find(item => item.sessionId === (pastSessionId ?? row.sessionId)) ?? sessions.find(item => item.sessionId === row.sessionId);
  const optionLabel = (item: ButlerSession) => `第 ${item.generation} 个会话 · ${dateMinute(item.startedAt)} · ${sessionName(
    { cell: row.cell, project: row.project, state: row.state, cwd: row.cwd, generation: item.generation, pending: [],
      harness: item.harness, model: item.model }, labels, catalogs)}`;
  return <div className="butler-status" role="status" data-state={row.state}>
    <span className="butler-state">● {stateLabels[row.state]}{row.reason && (row.state === 'stopped' || row.state === 'no-model') ? `：${row.reason}` : ''}</span>
    {row.context && <span>上下文 {kilo(row.context.used)} / {kilo(row.context.threshold)}</span>}
    {(row.generation > 0 || selectable) && (selectable
      ? <span className="butler-sessions" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false); }}
          onKeyDown={event => { if (event.key === 'Escape') setOpen(false); }}>
          <button type="button" className="run-link butler-session-trigger" aria-haspopup="menu" aria-expanded={open}
            aria-label={`历次会话：第 ${selected?.generation ?? row.generation} 个会话`} onClick={() => setOpen(value => !value)}>
            第 {selected?.generation ?? row.generation} 个会话</button>
          {open && <div className="butler-session-menu" role="menu" aria-label="历次会话">
            {sessions.map(item => <button type="button" key={item.sessionId} role="menuitemradio"
              aria-checked={item.sessionId === (pastSessionId ?? row.sessionId)}
              onClick={() => { setOpen(false); onSelectSession(item.sessionId === row.sessionId ? undefined : item.sessionId); }}>
              {optionLabel(item)}</button>)}
          </div>}
        </span>
      : <span>第 {row.generation} 个会话</span>)}
    {selectable && !pastSessionId && previous && <button type="button" className="run-link"
      onClick={() => onSelectSession(previous.sessionId)}>看上一个会话</button>}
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
  /** The top bar's and panel's shared card read (useDesktop reads it once). */
  cards: CardsRead;
  /** Open this work item's card once the cards are read, or switch to and focus a butler's ask card. */
  focusRequest?: RunPaneFocus;
  onFocusDone?: () => void;
  onOpenWorkItem?: (wi: string) => void;
  onOpenTask?: (task: { id: string; profile: string; project: string; status: string; goal: string }) => void;
  /** The host's connected-model catalogs, which name a job's model in the flyout's detail. */
  catalogs?: SettingsHarnessCatalogs;
  /** The per-step dispatch settings hook of a job's detail (ui/workspace's StepSettings), injected: ui-execution cannot depend on ui-workspace. */
  useSettings?: RunSettingsHook;
  /** The ticket butler's session renderer and connection, injected by the shell. */
  ticketButler?: RunTicketButler;
  closeIcon: ReactNode;
  onOpenAIHubSettings?: () => void;
  onOpenModelSettings?: (cwd: string) => void;
  /** The work-item display vocabulary (ui/workitem's labels), injected by the shell: see WorkLabels. */
  labels: WorkLabels;
  /** The lanes a person may bind from an analysis card, injected by the shell. */
  lanes?: PrepLanes;
  /** The butler's session in the shell's own session component (its composer kept by App, like a conversation tab's). */
  renderButler: (session: Session, row: ButlerRow) => ReactNode;
  /** A Step session's record view, rendered by the app's record-mode SessionPanel. */
  renderStep: (session: string) => ReactNode;
  /** A past project butler session: the host's input is not folded in project butler sessions. */
  renderButlerPast: (session: string) => ReactNode;
};

/**
 * 「运行态」: the project tabs sit above the three card groups and the selected butler's conversation.
 */
export function RunPane({ connectionKey, transport, open, onClose, butlers, cards, focusRequest, onFocusDone, onOpenWorkItem, onOpenTask, catalogs, useSettings, ticketButler,
  closeIcon, onOpenAIHubSettings, onOpenModelSettings, labels, lanes, renderButler, renderStep, renderButlerPast }: Props) {
  const phone = usePhone();
  const panelId = useId();
  const pane = useRef<HTMLElement>(null);
  const allCards = useMemo<RunCard[]>(() => (cards.rows ?? []).map(runCard), [cards.rows]);
  const groups = useMemo(() => groupRunCards(cards.rows, butlers.view?.rows), [cards.rows, butlers.view]);
  const [project, setProject] = useState('');
  const [selected, setSelected] = useState<string>();
  const [tab, setTab] = useState<string>();
  const [handbook, setHandbook] = useState<ButlerRow>();
  const [past, setPast] = useState<{ row: string; sessionId: string }>();
  // Answered questions stay on screen greyed; the host's next read omits them.
  const [answered, setAnswered] = useState<readonly { row: string; item: ButlerPending; label: string }[]>([]);
  const [askFocus, setAskFocus] = useState<{ row: string; askId: string; serial: number }>();
  const consumed = useRef<Props['focusRequest']>(undefined);
  const matchesProject = (profile: string, name: string) => !project || `${profile}/${name}` === project;
  const shownWaiting = groups.waiting.filter(line => matchesProject(line.kind === 'card' ? line.row.profile : line.row.cell, line.row.project));
  const shownRunning = groups.running.filter(row => matchesProject(row.profile, row.project));
  const shownQueued = groups.queued.filter(row => matchesProject(row.profile, row.project));
  const shownCount = shownWaiting.length + shownRunning.length + shownQueued.length;
  const groupTotal = groups.waiting.length + groups.running.length + groups.queued.length;
  const card = allCards.find(item => cardKey(item) === selected);
  const rows = useMemo(() => [...butlers.view?.rows ?? []].sort((a, b) => a.project.localeCompare(b.project) || a.cell.localeCompare(b.cell)), [butlers.view]);
  const ambiguous = (row: ButlerRow) => rows.filter(item => item.project === row.project).length > 1;
  const active = rows.find(row => rowKey(row) === tab) ?? rows[0];
  useEffect(() => { setPast(undefined); }, [active ? rowKey(active) : '']);
  const pastSession = active && past?.row === rowKey(active) ? active.sessions?.find(item => item.sessionId === past.sessionId) : undefined;
  const unsettled = !rows.length || rows.some(row => row.state === 'starting' || row.state === 'restarting' || (row.state === 'running' && !row.sessionId));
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
      if (cards.loading) return;
      consumed.current = focusRequest;
      onFocusDone?.();
      const found = allCards.find(item => item.kind === 'ticket' && item.row.wi === focusRequest.wi);
      if (found) setSelected(cardKey(found));
      return;
    }
    if (!butlers.view) return;
    consumed.current = focusRequest;
    onFocusDone?.();
    if (rows.some(row => rowKey(row) === rowKey(focusRequest))) focusAsk(focusRequest);
  }, [open, focusRequest, cards.loading, allCards, butlers.view]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!askFocus) return;
    if (!rows.some(row => rowKey(row) === askFocus.row)) { setAskFocus(undefined); return; }
    if (!active || rowKey(active) !== askFocus.row) return;
    const target = Array.from(pane.current?.querySelectorAll<HTMLElement>('[data-ask-id]') ?? [])
      .find(node => node.dataset.askId === askFocus.askId);
    if (!target) { setAskFocus(undefined); return; }
    target.scrollIntoView({ block: 'center' });
    target.focus({ preventScroll: true });
    setAskFocus(undefined);
  }, [askFocus, active, rows, butlers.view]);

  const speak = () => pane.current?.querySelector<HTMLTextAreaElement>('.butler-session textarea')?.focus();

  function cardUnder(row: CardRow, withHeading = true) {
    const item = runCard(row);
    const key = cardKey(item);
    const waitingText = row.waiting === 'waiting' ? '排队中，等空位' : row.waiting === 'taking' ? '管家正在接手' : undefined;
    const step = row.step ? labels.stepLabel(row.step) : undefined;
    return <li key={key}><button type="button" className="run-card" aria-pressed={key === selected} data-parked={row.status === 'parked' || undefined}
      aria-label={`${cardLabel(item)} ${title(item)}`.trim()} data-kind={item.kind} data-group={row.group}
      onClick={() => setSelected(key === selected ? undefined : key)}>
      <span className="run-card-head">
        {withHeading && item.kind !== 'task' && <b title={ref(item)}>{ref(item)}</b>}
        <small className="run-card-tag">{item.kind === 'task' ? '任务' : row.status === 'awaiting_analysis' ? '分析' : '工单'}</small>
      </span>
      <span className="run-card-title">{title(item)}</span>
      <span className="run-card-meta">
        {waitingText ? <span className="work-status" data-status={row.status}>{waitingText}</span> : labels.workStatus({ value: row.status })}
        {step && <small title={step}>{step}</small>}
        {row.reason && <small className="run-card-reason" title={row.reason}>{row.reason}</small>}
      </span>
    </button></li>;
  }

  function waitingRow(line: WaitingLine) {
    if (line.kind === 'card') return cardUnder(line.row);
    if (line.kind === 'ask') {
      const row = line.row, ask = line.item;
      return <li key={line.key}><button type="button" className="run-card" data-kind="ask" data-group="waiting"
        aria-label={`管家提问 ${ask.title}`}
        onClick={() => focusAsk({ cell: row.cell, project: row.project, askId: ask.id })}>
        <span className="run-card-head"><b title={row.project}>{row.project}</b><small className="run-card-tag">提问</small></span>
        <span className="run-card-title">{ask.title}</span>
        <span className="run-card-meta"><span className="work-status" data-status="awaiting_answer">管家提问</span>
          {row.cell !== row.project && <small title={row.cell}>{row.cell}</small>}</span>
      </button></li>;
    }
    const row = line.row;
    const reason = row.reason;
    return <li key={line.key}><button type="button" className="run-card" data-kind="butler" data-group="waiting"
      aria-label={`${stateLabels[row.state]} ${row.project}`}
      onClick={() => { setTab(rowKey(row)); setProject(rowKey(row)); setSelected(undefined); }}>
      <span className="run-card-head"><b title={row.project}>{row.project}</b><small className="run-card-tag">管家</small></span>
      <span className="run-card-title">{stateLabels[row.state]}</span>
      <span className="run-card-meta"><span className="work-status" data-status="parked">{stateLabels[row.state]}</span>
        {reason && <small className="run-card-reason" title={reason}>{reason}</small>}</span>
    </button></li>;
  }

  const failuresText = cards.failures.map(failure => {
    const head = `${failure.profile}${failure.project ? `·${failure.project}` : ''}`;
    return failure.reason.startsWith(`${head}：`) ? failure.reason : `${head}：${failure.reason}`;
  }).join('；');
  const groupRows = [
    { value: 'waiting' as const, items: shownWaiting, render: waitingRow },
    { value: 'running' as const, items: shownRunning.map(row => ({ kind: 'card' as const, key: row.key, row }) as WaitingLine), render: waitingRow },
    { value: 'queued' as const, items: shownQueued.map(row => ({ kind: 'card' as const, key: row.key, row }) as WaitingLine), render: waitingRow },
  ];
  return <aside ref={pane} className="shell-sidepanel jobs-pane run-pane" aria-label="运行态" hidden={!open} data-phone={phone || undefined}>
    <SidePanelTabs label="运行态" panelId={panelId} active="run" onSelect={() => undefined}
      tabs={[{ id: 'run', label: '运行态', badge: <span className="side-tab-count">{groupTotal}</span> }]}
      closeIcon={closeIcon} collapseLabel="关闭运行态" onCollapse={onClose}
      actions={<button type="button" className="shell-button shell-icon-button jobs-refresh" aria-label="刷新运行态" title="刷新运行态"
        disabled={!connectionKey} onClick={() => { cards.reload(); butlers.reload(); }}>
        <svg className="shell-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"
          strokeLinejoin="round"><path d="M13.5 6a5.7 5.7 0 1 0 .1 3.8M13.5 2.5V6H10" /></svg></button>} />
    <div id={panelId} className="run-panel" role="tabpanel" aria-labelledby={sidePanelTabId(panelId, 0)}>
      {!connectionKey ? <p className="jobs-note">未连接主机</p> : <>
        <section className="run-cards" aria-label="运行卡片">
          <div className="run-cards-head">
            {(rows.length > 0 || project) && <div className="run-project-controls">
              <button type="button" className="run-butler-tab" aria-pressed={!project} onClick={() => setProject('')}>全部卡片</button>
              {rows.length > 0 && <div className="run-butler-tabs" role="tablist" aria-label="项目管家">
                {rows.map(row => {
                  const count = groups.waiting.filter(line =>
                    (line.kind === 'card' ? line.row.profile : line.row.cell) === row.cell && line.row.project === row.project).length;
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
          {cards.loading ? <ListNote className="jobs-note" kind="loading">正在读取工单列表…</ListNote>
            : cards.error ? <ListNote className="jobs-note" kind="error">{cards.error}</ListNote>
            : cards.unconfigured ? <div className="jobs-note"><p>尚未关联 AIHub · 项目</p>
            <p>在 设置 → AIHub 添加 AIHub，并给工作空间关联项目后，这里会列出进行中的工单。</p>
            {onOpenAIHubSettings && <button type="button" className="shell-button jobs-link jobs-note-action" onClick={onOpenAIHubSettings}>打开 设置 → AIHub</button>}</div>
            : null}
          {failuresText && <ListNote className="jobs-note" kind="loading">{failuresText}</ListNote>}
          {!cards.loading && !cards.error && !cards.unconfigured && shownCount === 0
            ? <p className="run-muted run-cards-empty">暂无运行中的工单</p>
            : <>{groupRows.filter(group => group.items.length > 0).map(group => {
              const label = cardGroups.find(item => item.value === group.value)!.label;
              return <section key={group.value} className="run-group" data-group={group.value} aria-label={label}>
                <h3 className="run-group-head">{label}<span className="run-group-count">{group.items.length} 张</span></h3>
                <ul className="run-strip">{group.items.map(group.render)}</ul>
              </section>;
            })}</>}
        </section>
        {rows.map(row => <ProjectFeed key={rowKey(row)} hub={row.cell} project={row.project} refreshButler={butlers.reload} />)}
        <section className="run-butlers" aria-label="管家">
          {butlers.error && !butlers.view ? <p className="run-error" role="alert">无法读取管家：{butlers.error}</p>
            : !butlers.view ? <p className="run-muted run-butler-note" role="status">正在读取管家…</p>
            : !rows.length ? <p className="run-muted run-butler-note">没有映射的项目，管家未启动。</p>
            : <>
              {active && <div className="run-butler" role="tabpanel" aria-label={`${active.project} 的管家`}>
                <ButlerStatus key={rowKey(active)} row={active} labels={labels} catalogs={catalogs} onHandbook={() => setHandbook(active)}
                  onOpenModelSettings={onOpenModelSettings} pastSessionId={pastSession?.sessionId}
                  onSelectSession={sessionId => setPast(sessionId ? { row: rowKey(active), sessionId } : undefined)}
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
                      cards.reload();
                    }} />)}
                  {answered.filter(entry => entry.row === rowKey(active)).map(entry => <ButlerAsk key={`done:${entry.item.id}`} item={entry.item}
                    answered={entry.label} onSpeak={speak} stepLabel={labels.stepLabel} onAnswer={async () => undefined} />)}
                </div>}
                <div className="butler-session">
                  {pastSession ? <>
                    <p className="run-muted butler-past-note"><span>第 {pastSession.generation} 个会话 · 只读</span>{' '}
                      <button type="button" className="run-link" onClick={() => setPast(undefined)}>回到当前会话</button></p>
                    {renderButlerPast(pastSession.sessionId)}
                  </> : active.sessionId && connectionKey ? <ButlerChat key={`${rowKey(active)}:${active.sessionId}`} transport={transport}
                    connectionKey={connectionKey} row={active} render={renderButler} />
                    : <p className="run-muted run-butler-note">{active.state === 'no-model' ? '没有可用模型，管家没有启动。请在 设置 › Harness › 安装与登录 连接模型后点「重启」。'
                      : active.state === 'stopped' ? '管家已停止，点「重启」再试。' : '管家会话正在启动…'}</p>}
                </div>
              </div>}
            </>}
        </section>
      </>}
    </div>
    {open && card && <RunFlyout card={card} anchor={pane} phone={phone} catalogs={catalogs} useSettings={useSettings} ticketButler={ticketButler} renderStep={renderStep} lanes={lanes} onClose={() => setSelected(undefined)}
      onDecided={cards.reload}
      onOpenWorkItem={onOpenWorkItem} onOpenTask={onOpenTask} labels={labels}
      asks={card.kind === 'ticket' ? runAsks(butlers.view?.rows, card.row.profile, projectOf(card), [card.row.wi, card.row.slug]) : undefined}
      onAskJump={focusAsk} />}
    {handbook && <ButlerHandbook cell={handbook.cell} project={handbook.project} onClose={() => setHandbook(undefined)} />}
  </aside>;
}
