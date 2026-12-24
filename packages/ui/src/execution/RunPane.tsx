import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { cardGroups, errorText } from '@polyforge/contract';
import type { CardRow } from '@polyforge/contract';
import { useBackLayer, usePhone } from '@polyforge/ui/kit/browser';
import { Button, ListNote, SidePanelTabs, sidePanelTabId, toast } from '@polyforge/ui/kit/components';
import { QueueTab } from './QueueTab.tsx';
import { CardGroup, cardRef, hasConversation } from './RunCards.tsx';
import { RunFlyout } from './RunFlyout.tsx';
import { stepCell, TicketConversation } from './TicketConversation.tsx';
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
export type RunPaneFocus = { wi: string };

type Props = {
  connectionKey?: string;
  open: boolean;
  /** Counts the times the person opened the panel with its button: each chooses the tab anew. */
  opened?: number;
  onClose: () => void;
  butlers: ButlerRead;
  /** The top bar's and panel's shared card read (useDesktop reads it once). */
  cards: CardsRead;
  /** Open this work item once the cards are read. */
  focusRequest?: RunPaneFocus;
  onFocusDone?: () => void;
  onOpenWorkItem?: (wi: string) => void;
  /** 「开聊」 and 「再聊聊」 of a ticket's card. */
  onChat?: OpenTicketChat;
  onOpenTask?: (task: { id: string; profile: string; project: string; status: string; goal: string }) => void;
  /** The host's connected-model catalogs, which name a step's model. */
  catalogs?: SettingsHarnessCatalogs;
  /** The per-step dispatch settings hook (ui/workspace's StepSettings), injected: ui-execution cannot depend on ui-workspace. */
  useSettings?: RunSettingsHook;
  /** The ticket butler's session renderer and connection, injected by the shell. */
  ticketButler?: RunTicketButler;
  closeIcon: ReactNode;
  onOpenAIHubSettings?: () => void;
  onOpenProjectSettings?: (cell: string, project: string) => void;
  /** The work-item display vocabulary (ui/workitem's labels), injected by the shell: see WorkLabels. */
  labels: WorkLabels;
  /** A Step session's record view, rendered by the app's record-mode SessionPanel. */
  renderStep: (session: string) => ReactNode;
};

/**
 * 「运行态」: the running tickets as cards, under them the conversation of the one chosen; a phone shows the cards, then
 * the conversation as a page of its own. 「队列」: the tickets that have not started. A project tab filters the cards of both.
 */
export function RunPane({ connectionKey, open, opened, onClose, butlers, cards, focusRequest, onFocusDone, onOpenWorkItem, onChat, onOpenTask, catalogs, useSettings,
  ticketButler, closeIcon, onOpenAIHubSettings, onOpenProjectSettings, labels, renderStep }: Props) {
  const phone = usePhone();
  const panelId = useId();
  const pane = useRef<HTMLElement>(null);
  const groups = useMemo(() => groupRunCards(cards.rows, butlers.view?.rows), [cards.rows, butlers.view]);
  const [project, setProject] = useState('');
  const [tab, setTab] = useState<'run' | 'queue'>('run');
  // The panel has its tab, or its reader is at work: a later read, or coming back from another page, moves nobody.
  const placed = useRef(false);
  // The ticket under the cards; `own`: the owner went to it, so opening the panel again leaves it.
  const [chosen, setChosen] = useState<{ key: string; own: boolean }>();
  const [inside, setInside] = useState(false);
  const [step, setStep] = useState<string>();
  // A queued ticket or a task, open beside the panel.
  const [detail, setDetail] = useState<string>();
  const [ended, setEnded] = useState<string>();
  const consumed = useRef<Props['focusRequest']>(undefined);

  const first = [...groups.waiting.flatMap(line => line.kind === 'card' ? [line.row] : []), ...groups.running].find(hasConversation);
  const last = useRef<CardRow>(undefined);
  const kept = last.current?.key === chosen?.key ? last.current : undefined;
  // A read that left the ticket's project out does not say that the ticket ended.
  const unread = kept && (!cards.rows || cards.failures.some(item => item.profile === kept.profile && (!item.project || item.project === kept.project)));
  const own = cards.rows?.find(row => row.key === chosen?.key && hasConversation(row)) ?? (unread ? kept : undefined);
  const row = own ?? (phone ? undefined : first);
  useLayoutEffect(() => {
    last.current = row;
    if (!open) {
      setStep(undefined);
      setEnded(undefined);
      if (!chosen?.own) setChosen(undefined);
      return;
    }
    if (row?.key === chosen?.key) return;
    setStep(undefined);
    setChosen(row && { key: row.key, own: false });
    if (!inside) return;
    setInside(false);
    if (kept) setEnded(`${cardRef(kept)} ${groups.queue.some(item => item.key === kept.key) ? '不在跑了，在「队列」里' : '已结束，可在工单页看记录'}`);
  });
  const group = useRef<{ key?: string; value?: string }>({});
  useEffect(() => {
    if (open && row && group.current.key === row.key && group.current.value === 'waiting' && row.group === 'running') toast(`${cardRef(row)} 已转到「运行中」`);
    group.current = { key: row?.key, value: row?.group };
  }, [row?.key, row?.group]); // eslint-disable-line react-hooks/exhaustive-deps

  function goTo(next: 'run' | 'queue') {
    placed.current = true;
    if (next === tab) return;
    setTab(next);
    if (!chosen?.own) setChosen(undefined);
    setStep(undefined);
    setDetail(undefined);
    setInside(false);
  }
  /** The owner's own turn of the tab: what the cards said of an ended ticket was read. */
  const turnTo = (next: 'run' | 'queue') => { setEnded(undefined); goTo(next); };
  const counted = !cards.loading && Boolean(butlers.view || butlers.error);
  useLayoutEffect(() => { placed.current = false; }, [opened]);
  useLayoutEffect(() => {
    if (open && counted && !placed.current && !focusRequest) goTo(!groups.waiting.length && groups.queueAsks ? 'queue' : 'run');
  }, [open, opened, counted, focusRequest]); // eslint-disable-line react-hooks/exhaustive-deps

  const matchesProject = (profile: string, name: string) => !project || `${profile}/${name}` === project;
  const lines = {
    waiting: groups.waiting,
    running: groups.running.map(item => ({ kind: 'card', key: item.key, row: item }) as WaitingLine),
  };
  const all = Object.values(lines).flat();
  const at = (line: WaitingLine) => [line.kind === 'card' ? line.row.profile : line.row.cell, line.row.project] as const;
  const shown = (list: readonly WaitingLine[]) => list.filter(line => matchesProject(...at(line)));
  const projects = useMemo(() => [...butlers.view?.rows ?? []].sort((a, b) => a.project.localeCompare(b.project) || a.cell.localeCompare(b.cell)), [butlers.view]);
  const detailRow = cards.rows?.find(item => item.key === detail && (item.status === 'queued' || !item.wi));
  // Its ticket moved on: the detail does not come back by itself.
  useEffect(() => { if (detail && cards.rows && !detailRow) setDetail(undefined); }, [detail, detailRow, cards.rows]);
  // An open panel reads again while visible, for a change no event told of.
  useEffect(() => {
    if (!open || !connectionKey) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') butlers.reload();
    }, 15_000);
    return () => clearInterval(timer);
  }, [open, connectionKey, butlers.reload]);
  const reread = () => { butlers.reload(); return cards.reload(); };

  useEffect(() => {
    if (!open || !focusRequest || focusRequest === consumed.current || cards.loading) return;
    consumed.current = focusRequest;
    onFocusDone?.();
    const found = cardOf(focusRequest.wi);
    if (found) show(found);
  }, [open, focusRequest, cards.loading, cards.rows]); // eslint-disable-line react-hooks/exhaustive-deps

  const cardButton = (key: string) => pane.current?.querySelector<HTMLElement>(`[data-card="${CSS.escape(key)}"]`);
  function openCard(item: CardRow) {
    placed.current = true;
    if (item.wi && item.group === 'queue' && item.status !== 'queued') return onOpenWorkItem?.(item.wi);
    if (!hasConversation(item)) { setStep(undefined); setDetail(current => current === item.key ? undefined : item.key); return; }
    if (item.key !== row?.key) setStep(undefined);
    setDetail(undefined);
    setEnded(undefined);
    setChosen({ key: item.key, own: true });
    setInside(phone);
  }
  /** The ticket's card (`ref`: its wi_ ID or slug, `of`: whose, where two AIHubs may share it). */
  const cardOf = (ref: string, of?: ButlerRow) => cards.rows?.find(item => item.wi !== undefined && (item.wi === ref || item.slug === ref)
    && (!of || (item.profile === of.cell && item.project === of.project)));
  /** Goes to a ticket's card in the tab that has it. */
  function show(found: CardRow) {
    goTo(found.group === 'queue' ? 'queue' : 'run');
    if (!matchesProject(found.profile, found.project)) setProject('');
    if ((hasConversation(found) || found.status === 'queued') && found.key !== detail) openCard(found);
    requestAnimationFrame(() => cardButton(found.key)?.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
  }
  function openLine(line: WaitingLine) {
    if (line.kind === 'card') return openCard(line.row);
    const { slug } = line.item, asked = cardOf(slug, line.row);
    if (asked && hasConversation(asked)) show(asked);
    else onOpenWorkItem?.(slug);
  }
  function back() {
    setStep(undefined);
    setInside(false);
    if (row) requestAnimationFrame(() => cardButton(row.key)?.focus());
  }
  const conversation = open && row && (!phone || inside);
  useBackLayer('panel-level', Boolean(phone && conversation), back);

  const failuresText = cards.failures.map(failure => {
    const head = `${failure.profile}${failure.project ? `·${failure.project}` : ''}`;
    return failure.reason.startsWith(`${head}：`) ? failure.reason : `${head}：${failure.reason}`;
  }).join('；');
  const chip = (value: string, name: ReactNode, count: number) => <button type="button" key={value} className="run-project-tab"
    aria-pressed={value === project} onClick={() => setProject(value)}>{name} <small>{count}</small></button>;
  const nameOf = (item: ButlerRow) => projects.filter(other => other.project === item.project).length > 1 ? `${item.project} · ${item.cell}` : item.project;
  const broken = projects.flatMap(item => item.unread ? [{ ...item, unread: item.unread }] : []);
  /** The project filter of one tab, `keys` the project of each of its cards, and under it the projects whose tickets cannot start. */
  const chips = (keys: readonly string[]) => <>
    {(keys.length > 0 || broken.length > 0) && <div className="run-project-tabs" role="group" aria-label="按项目筛选卡片">
      {chip('', '全部', keys.length)}
      {projects.map(item => chip(rowKey(item), nameOf(item), keys.filter(key => key === rowKey(item)).length))}
    </div>}
    {broken.filter(item => matchesProject(item.cell, item.project)).map(item => {
      const { reason, unknown = [], invalid } = item.unread;
      const wrong = [...unknown.length ? [`有不认识的项 ${unknown.join('、')}`] : [], ...invalid === undefined ? [] : [`${invalid} 没有写或值不合法`]];
      return <p key={rowKey(item)} className="run-unread" role="status">
        {nameOf(item)}：{wrong.length ? `项目设置里${wrong.join('，')}` : reason}。修好之前它的工单不会开跑。
        {/* A phone has no project settings page. */}
        {phone && unknown.length > 0 && invalid === undefined && '请在电脑上打开项目设置清掉。'}
        {!phone && wrong.length > 0 && onOpenProjectSettings && <button type="button" className="run-link" onClick={() => onOpenProjectSettings(item.cell, item.project)}>打开项目设置</button>}
      </p>;
    })}
  </>;
  const empty = <div className="run-empty"><strong>现在没有在跑的票</strong><p>到「队列」确认一张，它开跑后会出现在这里。</p>
    <Button kind="primary" onClick={() => turnTo('queue')}>去「队列」</Button></div>;
  const note = cards.loading ? <ListNote className="jobs-note" kind="loading">正在读取工单列表…</ListNote>
    : cards.error ? <ListNote className="jobs-note" kind="error">{cards.error}</ListNote>
    : cards.unconfigured ? <div className="jobs-note"><p>尚未关联 AIHub · 项目</p>
      <p>在 设置 → AIHub 添加 AIHub，并给工作空间关联项目后，这里会列出进行中的工单。</p>
      {onOpenAIHubSettings && <button type="button" className="shell-button jobs-link jobs-note-action" onClick={onOpenAIHubSettings}>打开 设置 → AIHub</button>}</div>
    : undefined;
  const failed = failuresText && <ListNote className="jobs-note" kind="loading">{failuresText}</ListNote>;
  const asks = (count: number, title: string) => count > 0 && <span className="side-tab-asks" title={title} aria-label={title}>{count}</span>;
  return <aside ref={pane} className="shell-sidepanel jobs-pane run-pane" aria-label="运行态" hidden={!open} data-phone={phone || undefined}
    data-inside={phone && conversation ? '' : undefined}
    onFocus={event => {
      if (!event.target.closest('.run-conv')) return;
      placed.current = true;
      if (chosen && !chosen.own) setChosen({ ...chosen, own: true });
    }}
    onKeyDown={event => {
      // Its own Esc closes the flyout from inside it; here the focus is elsewhere in the panel.
      if (event.key !== 'Escape' || !step || !row || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if ((event.target as Element).closest('dialog')) return;
      event.preventDefault();
      stepCell(pane.current, step)?.focus();
      setStep(undefined);
    }}>
    <SidePanelTabs label="运行态" panelId={panelId} active={tab} onSelect={id => turnTo(id === 'queue' ? 'queue' : 'run')}
      tabs={[{ id: 'run', label: '运行态', badge: <><span className="side-tab-count">{all.length}</span>
        {asks(groups.waiting.length, `${groups.waiting.length} 件卡住了，等你`)}</> },
      { id: 'queue', label: '队列', badge: <><span className="side-tab-count">{groups.queue.filter(item => item.status !== 'draft').length}</span>
        {asks(groups.queueAsks, `${groups.queueAsks} 张等你确认或没跑起来`)}</> }]}
      closeIcon={closeIcon} collapseLabel="关闭运行态" onCollapse={onClose}
      actions={<button type="button" className="shell-button shell-icon-button jobs-refresh" aria-label="刷新运行态" title="刷新运行态"
        disabled={!connectionKey} onClick={() => void reread()}>
        <svg className="shell-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"
          strokeLinejoin="round"><path d="M13.5 6a5.7 5.7 0 1 0 .1 3.8M13.5 2.5V6H10" /></svg></button>} />
    <div id={panelId} className="run-panel" role="tabpanel" aria-labelledby={sidePanelTabId(panelId, tab === 'run' ? 0 : 1)}>
      {!connectionKey ? <p className="jobs-note">未连接主机</p> : <>
        {/* Hidden, not gone: what is typed, the cursor and the place read stay as they were. */}
        <div className="run-tab" hidden={tab !== 'run'}>
          <section className="run-cards" aria-label="运行卡片" hidden={Boolean(phone && conversation)}>
            {ended && <p className="run-ended" role="status">{ended}</p>}
            {chips(all.map(line => at(line).join('/')))}
            {tab === 'run' && (note ?? (all.length === 0 ? empty
              : project && !shown(all).length ? <p className="run-empty">{projects.find(item => rowKey(item) === project)?.project ?? project} 没有在跑的票</p>
              : null))}
            {butlers.error && !butlers.view && <ListNote className="jobs-note" kind="error">无法读取票管家的提问：{butlers.error}</ListNote>}
            {tab === 'run' && failed}
            {cardGroups.map(({ value, label }) => value !== 'queue' && <CardGroup key={value} value={value} label={label} lines={shown(lines[value])} labels={labels}
              pressed={phone ? undefined : row?.key ?? ''} expanded={detailRow?.key} onOpen={openLine} />)}
          </section>
          {conversation ? <TicketConversation key={row.key} row={row} asks={runAsks(butlers.view?.rows, row.profile, row.project, [row.wi, row.slug])}
            onAnswered={() => void reread()} onBack={phone ? back : undefined} onOpenWorkItem={onOpenWorkItem} ticketButler={ticketButler}
            labels={labels} catalogs={catalogs} useSettings={useSettings} renderStep={renderStep} phone={phone} panel={pane}
            step={step} onStep={next => { setStep(next); setDetail(undefined); }} />
            : !phone && all.length > 0 && !cards.loading && empty}
        </div>
        <section className="run-cards" aria-label="队列卡片" hidden={tab !== 'queue'}>
          {chips(groups.queue.map(item => `${item.profile}/${item.project}`))}
          {tab === 'queue' && (note ?? (!groups.queue.some(item => matchesProject(item.profile, item.project)) && <p className="run-empty">没有还没开跑的工单</p>))}
          {tab === 'queue' && failed}
          <QueueTab open={open} rows={groups.queue} truncated={cards.truncated} shows={matchesProject} filtered={Boolean(project)}
            labels={labels} expanded={detailRow?.key} reload={cards.reload} onOpen={openCard} onChat={onChat} />
        </section>
      </>}
    </div>
    {open && detailRow && <RunFlyout row={detailRow} anchor={pane} phone={phone} catalogs={catalogs} onClose={() => setDetail(undefined)}
      onAnswered={reread} onOpenWorkItem={onOpenWorkItem} onOpenTask={onOpenTask} labels={labels} renderStep={renderStep}
      asks={runAsks(butlers.view?.rows, detailRow.profile, detailRow.project, [detailRow.wi, detailRow.slug])} />}
  </aside>;
}
