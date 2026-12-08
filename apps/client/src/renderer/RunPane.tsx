import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '../shared/contract.ts';
import type { JobRow, Session, TaskRow, Transport } from '../shared/contract.ts';
import { runningTask } from '../shared/jobs-wire.ts';
import { clockTime, stepLabel, WorkStatus } from './WorkStepPreview.tsx';
import { answerButler, butlerAttention, readButlers, restartButler, rowAttention } from './butler-client.ts';
import type { ButlerPending, ButlerRow, ButlerState, ButlerView } from './butler-client.ts';
import { ButlerHandbook } from './ButlerHandbook.tsx';
import { cardKey, RunFlyout } from './RunFlyout.tsx';
import type { RunCard } from './RunFlyout.tsx';
import { SidePanelTabs, sidePanelTabId } from './SidePanelTabs.tsx';
import { usePhone } from './mobile-shell.ts';
import { usePoll } from './poll.ts';
import { call } from './transport.ts';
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
const title = (card: RunCard) => card.kind === 'job' ? card.row.goal ?? '' : card.row.goal.split('\n').map(line => line.trim()).find(Boolean) ?? card.row.id;
const ref = (card: RunCard) => card.kind === 'job' ? card.row.slug.replace(/^.*(#\d+)$/, '$1') : '任务';
const projectOf = (card: RunCard) => card.kind === 'job' ? card.row.project ?? card.row.slug.replace(/#\d+$/, '') : card.row.project;

/** The running work items and tasks this host reads, again while the panel shows. */
function useCards(transport: Transport, connectionKey: string | undefined, open: boolean, revision: number) {
  const [jobs, setJobs] = useState<{ rows?: JobRow[]; error?: string; unconfigured?: boolean }>();
  const [tasks, setTasks] = useState<TaskRow[]>([]);
  usePoll(async signal => {
    if (!connectionKey) return;
    const [jobRead, taskRead] = await Promise.allSettled([call(transport, 'jobs', { key: connectionKey }), call(transport, 'tasks', { key: connectionKey })]);
    if (signal.aborted) return;
    if (jobRead.status === 'fulfilled') {
      const result = jobRead.value;
      setJobs(result.jobs === null ? { error: result.reason || '无法读取工单列表。' } : { rows: result.jobs, unconfigured: result.unconfigured });
    } else setJobs(current => ({ rows: current?.rows, error: errorText(jobRead.reason) }));
    if (taskRead.status === 'fulfilled') setTasks((taskRead.value.tasks ?? []).filter(row => runningTask(row.status)));
  }, open && connectionKey ? openPollMs : undefined, [transport, connectionKey, open, revision]);
  const cards = useMemo<RunCard[]>(() => [...(jobs?.rows ?? []).map(row => ({ kind: 'job' as const, row })),
    ...tasks.map(row => ({ kind: 'task' as const, row }))], [jobs?.rows, tasks]);
  return { cards, loading: !jobs, error: jobs?.error, unconfigured: jobs?.unconfigured };
}

function Pending({ item, answered, onAnswer, onSpeak }: {
  item: ButlerPending; answered?: string; onAnswer: (option: { id: string; label: string }) => Promise<void>; onSpeak: () => void;
}) {
  const [state, setState] = useState<{ busy?: true; error?: string }>({});
  const tag = ['待你确认', clockTime.format(new Date(item.at)), item.slug, item.step && `${stepLabel(item.step)} 步`].filter(Boolean).join(' · ');
  return <article className="butler-ask" data-done={answered !== undefined || undefined} aria-label={`待你确认：${item.title}`}>
    <small className="butler-tag">{answered !== undefined ? `已回答 · ${clockTime.format(new Date(item.at))}` : tag}</small>
    <h4>{item.title}</h4>
    {answered !== undefined ? <p>→ 你：{answered}</p> : <>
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

type Props = {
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
  /** The butler's session in the shell's own session component (its composer kept by App, like a conversation tab's). */
  renderButler: (session: Session, row: ButlerRow) => ReactNode;
};

/**
 * 「运行态」: the running cards on top (they scroll sideways; a click opens the run detail beside the panel) and below a
 * tab per project's butler — its state, its questions for the owner and its conversation.
 */
export function RunPane({ connectionKey, transport, open, onClose, butlers, focusRequest, onFocusDone, onOpenWorkItem, onOpenTask, modelScope,
  closeIcon, workspaceRevision = 0, onOpenAIHubSettings, renderButler }: Props) {
  const phone = usePhone();
  const panelId = useId();
  const pane = useRef<HTMLElement>(null);
  const [revision, setRevision] = useState(0);
  const { cards, loading, error, unconfigured } = useCards(transport, connectionKey, open, revision + workspaceRevision);
  const [project, setProject] = useState('');
  const [selected, setSelected] = useState<string>();
  const [tab, setTab] = useState<string>();
  const [handbook, setHandbook] = useState<ButlerRow>();
  // Answered questions stay on screen greyed; the host's next read no longer lists them.
  const [answered, setAnswered] = useState<readonly { row: string; item: ButlerPending; label: string }[]>([]);
  const consumed = useRef<Props['focusRequest']>(undefined);
  const projects = [...new Set(cards.map(projectOf).filter(Boolean))].sort();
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
            <b>正在运行</b><span className="run-muted">{loading ? '读取中…' : `${shown.length} 张`}</span>
            {projects.length > 1 && <select aria-label="按项目筛选" value={project} onChange={event => setProject(event.target.value)}>
              <option value="">全部项目</option>{projects.map(name => <option key={name} value={name}>{name}</option>)}</select>}
          </div>
          {error && <p className="run-error" role="alert">{error}</p>}
          {unconfigured ? <div className="jobs-note"><p>尚未关联 AIHub · 项目</p>
            {onOpenAIHubSettings && <button type="button" className="shell-button jobs-link jobs-note-action" onClick={onOpenAIHubSettings}>打开 设置 → AIHub</button>}</div>
            : !loading && shown.length === 0 ? <p className="run-muted run-cards-empty">暂无运行中的工单</p>
            : <ul className="run-strip">{shown.map(item => {
              const key = cardKey(item);
              const parked = item.row.status === 'parked' || item.row.status === 'blocked';
              return <li key={key}><button type="button" className="run-card" aria-pressed={key === selected} data-parked={parked || undefined}
                aria-label={`${item.kind === 'job' ? item.row.slug : `任务 ${item.row.id}`} ${title(item)}`.trim()}
                onClick={() => setSelected(key === selected ? undefined : key)}>
                <span className="run-card-head"><b>{ref(item)}</b>
                  <small>{item.kind === 'job' && item.row.currentStep ? stepLabel(item.row.currentStep) : ''}</small></span>
                <span className="run-card-title">{title(item)}</span>
                <WorkStatus value={item.row.status} />
              </button></li>;
            })}</ul>}
        </section>
        <section className="run-butlers" aria-label="管家">
          {butlers.error && !butlers.view ? <p className="run-error" role="alert">无法读取管家：{butlers.error}</p>
            : !butlers.view ? <p className="run-muted run-butler-note" role="status">正在读取管家…</p>
            : !rows.length ? <p className="run-muted run-butler-note">没有映射的项目，管家未启动。</p>
            : <>
              <div className="run-butler-tabs" role="tablist" aria-label="项目管家">
                {rows.map(row => {
                  const count = rowAttention(row);
                  return <button type="button" role="tab" key={rowKey(row)} aria-selected={row === active} className="run-butler-tab"
                    onClick={() => setTab(rowKey(row))} aria-label={`${row.project}${ambiguous(row) ? ` · ${row.cell}` : ''}${count ? `，${count} 件待处理` : ''}`}>
                    {row.project}{ambiguous(row) && <small> · {row.cell}</small>}
                    {count > 0 && <span className="run-badge" aria-hidden="true">{count}</span>}
                  </button>;
                })}
              </div>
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
        </section>
      </>}
    </div>
    {open && card && <RunFlyout card={card} anchor={pane} phone={phone} modelScope={modelScope} onClose={() => setSelected(undefined)}
      onOpenWorkItem={onOpenWorkItem} onOpenTask={onOpenTask} />}
    {handbook && <ButlerHandbook cell={handbook.cell} project={handbook.project} onClose={() => setHandbook(undefined)} />}
  </aside>;
}
