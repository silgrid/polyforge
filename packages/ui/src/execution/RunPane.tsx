import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { cardGroups, errorText } from '@polyforge/contract';
import type { CardRow } from '@polyforge/contract';
import { usePhone } from '@polyforge/ui/kit/browser';
import { ListNote, SidePanelTabs, sidePanelTabId } from '@polyforge/ui/kit/components';
import { CardRetryButton, cardKey, RunFlyout } from './RunFlyout.tsx';
import type { RunCard } from './RunFlyout.tsx';
import type { RunSettingsHook, RunTicketButler } from './RunView.tsx';
import { useInboxRefresh } from './LivePanels.tsx';
import { readButlers, runAsks, type ButlerRow, type ButlerView } from './butler-client.ts';
import type { WorkLabels } from './ButlerAsk.tsx';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';
import { groupRunCards, type CardsRead, type OpenTicketChat, type WaitingLine } from './cards.ts';
import './jobs-pane.css';
import './run-pane.css';

export type ButlerRead = { view?: ButlerView; error?: string; reload: () => void };

/** The projects of this host and their butlers' questions, read while connected: the 运行态 button and the panel share one read. */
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
  return useMemo(() => ({ ...read, reload }), [read, reload]);
}

const rowKey = (row: Pick<ButlerRow, 'cell' | 'project'>) => `${row.cell}/${row.project}`;
const title = (card: RunCard) => card.kind === 'task'
  ? (card.row.goal ?? '').split('\n').map(line => line.trim()).find(Boolean) ?? card.row.taskId ?? ''
  : card.row.goal ?? '';
const ref = (card: RunCard) => card.kind === 'task' ? '任务' : (card.row.slug ?? card.row.wi ?? card.row.key).replace(/^.*(#\d+)$/, '$1');
const cardLabel = (card: RunCard) => card.kind === 'task' ? `任务 ${card.row.taskId ?? card.row.key}`
  : card.row.slug ?? card.row.wi ?? card.row.key;
const runCard = (row: CardRow): RunCard => row.taskId !== undefined && row.wi === undefined ? { kind: 'task', row } : { kind: 'ticket', row };

export type RunPaneFocus = { wi: string };

type Props = {
  connectionKey?: string;
  open: boolean;
  onClose: () => void;
  butlers: ButlerRead;
  /** The top bar's and panel's shared card read (useDesktop reads it once). */
  cards: CardsRead;
  /** Open this work item's card once the cards are read. */
  focusRequest?: RunPaneFocus;
  onFocusDone?: () => void;
  onOpenWorkItem?: (wi: string) => void;
  /** 「开聊」 and 「再聊聊」 of a ticket's card. */
  onChat?: OpenTicketChat;
  onOpenTask?: (task: { id: string; profile: string; project: string; status: string; goal: string }) => void;
  /** The host's connected-model catalogs, which name a job's model in the flyout's detail. */
  catalogs?: SettingsHarnessCatalogs;
  /** The per-step dispatch settings hook of a job's detail (ui/workspace's StepSettings), injected: ui-execution cannot depend on ui-workspace. */
  useSettings?: RunSettingsHook;
  /** The ticket butler's session renderer and connection, injected by the shell. */
  ticketButler?: RunTicketButler;
  closeIcon: ReactNode;
  onOpenAIHubSettings?: () => void;
  /** The work-item display vocabulary (ui/workitem's labels), injected by the shell: see WorkLabels. */
  labels: WorkLabels;
  /** A Step session's record view, rendered by the app's record-mode SessionPanel. */
  renderStep: (session: string) => ReactNode;
};

/**
 * 「运行态」: the project tabs filter the three card groups under them; a ticket's card opens its run beside the panel.
 */
export function RunPane({ connectionKey, open, onClose, butlers, cards, focusRequest, onFocusDone, onOpenWorkItem, onOpenTask, catalogs, useSettings, ticketButler,
  closeIcon, onOpenAIHubSettings, labels, renderStep }: Props) {
  const phone = usePhone();
  const panelId = useId();
  const pane = useRef<HTMLElement>(null);
  const allCards = useMemo<RunCard[]>(() => (cards.rows ?? []).map(runCard), [cards.rows]);
  const groups = useMemo(() => groupRunCards(cards.rows, butlers.view?.rows), [cards.rows, butlers.view]);
  const [project, setProject] = useState('');
  const [selected, setSelected] = useState<string>();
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
  // An open panel reads again while visible, for a change no event told of.
  useEffect(() => {
    if (!open || !connectionKey) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') butlers.reload();
    }, 15_000);
    return () => clearInterval(timer);
  }, [open, connectionKey, butlers.reload]);
  const reread = () => { butlers.reload(); cards.reload(); };

  useEffect(() => {
    if (!open || !focusRequest || focusRequest === consumed.current || cards.loading) return;
    consumed.current = focusRequest;
    onFocusDone?.();
    openTicket(focusRequest.wi);
  }, [open, focusRequest, cards.loading, allCards]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Selects the ticket's card (`ref`: its wi_ ID or slug); false without one. */
  function openTicket(ref: string) {
    const found = allCards.find(item => item.kind === 'ticket' && (item.row.wi === ref || item.row.slug === ref));
    if (found) setSelected(cardKey(found));
    return Boolean(found);
  }

  function cardUnder(row: CardRow) {
    const item = runCard(row);
    const key = cardKey(item);
    const waitingText = row.waiting === 'waiting' ? '排队中，等空位' : row.waiting === 'taking' ? '正在开跑' : undefined;
    const step = row.step ? labels.stepLabel(row.step) : undefined;
    return <li key={key}><button type="button" className="run-card" aria-pressed={key === selected} data-parked={row.status === 'parked' || undefined}
      aria-label={`${cardLabel(item)} ${title(item)}`.trim()} data-kind={item.kind} data-group={row.group}
      onClick={() => setSelected(key === selected ? undefined : key)}>
      <span className="run-card-head">
        {item.kind !== 'task' && <b title={ref(item)}>{ref(item)}</b>}
        <small className="run-card-tag">{item.kind === 'task' ? '任务' : '工单'}</small>
      </span>
      <span className="run-card-title">{title(item)}</span>
      <span className="run-card-meta">
        {waitingText ? <span className="work-status" data-status={row.status}>{waitingText}</span> : labels.workStatus({ value: row.status })}
        {step && <small title={step}>{step}</small>}
        {row.reason && <small className="run-card-reason" title={row.reason}>{row.reason}</small>}
      </span>
    </button>{row.retry && <CardRetryButton row={row} onDone={reread} />}</li>;
  }

  function waitingRow(line: WaitingLine) {
    if (line.kind === 'card') return cardUnder(line.row);
    const { row, item: ask } = line;
    return <li key={line.key}><button type="button" className="run-card" data-kind="ask" data-group="waiting"
      aria-label={`票管家提问 ${ask.title}`} onClick={() => { if (!openTicket(ask.slug)) onOpenWorkItem?.(ask.slug); }}>
      <span className="run-card-head"><b title={row.project}>{row.project}</b><small className="run-card-tag">提问</small></span>
      <span className="run-card-title">{ask.title}</span>
      <span className="run-card-meta"><span className="work-status" data-status="awaiting_answer">等你回答</span>
        {row.cell !== row.project && <small title={row.cell}>{row.cell}</small>}</span>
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
        disabled={!connectionKey} onClick={reread}>
        <svg className="shell-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"
          strokeLinejoin="round"><path d="M13.5 6a5.7 5.7 0 1 0 .1 3.8M13.5 2.5V6H10" /></svg></button>} />
    <div id={panelId} className="run-panel" role="tabpanel" aria-labelledby={sidePanelTabId(panelId, 0)}>
      {!connectionKey ? <p className="jobs-note">未连接主机</p> : <>
        <section className="run-cards" aria-label="运行卡片">
          <div className="run-cards-head">
            {(rows.length > 0 || project) && <div className="run-project-controls">
              <button type="button" className="run-project-tab" aria-pressed={!project} onClick={() => setProject('')}>全部卡片</button>
              {rows.length > 0 && <div className="run-project-tabs" role="group" aria-label="按项目筛选">
                {rows.map(row => {
                  const count = groups.waiting.filter(line =>
                    (line.kind === 'card' ? line.row.profile : line.row.cell) === row.cell && line.row.project === row.project).length;
                  return <button type="button" key={rowKey(row)} aria-pressed={rowKey(row) === project} className="run-project-tab"
                    onClick={() => setProject(rowKey(row))} aria-label={`${row.project}${ambiguous(row) ? ` · ${row.cell}` : ''}${count ? `，${count} 件待处理` : ''}`}>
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
          {butlers.error && !butlers.view && <ListNote className="jobs-note" kind="error">无法读取票管家的提问：{butlers.error}</ListNote>}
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
      </>}
    </div>
    {open && card && <RunFlyout card={card} anchor={pane} phone={phone} catalogs={catalogs} useSettings={useSettings} ticketButler={ticketButler} renderStep={renderStep} onClose={() => setSelected(undefined)}
      onDecided={cards.reload} onAnswered={reread}
      onOpenWorkItem={onOpenWorkItem} onOpenTask={onOpenTask} labels={labels}
      asks={card.kind === 'ticket' ? runAsks(butlers.view?.rows, card.row.profile, card.row.project, [card.row.wi, card.row.slug]) : undefined} />}
  </aside>;
}
