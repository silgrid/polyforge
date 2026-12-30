import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { cardGroups, errorText } from '@polyforge/contract';
import type { CardRow, CellRef } from '@polyforge/contract';
import { cellLabel, useBackLayer, usePhone, type OpenWorkItem } from '@polyforge/ui/kit/browser';
import { Button, EmptyState, ListNote, SidePanelTabs, sidePanelTabId, toast } from '@polyforge/ui/kit/components';
import { QueueTab } from './QueueTab.tsx';
import { CardGroup, cardRef, hasConversation, hubName } from './RunCards.tsx';
import { inScope, RunFilter, type RunScope } from './RunFilter.tsx';
import { RunFlyout } from './RunFlyout.tsx';
import { stepCell, TicketConversation } from './TicketConversation.tsx';
import type { RenderStep, RunTicketButler } from './RunView.tsx';
import type { StepModels } from './StepSettings.tsx';
import { useInboxRefresh } from './LivePanels.tsx';
import { readButlers, runAsks, type ButlerRow, type ButlerView } from './butler-client.ts';
import type { WorkLabels } from './ButlerAsk.tsx';
import { groupRunCards, unreadIn, type CardProject, type CardsRead, type OpenTicketChat, type WaitingLine } from './cards.ts';
import './jobs-pane.css';
import './run-pane.css';

export type ButlerRead = { view?: ButlerView; error?: string; reload: () => void };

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
  opened?: number;
  onClose: () => void;
  butlers: ButlerRead;
  cells?: readonly CellRef[];
  cards: CardsRead; cardProjects: readonly CardProject[];
  focusRequest?: RunPaneFocus;
  onFocusDone?: () => void;
  onOpenWorkItem?: OpenWorkItem;
  onChat?: OpenTicketChat;
  onOpenTask?: (task: { id: string; profile: string; project: string; status: string; goal: string }) => void;
  models?: StepModels;
  ticketButler?: RunTicketButler;
  closeIcon: ReactNode;
  onOpenAIHubSettings?: () => void;
  onOpenProjectSettings?: (cell: string, project: string) => void;
  labels: WorkLabels;
  renderStep: RenderStep;
};

export function RunPane({ connectionKey, open, opened, onClose, butlers, cells, cards, cardProjects, focusRequest, onFocusDone, onOpenWorkItem, onChat, onOpenTask, models,
  ticketButler, closeIcon, onOpenAIHubSettings, onOpenProjectSettings, labels, renderStep }: Props) {
  const phone = usePhone();
  const panelId = useId();
  const pane = useRef<HTMLElement>(null);
  const hubOf = useCallback((profile: string, project: string) => cardProjects.some(other => other.project === project && other.profile !== profile)
    ? cellLabel(cells, profile) : undefined, [cardProjects, cells]);
  const projects = useMemo(() => [...butlers.view?.rows ?? []].sort((a, b) => a.project.localeCompare(b.project) || a.cell.localeCompare(b.cell))
    .map(item => ({ ...item, hub: hubOf(item.cell, item.project) })), [butlers.view, hubOf]);
  const rows = useMemo(() => cards.rows?.map(row => ({ ...row, hub: hubOf(row.profile, row.project) })), [cards.rows, hubOf]);
  const groups = useMemo(() => groupRunCards(rows, projects), [rows, projects]);
  const [picked, setScope] = useState<RunScope>({});
  const scope = butlers.view?.rows.some(item => inScope(picked, { profile: item.cell, project: item.project })) ? picked : {};
  const [tab, setTab] = useState<'run' | 'queue'>('run');
  const placed = useRef(false);
  const [chosen, setChosen] = useState<{ key: string; own: boolean }>();
  const [inside, setInside] = useState(false);
  const [step, setStep] = useState<string>();
  const [detail, setDetail] = useState<string>();
  const [ended, setEnded] = useState<string>();
  const consumed = useRef<Props['focusRequest']>(undefined);

  const first = [...groups.waiting.flatMap(line => line.kind === 'card' ? [line.row] : []), ...groups.running].find(hasConversation);
  const last = useRef<CardRow>(undefined);
  const kept = last.current?.key === chosen?.key ? last.current : undefined;
  const unread = kept && (!cards.rows || unreadIn(cards.failures, kept));
  const own = rows?.find(row => row.key === chosen?.key && hasConversation(row)) ?? (unread ? kept : undefined);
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
  }, [row?.key, row?.group]);

  function goTo(next: 'run' | 'queue') {
    placed.current = true;
    if (next === tab) return;
    setTab(next);
    if (!chosen?.own) setChosen(undefined);
    setStep(undefined);
    setDetail(undefined);
    setInside(false);
  }
  const turnTo = (next: 'run' | 'queue') => { setEnded(undefined); goTo(next); };
  const counted = !cards.loading && Boolean(butlers.view || butlers.error);
  useLayoutEffect(() => { placed.current = false; }, [opened]);
  useLayoutEffect(() => {
    if (open && counted && !placed.current && !focusRequest) goTo(!groups.waiting.length && groups.queueAsks ? 'queue' : 'run');
  }, [open, opened, counted, focusRequest]);

  const matchesProject = (profile: string, name: string) => inScope(scope, { profile, project: name });
  const lines = {
    waiting: groups.waiting,
    running: groups.running.map(item => ({ kind: 'card', key: item.key, row: item }) as WaitingLine),
  };
  const all = Object.values(lines).flat();
  const at = (line: WaitingLine) => [line.kind === 'card' ? line.row.profile : line.row.cell, line.row.project] as const;
  const shown = (list: readonly WaitingLine[]) => list.filter(line => matchesProject(...at(line)));
  const detailRow = rows?.find(item => item.key === detail && (item.status === 'queued' || !item.wi));
  useEffect(() => { if (detail && cards.rows && !detailRow) setDetail(undefined); }, [detail, detailRow, cards.rows]);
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
  }, [open, focusRequest, cards.loading, cards.rows]);

  const cardButton = (key: string) => pane.current?.querySelector<HTMLElement>(`[data-card="${CSS.escape(key)}"]`);
  function openCard(item: CardRow) {
    placed.current = true;
    if (item.wi && item.group === 'queue' && item.status !== 'queued') return onOpenWorkItem?.(item.wi, item);
    if (!hasConversation(item)) { setStep(undefined); setDetail(current => current === item.key ? undefined : item.key); return; }
    if (item.key !== row?.key) setStep(undefined);
    setDetail(undefined);
    setEnded(undefined);
    setChosen({ key: item.key, own: true });
    setInside(phone);
  }
  const cardOf = (ref: string, of?: ButlerRow) => rows?.find(item => item.wi !== undefined && (item.wi === ref || item.slug === ref)
    && (!of || (item.profile === of.cell && item.project === of.project)));
  function show(found: CardRow) {
    goTo(found.group === 'queue' ? 'queue' : 'run');
    if (!matchesProject(found.profile, found.project)) setScope({});
    if ((hasConversation(found) || found.status === 'queued') && found.key !== detail) openCard(found);
    requestAnimationFrame(() => cardButton(found.key)?.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
  }
  function openLine(line: WaitingLine) {
    if (line.kind === 'card') return openCard(line.row);
    const { slug } = line.item, asked = cardOf(slug, line.row);
    if (asked && hasConversation(asked)) show(asked);
    else onOpenWorkItem?.(slug, { profile: line.row.cell });
  }
  function back() {
    setStep(undefined);
    setInside(false);
    if (row) requestAnimationFrame(() => cardButton(row.key)?.focus());
  }
  const conversation = open && row && (!phone || inside);
  useBackLayer('panel-level', Boolean(phone && conversation), back);

  const failuresText = cards.failures.map(failure => {
    const [head, shown] = [failure.profile, cellLabel(cells, failure.profile)].map(name => `${name}${failure.project ? `·${failure.project}` : ''}：`);
    return shown + (failure.reason.startsWith(head!) ? failure.reason.slice(head!.length) : failure.reason);
  }).join('；');
  const broken = projects.flatMap(item => item.unread ? [{ ...item, unread: item.unread }] : []);
  const pairs = projects.map(item => ({ profile: item.cell, project: item.project }));
  const chips = (own: readonly CardProject[]) => <>
    {(own.length > 0 || broken.length > 0) && <RunFilter projects={pairs} cells={cells} cards={own} scope={scope} onScope={setScope} pane={pane} />}
    {broken.filter(item => matchesProject(item.cell, item.project)).map(item => {
      const { reason, unknown = [], invalid, file } = item.unread;
      const wrong = [...unknown.length ? [`有不认识的项 ${unknown.join('、')}`] : [], ...invalid === undefined ? [] : [`${invalid} 没有写或值不合法`]];
      return <p key={rowKey(item)} className="run-unread" role="status">
        {hubName(item.project, item.hub)}：{wrong.length ? `项目设置里${wrong.join('，')}` : reason}。修好之前它的工单不会开跑。
        {phone && unknown.length > 0 && invalid === undefined && '请在电脑上打开项目设置清掉。'}
        {file && `文件：${file}`}
        {!phone && wrong.length > 0 && onOpenProjectSettings && <button type="button" className="run-link" onClick={() => onOpenProjectSettings(item.cell, item.project)}>打开项目设置</button>}
      </p>;
    })}
  </>;
  const empty = <EmptyState className="run-empty" title="现在没有在跑的票"
    actions={<Button kind="primary" onClick={() => turnTo('queue')}>去「队列」</Button>}>到「队列」确认一张，它开跑后会出现在这里。</EmptyState>;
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
      if (event.key !== 'Escape' || !step || !row || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      if ((event.target as Element).closest('dialog')) return;
      event.preventDefault();
      stepCell(pane.current, step)?.focus();
      setStep(undefined);
    }}>
    <SidePanelTabs label="运行态" panelId={panelId} active={tab} onSelect={id => turnTo(id === 'queue' ? 'queue' : 'run')}
      tabs={[{ id: 'run', label: '运行态', badge: <><span className="side-tab-count">{all.length}</span>
        {asks(groups.waiting.length, `${groups.waiting.length} 件卡住了，等你`)}</> },
      { id: 'queue', label: '队列', badge: <><span className="side-tab-count">{groups.queue.length}</span>
        {asks(groups.queueAsks, `${groups.queueAsks} 张等你核对、等你确认或没跑起来`)}</> }]}
      closeIcon={closeIcon} collapseLabel="关闭运行态" onCollapse={onClose}
      actions={<button type="button" className="shell-button shell-icon-button jobs-refresh" aria-label="刷新运行态" title="刷新运行态"
        disabled={!connectionKey} onClick={() => void reread()}>
        <svg className="shell-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round"
          strokeLinejoin="round"><path d="M13.5 6a5.7 5.7 0 1 0 .1 3.8M13.5 2.5V6H10" /></svg></button>} />
    <div id={panelId} className="run-panel" role="tabpanel" aria-labelledby={sidePanelTabId(panelId, tab === 'run' ? 0 : 1)}>
      {!connectionKey ? <EmptyState className="run-empty">未连接主机</EmptyState> : <>
        <div className="run-tab" hidden={tab !== 'run'}>
          <section className="run-cards" aria-label="运行卡片" hidden={Boolean(phone && conversation)}>
            {ended && <p className="run-ended" role="status">{ended}</p>}
            {chips(all.map(line => { const [profile, project] = at(line); return { profile, project }; }))}
            {tab === 'run' && (note ?? (all.length === 0 ? empty
              : scope.profile && !shown(all).length ? <EmptyState className="run-empty">{scope.project ?? cellLabel(cells, scope.profile)} 没有在跑的票</EmptyState>
              : null))}
            {butlers.error && !butlers.view && <ListNote className="jobs-note" kind="error">无法读取票管家的提问：{butlers.error}</ListNote>}
            {tab === 'run' && failed}
            {cardGroups.map(({ value, label }) => value !== 'queue' && <CardGroup key={value} value={value} label={label} lines={shown(lines[value])} labels={labels}
              pressed={phone ? undefined : row?.key ?? ''} expanded={detailRow?.key} onOpen={openLine} />)}
          </section>
          {conversation ? <TicketConversation key={row.key} row={row} asks={runAsks(butlers.view?.rows, row.profile, row.project, [row.wi, row.slug])}
            onAnswered={() => void reread()} onBack={phone ? back : undefined} onOpenWorkItem={onOpenWorkItem} ticketButler={ticketButler}
            labels={labels} models={models} renderStep={renderStep} phone={phone} panel={pane}
            step={step} onStep={next => { setStep(next); setDetail(undefined); }} />
            : !phone && all.length > 0 && !cards.loading && empty}
        </div>
        <section className="run-cards" aria-label="队列卡片" hidden={tab !== 'queue'}>
          {chips(groups.queue)}
          {tab === 'queue' && (note ?? (!groups.queue.some(item => matchesProject(item.profile, item.project)) && <EmptyState className="run-empty">没有还没开跑的工单</EmptyState>))}
          {tab === 'queue' && failed}
          <QueueTab open={open} rows={groups.queue} truncated={cards.truncated} shows={matchesProject} filtered={Boolean(scope.project)}
            labels={labels} expanded={detailRow?.key} reload={cards.reload} onOpen={openCard} onChat={onChat} />
        </section>
      </>}
    </div>
    {open && detailRow && <RunFlyout row={detailRow} cells={cells} anchor={pane} phone={phone} catalogs={models?.catalogs} onClose={() => setDetail(undefined)}
      onAnswered={reread} onOpenWorkItem={onOpenWorkItem} onOpenTask={onOpenTask} labels={labels} renderStep={renderStep}
      asks={runAsks(butlers.view?.rows, detailRow.profile, detailRow.project, [detailRow.wi, detailRow.slug])} />}
  </aside>;
}
