import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '../../../../packages/contract/src/index.ts';
import type { JobRow, ListFailure, Session, TaskRow, Transport } from '../../../../packages/contract/src/index.ts';
import { useAfterOutage } from '@polyforge/ui/kit/browser';
import { connectionLost, hostJson } from '@polyforge/ui/kit/browser';
import { ListNote } from '@polyforge/ui/kit/components';
import { runningTask, taskElapsed, workListing } from '../../../../packages/contract/src/index.ts';
import type { WorkRow } from '../../../../packages/contract/src/index.ts';
import { clockTime, stepLabel, WorkStatus } from './WorkStepPreview.tsx';
import { formatDuration } from '@polyforge/ui/kit/browser';
import { answerButler, butlerAttention, readButlers, restartButler, rowAttention } from './butler-client.ts';
import type { ButlerPending, ButlerRow, ButlerState, ButlerView } from './butler-client.ts';
import { ButlerHandbook } from './ButlerHandbook.tsx';
import { cardKey, cardRef, RunFlyout } from './RunFlyout.tsx';
import type { RunCard } from './RunFlyout.tsx';
import { SidePanelTabs, sidePanelTabId } from '@polyforge/ui/kit/components';
import { usePhone } from '@polyforge/ui/kit/browser';
import { usePoll } from '@polyforge/ui/kit/browser';
import { ProjectButlers, ProjectFeed, useRunningJobs } from '@polyforge/ui/execution';
import type { RunClient } from './RunFlyout.tsx';
import { call } from '@polyforge/ui/kit/browser';
import './jobs-pane.css';
import './run-pane.css';

/** How often the panel reads the running cards and the butlers while it shows; the top bar's count reads more slowly. */
const openPollMs = 15_000;
const closedPollMs = 60_000;

export type ButlerRead = { view?: ButlerView; error?: string; reload: () => void; replace: (row: ButlerRow) => void };

/** The butlers of this host, read while connected: the 运行态 button's count and the panel's tabs share one read. */
export function useButlers(connected: boolean, open: boolean): ButlerRead {
  const [read, setRead] = useState<{ view?: ButlerView; error?: string }>({});
  const [again, setAgain] = useState(0);
  usePoll(async signal => {
    if (!connected) return;
    try {
      const view = await readButlers(signal);
      if (!signal.aborted) setRead({ view });
    } catch (error) {
      if (!signal.aborted) setRead(current => ({ view: current.view, error: errorText(error) }));
    }
  }, connected ? open ? openPollMs : closedPollMs : undefined, [connected, open, again]);
  const reload = useCallback(() => setAgain(value => value + 1), []);
  const replace = useCallback((row: ButlerRow) => setRead(current => current.view ? { ...current, view: { ...current.view,
    rows: current.view.rows.map(item => item.cell === row.cell && item.project === row.project ? row : item) } } : current), []);
  return useMemo(() => ({ ...read, reload, replace }), [read, reload, replace]);
}
export const butlerCount = (read: ButlerRead) => read.view ? butlerAttention(read.view.rows) : 0;

const stateLabels: Record<ButlerState, string> = {
  running: '管家运行中', starting: '管家启动中', restarting: '管家重启中', stopped: '管家已停止', 'no-model': '没有可用模型',
};
const kilo = (value: number) => value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);
const rowKey = (row: Pick<ButlerRow, 'cell' | 'project'>) => `${row.cell}/${row.project}`;
const title = (card: RunCard) => card.kind === 'task' ? card.row.goal.split('\n').map(line => line.trim()).find(Boolean) ?? card.row.id : card.row.goal ?? '';
const ref = (card: RunCard) => card.kind === 'task' ? '任务' : (card.kind === 'job' ? card.row.slug : card.row.slug ?? card.row.id).replace(/^.*(#\d+)$/, '$1');
const projectOf = (card: RunCard) => card.kind === 'job' ? card.row.project ?? card.row.slug.replace(/#\d+$/, '') : card.row.project;
const cardLabel = (card: RunCard) => card.kind === 'task' ? `任务 ${card.row.id}` : card.kind === 'analysis' ? `分析 ${cardRef(card)}` : card.row.slug;

/** The running work items and tasks this host reads while the panel shows. */
function useCards(transport: Transport, connectionKey: string | undefined, open: boolean, revision: number, live: boolean) {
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
  useRunningJobs(live && !!connectionKey && open, read, revision + outage.again);
  usePoll(signal => !live && read(signal), undefined, [live, transport, connectionKey, open, revision, outage.again]);
  usePoll(read, !live && open && connectionKey && busy ? openPollMs : undefined, [transport, connectionKey, open, revision], false);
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

/** The host's wording of a held answer (选项 id「label」 or 「text」) as the owner gave it. */
const heldReply = (reply: string) => /^选项 \S+「([\s\S]*)」$/.exec(reply)?.[1] ?? /^「([\s\S]*)」$/.exec(reply)?.[1] ?? reply;

function Pending({ item, answered, onAnswer, onSpeak }: {
  item: ButlerPending; answered?: string; onAnswer: (option: { id: string; label: string }) => Promise<void>; onSpeak: () => void;
}) {
  const [state, setState] = useState<{ busy?: true; error?: string }>({});
  const tag = ['待你确认', clockTime.format(new Date(item.at)), item.slug, item.step && `${stepLabel(item.step)} 步`].filter(Boolean).join(' · ');
  const reply = answered ?? (item.answered && heldReply(item.answered.reply));
  return <article className="butler-ask" data-done={reply !== undefined || undefined} aria-label={`待你确认：${item.title}`}>
    <small className="butler-tag">{item.answered ? '已答复，等管家这一轮结束后送达' : answered !== undefined ? `已回答 · ${clockTime.format(new Date(item.at))}` : tag}</small>
    <h4>{item.title}</h4>
    {reply !== undefined ? <p>→ 你：{reply}</p> : <>
      {item.body && <p className="butler-ask-body">{item.body}</p>}
      <div className="butler-ask-options">
        {item.options.map(option => <button type="button" key={option.id} className="shell-button" data-recommended={option.recommended || undefined}
          disabled={state.busy} onClick={async () => {
            setState({ busy: true });
            try { await onAnswer(option); setState({}); } catch (error) { setState({ error: errorText(error) }); }
          }}>{option.recommended ? `按建议：${option.label}` : option.label}</button>)}
        <button type="button" className="shell-button" onClick={onSpeak}>我来说</button>
      </div>
      {state.error && <p className="run-error" role="alert">{state.error}</p>}
    </>}
  </article>;
}

function ButlerStatus({ row, onRestart, onHandbook }: { row: ButlerRow; onRestart: () => Promise<void>; onHandbook: () => void }) {
  const [state, setState] = useState<{ busy?: true; error?: string }>({});
  return <div className="butler-status" role="status" data-state={row.state}>
    <span className="butler-state">● {stateLabels[row.state]}{row.reason && (row.state === 'stopped' || row.state === 'no-model') ? `：${row.reason}` : ''}</span>
    {row.context && <span>上下文 {kilo(row.context.used)} / {kilo(row.context.threshold)}</span>}
    {row.generation > 0 && <span>第 {row.generation} 个会话</span>}
    {row.lastHandoverAt && <span>上次交接 {clockTime.format(new Date(row.lastHandoverAt))}</span>}
    {row.harness && row.model && <span>模型 {row.harness}:{row.model}</span>}
    <button type="button" className="run-link" onClick={onHandbook}>手册</button>
    <button type="button" className="run-link" disabled={state.busy} onClick={async () => {
      setState({ busy: true });
      try { await onRestart(); setState({}); } catch (error) { setState({ error: errorText(error) }); }
    }}>{state.busy ? '正在重启…' : '重启'}</button>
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

export type ExecutionClient = {
  runs: RunClient;
  butlers: React.ComponentProps<typeof ProjectButlers>;
};

type Props = {
  execution?: ExecutionClient;
  connectionKey?: string;
  transport: Transport;
  open: boolean;
  onClose: () => void;
  butlers: ButlerRead;
  /** Open this work item's card once the cards are read. */
  focusRequest?: { wi: string };
  onFocusDone?: () => void;
  onOpenWorkItem?: (wi: string) => void;
  onOpenTask?: (task: TaskRow) => void;
  /** The page's own workstation, whose model catalog the step settings offer. */
  modelScope?: string;
  closeIcon: ReactNode;
  workspaceRevision?: number;
  onOpenAIHubSettings?: () => void;
  /** The registered workspaces: their work items whose analysis waits for the owner show as 分析 cards. */
  workspaces?: readonly string[];
  /** The butler's session in the shell's own session component (its composer kept by App, like a conversation tab's). */
  renderButler: (session: Session, row: ButlerRow) => ReactNode;
};

/**
 * 「运行态」: the project tabs sit above the running cards and the selected butler's conversation.
 */
export function RunPane({ connectionKey, transport, execution, open, onClose, butlers, focusRequest, onFocusDone, onOpenWorkItem, onOpenTask, modelScope,
  closeIcon, workspaceRevision = 0, onOpenAIHubSettings, workspaces = [], renderButler }: Props) {
  const phone = usePhone();
  const panelId = useId();
  const pane = useRef<HTMLElement>(null);
  const [revision, setRevision] = useState(0);
  const { cards: running, loading, error, reason, failure, unconfigured } = useCards(transport, connectionKey, open, revision + workspaceRevision, !!execution);
  const analyses = useAnalyses(workspaces, open && !execution, revision + workspaceRevision);
  const cards = useMemo<RunCard[]>(() => [...running, ...analyses.map(({ row, workspace }) => ({ kind: 'analysis' as const, row, workspace }))],
    [running, analyses]);
  const [project, setProject] = useState('');
  const [selected, setSelected] = useState<string>();
  const [tab, setTab] = useState<string>();
  const [handbook, setHandbook] = useState<ButlerRow>();
  // Answered questions stay on screen greyed; the host's next read no longer lists them.
  const [answered, setAnswered] = useState<readonly { row: string; item: ButlerPending; label: string }[]>([]);
  const consumed = useRef<Props['focusRequest']>(undefined);
  const shown = project ? cards.filter(card => projectOf(card) === project) : cards;
  const card = cards.find(item => cardKey(item) === selected);
  const rows = useMemo(() => [...butlers.view?.rows ?? []].sort((a, b) => a.project.localeCompare(b.project) || a.cell.localeCompare(b.cell)), [butlers.view]);
  const ambiguous = (row: ButlerRow) => rows.filter(item => item.project === row.project).length > 1;
  const active = rows.find(row => rowKey(row) === tab) ?? rows[0];

  useEffect(() => {
    if (!open || !focusRequest || focusRequest === consumed.current || loading) return;
    consumed.current = focusRequest;
    onFocusDone?.();
    const found = cards.find(item => item.kind === 'job' && item.row.wi === focusRequest.wi);
    if (found) setSelected(cardKey(found));
  }, [open, focusRequest, loading, cards]); // eslint-disable-line react-hooks/exhaustive-deps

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
            <span className="run-cards-count"><b>正在运行</b>{!loading && !error && <span className="run-muted">{shown.length} 张</span>}</span>
            {(rows.length > 0 || project) && <div className="run-project-controls">
              <button type="button" className="run-butler-tab" aria-pressed={!project} onClick={() => setProject('')}>全部卡片</button>
              {rows.length > 0 && <div className="run-butler-tabs" role="tablist" aria-label="项目管家">
                {rows.map(row => {
                  const count = rowAttention(row);
                  return <button type="button" role="tab" key={rowKey(row)} aria-selected={row === active} className="run-butler-tab"
                    onClick={() => {
                      setTab(rowKey(row));
                      setProject(row.project);
                      if (card && projectOf(card) !== row.project) setSelected(undefined);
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
              const step = item.kind === 'job' && item.row.currentStep ? stepLabel(item.row.currentStep) : undefined;
              const elapsed = item.kind === 'task' ? taskElapsed(item.row) : undefined;
              return <li key={key}><button type="button" className="run-card" aria-pressed={key === selected} data-parked={parked || undefined}
                aria-label={`${cardLabel(item)} ${title(item)}`.trim()} data-kind={item.kind}
                onClick={() => setSelected(key === selected ? undefined : key)}>
                <span className="run-card-head">
                  {item.kind !== 'task' && <b title={ref(item)}>{ref(item)}</b>}
                  <small className="run-card-tag">{item.kind === 'analysis' ? '分析' : item.kind === 'task' ? '任务' : '工单'}</small>
                </span>
                <span className="run-card-title">{title(item)}</span>
                <span className="run-card-meta">
                  <WorkStatus value={item.row.status} />
                  {step && <small title={step}>{step}</small>}
                  {elapsed !== undefined && <small>{formatDuration(elapsed)}</small>}
                </span>
              </button></li>;
            })}</ul>}</>}
        </section>
        {execution ? <>
          {open && execution.butlers.projects.map(({ hub, project }) => <ProjectFeed key={`${hub}/${project}`} hub={hub} project={project}
            read={async () => { setRevision(n => n + 1); }} />)}
          <ProjectButlers {...execution.butlers} />
        </> : <section className="run-butlers" aria-label="管家">
          {butlers.error && !butlers.view ? <p className="run-error" role="alert">无法读取管家：{butlers.error}</p>
            : !butlers.view ? <p className="run-muted run-butler-note" role="status">正在读取管家…</p>
            : !rows.length ? <p className="run-muted run-butler-note">没有映射的项目，管家未启动。</p>
            : <>
              {active && <div className="run-butler" role="tabpanel" aria-label={`${active.project} 的管家`}>
                <ButlerStatus key={rowKey(active)} row={active} onHandbook={() => setHandbook(active)}
                  onRestart={async () => {
                    const row = await restartButler(active.cell, active.project);
                    if (row) butlers.replace(row); else butlers.reload();
                  }} />
                {(active.pending.length > 0 || answered.some(entry => entry.row === rowKey(active))) && <div className="butler-asks">
                  {active.pending.map(item => <Pending key={item.id} item={item} onSpeak={speak}
                    onAnswer={async option => {
                      const row = await answerButler(active.cell, active.project, item.id, { option: option.id });
                      // Held on its item until the butler's turn ends: the host's row shows it so.
                      if (row?.pending.some(other => other.id === item.id && other.answered)) return butlers.replace(row);
                      setAnswered(current => [...current, { row: rowKey(active), item, label: option.label }]);
                      const after = row ?? active;
                      butlers.replace({ ...after, pending: after.pending.filter(other => other.id !== item.id) });
                    }} />)}
                  {answered.filter(entry => entry.row === rowKey(active)).map(entry => <Pending key={`done:${entry.item.id}`} item={entry.item}
                    answered={entry.label} onSpeak={speak} onAnswer={async () => undefined} />)}
                </div>}
                <div className="butler-session">
                  {active.sessionId && connectionKey ? <ButlerChat key={`${rowKey(active)}:${active.sessionId}`} transport={transport}
                    connectionKey={connectionKey} row={active} render={renderButler} />
                    : <p className="run-muted run-butler-note">{active.state === 'no-model' ? '没有可用模型，管家没有启动。请在 设置 › 模型 连接模型后点「重启」。'
                      : active.state === 'stopped' ? '管家已停止，点「重启」再试。' : '管家会话正在启动…'}</p>}
                </div>
              </div>}
            </>}
        </section>}
      </>}
    </div>
    {open && card && <RunFlyout runs={execution?.runs} card={card} anchor={pane} phone={phone} modelScope={modelScope} onClose={() => setSelected(undefined)}
      onDecided={() => setRevision(value => value + 1)}
      onOpenWorkItem={onOpenWorkItem} onOpenTask={onOpenTask} />}
    {handbook && <ButlerHandbook cell={handbook.cell} project={handbook.project} onClose={() => setHandbook(undefined)} />}
  </aside>;
}
