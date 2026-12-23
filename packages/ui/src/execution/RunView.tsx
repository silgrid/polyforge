import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { errorText, type LaneHeader, type Session, type Transport } from '@polyforge/contract';
import type { LedgerEntry, Run } from '@polyforge/execution/model';
import { call, dateMinute, formatDuration, useNow } from '@polyforge/ui/kit/browser';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';
import { topics } from '@polyforge/events';
import { useTopic } from '../kit/index.ts';
import { SessionPopover } from '@polyforge/ui/session/pane';
import { ButlerAsk, type WorkLabels } from './ButlerAsk.tsx';
import { RetryButton } from './RetryButton.tsx';
import { answerTicket, butlerStateLabels, readRunSummary, readTicketButler, restartButler, type ButlerPending, type ButlerTicketRead, type RunSummary } from './butler-client.ts';
import { runSteps, type RunDecisionView, type RunStepView, type RunSteps } from './run-steps.ts';
import './run-view.css';

export type RunSnapshot = { run: Run; ledger: readonly LedgerEntry[]; header: LaneHeader };
export type RunSettings = {
  skipped: readonly string[];
  render: (step: string | undefined, sessionStep?: boolean) => ReactNode;
  reload: () => void;
};
export type RunSettingsTarget = { wi: string; profile: string; phone: boolean };
export type RunSettingsHook = (target: RunSettingsTarget) => RunSettings;
export type RunTicketButler = {
  transport: Transport;
  connectionKey: string;
  /** `onAnswer`: what the composer sends is the owner's formal answer, given to this instead of the session. */
  renderSession: (session: Session, options: { beforeComposer: ReactNode; onAnswer?: (text: string) => Promise<void> }) => ReactNode;
};
export type RunViewProps = {
  snapshot?: RunSnapshot;
  hub: string;
  project: string;
  wi: string;
  labels: WorkLabels;
  catalogs?: SettingsHarnessCatalogs;
  phone?: boolean;
  renderStep: (session: string) => ReactNode;
  /** The owner's unanswered questions of this ticket, asked here whatever state it is in. */
  asks?: readonly ButlerPending[];
  /** The owner answered: the questions and the cards are read again. */
  onAnswered?: () => void;
  useSettings?: RunSettingsHook;
  ticketButler?: RunTicketButler;
  takingOver?: 'taking' | 'waiting';
  /** Shown in place of the run of a ticket that did not start: its 「重试」. */
  notStarted?: ReactNode;
};

const stateText: Record<RunStepView['state'], string> = {
  pending: '未开始', running: '运行中', done: '完成', skipped: '已跳过', stopped: '已中断',
};
const actionText: Record<RunDecisionView['action'], string> = {
  next: '推进', rework: '返工', accept: '送验', park: '暂停', done: '完成', fail: '失败',
};

/** The shared run view: title-less body of the run detail, with steps, selected step card, ticket butler and the composer's step row. */
export function RunView(props: RunViewProps) {
  const answers = useAnswers(props.asks, props.onAnswered);
  if (!props.snapshot) return <div className="run-view">
    <TicketAsks answers={answers} labels={props.labels} alone />
    {props.notStarted ?? (props.takingOver
      ? <p className="run-taking-over" role="status">{props.takingOver === 'waiting' ? '排队中，等空位' : '正在开跑'}</p>
      : <p role="status">本机没有此工单的运行记录，没有可读的执行步骤。</p>)}
  </div>;
  return <RunBody {...props} answers={answers} snapshot={props.snapshot} />;
}

type Answered = { item: ButlerPending; label: string };
type Answers = { open: readonly ButlerPending[]; answered: readonly Answered[]; give: (id: string, reply?: string, about?: Answered) => Promise<void> };

/** The one way a ticket's owner answers it, from a question's buttons or the composer: one answer at a time. */
function useAnswers(asks: readonly ButlerPending[] = [], onAnswered?: () => void): Answers {
  // Answered questions stay on screen greyed; the host's next read omits them.
  const [answered, setAnswered] = useState<readonly Answered[]>([]);
  const sending = useRef(false);
  async function give(id: string, reply?: string, about?: Answered) {
    if (sending.current) throw new Error('上一条答复还在发送，请稍候。');
    sending.current = true;
    try {
      await answerTicket(id, reply);
      if (about) setAnswered(current => [...current, about]);
    } finally {
      sending.current = false;
      onAnswered?.();
    }
  }
  return { open: asks.filter(item => !answered.some(row => row.item.id === item.id)), answered, give };
}

function TicketAsks({ answers, labels, waiting = false, alone, onSpeak }: {
  answers: Answers; labels: WorkLabels; waiting?: boolean; alone: boolean; onSpeak?: (question: string) => void;
}) {
  const { open, answered, give } = answers;
  if (!open.length && !answered.length && !waiting) return null;
  return <div className="run-attention" role="region" aria-label="需要人处理">
    {!open.length && !answered.length && <p className="run-state-text">票停着等你。{onSpeak && '在下面票管家的输入框里写怎么做，它就接着跑。'}</p>}
    {open.map(item => <ButlerAsk key={item.id} item={item} alone={alone} onSpeak={onSpeak && (() => onSpeak(item.id))} stepLabel={labels.stepLabel}
      onAnswer={({ id, label }) => give(item.id, id || undefined, { item, label })} />)}
    {answered.map(({ item, label }) => <ButlerAsk key={item.id} item={item} answered={label} stepLabel={labels.stepLabel}
      onAnswer={async () => undefined} />)}
  </div>;
}

function DecisionItems({ decisions, label }: { decisions: readonly RunDecisionView[]; label: string }) {
  return <ol aria-label={label}>{decisions.map(decision => <li key={decision.seq}>
    <time dateTime={decision.at}>{dateMinute(decision.at)}</time>{' '}
    <strong>{actionText[decision.action]}{decision.target ? ` ${decision.target}` : ''}</strong>
    <p>{decision.why}</p>
    {decision.perOwner && <blockquote>{decision.perOwner}</blockquote>}
    {decision.evidence?.map(path => <code key={path}>{path}</code>)}
  </li>)}</ol>;
}

function DecisionFold({ label, listLabel, decisions, summaryRight, defaultOpen = false }: {
  label: string; listLabel: string; decisions: readonly RunDecisionView[]; summaryRight?: string; defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return <details className="run-step-more" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><span>{label}</span><span>{summaryRight ?? ''}</span></summary>
    <div className="run-step-more-body"><DecisionItems decisions={decisions} label={listLabel} /></div>
  </details>;
}

function modelName(step: RunStepView, labels: WorkLabels, catalogs?: SettingsHarnessCatalogs) {
  return step.model ? labels.candidateLabel(step.model, catalogs) : '模型未知';
}

function StepSessionPopover({ title, label, session, renderStep, place, className, content }: {
  title: string; label: string; session: string; renderStep: (session: string) => ReactNode;
  place: (box: HTMLElement) => void; className: string; content: ReactNode;
}) {
  return <SessionPopover label={label} buttonClassName={className} buttonContent={content}
    popoverClassName="session-popover run-step-popover" place={place}>
    {({ close, focusToggle }) => <>
      <header className="run-step-popover-head">
        <b>{title}</b><span className="run-pill">只读</span>
        <button type="button" className="run-step-popover-close" aria-label="关闭步骤会话"
          onClick={() => { close(); focusToggle(); }}>✕</button>
      </header>
      <div className="run-step-popover-body">{renderStep(session)}</div>
    </>}
  </SessionPopover>;
}

function waitIcon(state: RunStepView['state'], waiting = false) {
  return waiting ? '!' : state === 'done' ? '✓' : state === 'stopped' ? '✕' : state === 'skipped' ? '–' : '';
}

function StepStrip({ view, labels, selectedId, waitingId, onSelect }: {
  view: RunSteps; labels: WorkLabels; selectedId?: string; waitingId?: string; onSelect: (id: string) => void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = strip.current, tab = box?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (!box || !tab) return;
    const left = tab.offsetLeft, right = left + tab.offsetWidth;
    if (left < box.scrollLeft) box.scrollLeft = left;
    else if (right > box.scrollLeft + box.clientWidth) box.scrollLeft = right - box.clientWidth;
  }, [selectedId, view.steps.length]);
  const move = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    const next = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? index - 1
      : event.key === 'ArrowRight' || event.key === 'ArrowDown' ? index + 1 : undefined;
    if (next === undefined || next < 0 || next >= view.steps.length) return;
    event.preventDefault(); event.stopPropagation();
    onSelect(view.steps[next]!.id);
    const tabs = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs?.[next]?.focus();
  };
  return <div ref={strip} className="run-steps" role="tablist" aria-label="步骤">
    {view.steps.map((step, index) => {
      const label = labels.stepLabel(step.id);
      const waiting = step.id === waitingId;
      const text = waiting ? '停下等你'
        : step.reworks > 0 ? `退回 ${step.reworks} 次`
        : step.state === 'skipped' ? stateText.skipped
        : step.state === 'pending' ? stateText.pending
        : step.durationMs === undefined ? stateText[step.state] : formatDuration(step.durationMs);
      const word = waiting ? '停下等你' : stateText[step.state];
      return <button key={step.id} type="button" role="tab" className="run-step-tab"
        data-state={step.state} data-waiting={waiting ? 'owner' : undefined} aria-selected={selectedId === step.id}
        aria-label={`${label} ${word}`} title={`${label} · ${word}`}
        onClick={() => onSelect(step.id)} onKeyDown={event => move(event, index)}>
        <span className="run-step-dot" aria-hidden="true">{waitIcon(step.state, waiting)}</span>
        <strong>{label}</strong>
        <small data-back={step.reworks > 0 && !waiting || undefined}>{text}</small>
      </button>;
    })}
  </div>;
}

function StepCard({ step, sessionStep, labels, catalogs, place, renderStep, settings }: {
  step: RunStepView; sessionStep: boolean; labels: WorkLabels; catalogs?: SettingsHarnessCatalogs;
  place: (box: HTMLElement) => void; renderStep: (session: string) => ReactNode; settings?: ReactNode;
}) {
  const label = labels.stepLabel(step.id);
  const budgetMs = step.budgetMs;
  const over = budgetMs !== undefined && step.durationMs !== undefined && step.durationMs > budgetMs;
  const pct = budgetMs && budgetMs > 0 ? Math.min(100, Math.max(0, (step.durationMs ?? 0) / budgetMs * 100)) : 0;
  const duration = step.durationMs === undefined ? undefined : formatDuration(step.durationMs);
  const limit = budgetMs === undefined ? '未设上限' : `最多 ${formatDuration(budgetMs)}`;
  const latest = step.sessions.at(-1);
  const showModel = sessionStep && step.state !== 'pending' && step.state !== 'skipped';
  const meta = step.state === 'skipped' ? limit
    : [step.state === 'done' ? stateText.done : undefined, limit,
      over ? '已超时' : undefined].filter(Boolean).join(' · ');
  return <div className="run-step-card">
    <div className="run-step-now">
      <div className="run-step-time">
        <p>
          {step.state === 'pending' ? <b>{stateText.pending}</b>
            : step.state === 'skipped' ? <b>{stateText.skipped}</b>
            : <>
              {step.state === 'stopped' && <span className="run-step-state-text">{stateText.stopped}</span>}
              <b>{duration ?? stateText[step.state]}</b>
              {meta && <span>{meta}</span>}
            </>}
          {(step.state === 'pending' || step.state === 'skipped') && meta && <span>{meta}</span>}
        </p>
        {budgetMs !== undefined && step.state !== 'pending' && step.state !== 'skipped'
          && <div className="run-step-progress"><i style={{ width: `${over ? 100 : pct}%` }} /></div>}
      </div>
      {showModel && <div className="run-step-fact"><span>实际模型</span>
        <b title={step.model ?? '模型未知'}>{modelName(step, labels, catalogs)}</b></div>}
      {step.startedAt && <div className="run-step-fact"><span>开始</span>
        <b><time dateTime={step.startedAt}>{dateMinute(step.startedAt)}</time></b></div>}
      <div className="run-step-fact"><span>轮次</span><b>第 {step.round} 轮</b></div>
      {latest && <StepSessionPopover title={`${label} · 第 ${latest.round} 轮`} label="看会话" session={latest.session}
        renderStep={renderStep} place={place} className="shell-button run-step-open" content="看会话" />}
    </div>
    {step.decisions.length > 0 && <DecisionFold label="这步的决定" listLabel="决定台账"
      decisions={[...step.decisions].reverse()} defaultOpen
      summaryRight={step.reworks > 0 ? `退回 ${step.reworks} 次` : `${step.decisions.length} 条`} />}
    {settings}
    {step.sessions.length > 1 && <details className="run-step-more run-step-past">
      <summary><span>历次会话</span><span>{step.sessions.length} 次</span></summary>
      <div className="run-step-more-body run-step-past-list">
        {step.sessions.map((item, index) => {
          const sessionLabel = `第 ${index + 1} 次 · ${dateMinute(item.at)}`;
          return <StepSessionPopover key={`${item.session}:${index}`} title={`${label} · 第 ${item.round} 轮`}
            label={sessionLabel} session={item.session} renderStep={renderStep} place={place}
            className="shell-button run-session-button" content={sessionLabel} />;
        })}
      </div>
    </details>}
  </div>;
}

function RunningStepRow({ view, labels, catalogs, renderStep, place }: {
  view: RunSteps; labels: WorkLabels; catalogs?: SettingsHarnessCatalogs;
  renderStep: (session: string) => ReactNode; place: (box: HTMLElement) => void;
}) {
  const running = view.running ? view.steps.find(step => step.id === view.running) : undefined;
  if (!running) return null;
  const label = labels.stepLabel(running.id);
  const duration = running.durationMs === undefined ? undefined : formatDuration(running.durationMs);
  const session = running.sessions.at(-1)?.session;
  if (!session) return <p className="run-running-row run-running-tool">
    <i className="run-running-dot" aria-hidden="true" /><strong>正在运行的步骤 {label}</strong>
    {duration && <span>{duration}</span>}
  </p>;
  const model = running.model ? modelName(running, labels, catalogs) : undefined;
  return <StepSessionPopover title={`${label} · 第 ${running.round} 轮`} label={`正在运行的步骤 ${label}`}
    session={session} renderStep={renderStep} place={place} className="shell-button run-running-row"
    content={<>
      <i className="run-running-dot" aria-hidden="true" /><b>{label}正在运行</b>
      <span className="run-running-meta">{[duration, model].filter(Boolean).join(' · ')}</span>
      <em>看它在做什么 ›</em>
    </>} />;
}

function TicketButlerSection({ cell, project, wi, ticketButler, beforeComposer, onAnswer, onComposer }: {
  cell: string; project: string; wi: string; ticketButler?: RunTicketButler; beforeComposer: ReactNode;
  onAnswer?: (text: string) => Promise<void>;
  /** Whether the conversation has a composer; undefined while it opens. */
  onComposer: (shown?: boolean) => void;
}) {
  const [read, setRead] = useState<{ value?: ButlerTicketRead; error?: string }>();
  const [again, setAgain] = useState(0);
  const [session, setSession] = useState<Session>();
  const [sessionError, setSessionError] = useState<string>();
  const [restarting, setRestarting] = useState<{ busy?: true; error?: string }>({});
  const transport = ticketButler?.transport;
  const connectionKey = ticketButler?.connectionKey;
  const seenTopics = useRef(new Set<string>());
  const refreshOn = (topic: string) => () => {
    if (!seenTopics.current.has(topic)) { seenTopics.current.add(topic); return; }
    setAgain(value => value + 1);
  };
  const runTopic = topics.run(cell, wi), butlerTopic = topics.butler(cell, project);
  useTopic(runTopic, refreshOn(runTopic));
  useTopic(butlerTopic, refreshOn(butlerTopic));
  useEffect(() => {
    const controller = new AbortController();
    readTicketButler(cell, project, wi, controller.signal).then(
      value => { if (!controller.signal.aborted) setRead({ value }); },
      error => { if (!controller.signal.aborted) setRead(current => ({ ...current, error: errorText(error) })); });
    return () => controller.abort();
  }, [cell, project, wi, again]);
  const running = read?.value?.running;
  const ended = read?.value?.ended;
  const targetKey = running ? `running:${running.sessionId ?? ''}:${running.generation}` : ended ? `ended:${ended.sessionId}` : '';
  useEffect(() => {
    if (!transport || !connectionKey || !targetKey) { setSession(undefined); setSessionError(undefined); return; }
    const controller = new AbortController();
    setSession(undefined);
    setSessionError(undefined);
    call(transport, 'butlerSession', { key: connectionKey, cell, project, wi }).then(
      value => { if (!controller.signal.aborted) setSession(value); },
      error => { if (!controller.signal.aborted) setSessionError(errorText(error)); });
    return () => controller.abort();
  }, [transport, connectionKey, cell, project, wi, targetKey]);
  async function restart() {
    setRestarting({ busy: true });
    try {
      await restartButler(cell, project, wi);
      setAgain(value => value + 1);
      setRestarting({});
    } catch (error) {
      setRestarting({ error: `无法重启票管家：${errorText(error)}` });
    }
  }
  const state = running ? butlerStateLabels[running.state] : ended ? '已归档' : undefined;
  const target = running ?? ended;
  const renderSession = ticketButler?.renderSession;
  const down = running?.state === 'stopped' || running?.state === 'no-model';
  const sessionBody = !target?.sessionId ? !down && <p className="run-muted run-butler-note">票管家会话还没开始</p>
    : sessionError ? <p className="run-error" role="alert">无法打开票管家会话：{sessionError}</p>
    : !session || !renderSession ? <p className="run-muted" role="status">正在打开票管家会话…</p>
    : <div className="ticket-butler-session">{renderSession(session, { beforeComposer, onAnswer })}</div>;
  const readError = read?.error && <p className="run-error" role="alert">无法读取票管家：{read.error}</p>;
  const content = !read ? <p className="run-muted" role="status">正在读取票管家…</p>
    : !read.value ? readError
    : <>{readError}{sessionBody}</>;
  const sessionShown = Boolean(read?.value && target?.sessionId && session && renderSession && !sessionError);
  const opening = !read || (target?.sessionId ? !sessionError : running?.state === 'starting' || running?.state === 'restarting');
  const composer = sessionShown ? !session!.archived : opening ? undefined : false;
  useEffect(() => onComposer(composer), [composer, onComposer]);
  return <section className="run-ticket-butler" aria-label="票管家">
    <header className="ticket-butler-head">
      <h3>票管家</h3>
      {state && <span className="run-pill ticket-butler-state" data-state={running?.state ?? 'archived'}>{state}</span>}
      {running && <button type="button" className="run-icon-button" aria-label="重启票管家"
        title={restarting.busy ? '正在重启…' : '重启票管家'} disabled={restarting.busy} onClick={() => void restart()}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M13.2 8A5.2 5.2 0 1 1 11.4 4.1M11.6 1.6v2.7H8.9" /></svg>
      </button>}
    </header>
    {restarting.error && <p className="run-error" role="alert">{restarting.error}</p>}
    {down && <div className="run-butler-down">
      <p className="run-error" role="status">票管家没起来：{running?.reason ?? state}</p>
      <RetryButton name="票管家" run={() => restartButler(cell, project, wi)} onDone={() => setAgain(value => value + 1)} /></div>}
    {content}
    {!sessionShown && beforeComposer}
  </section>;
}

function RunBody(props: RunViewProps & { snapshot: RunSnapshot; answers: Answers }) {
  const { snapshot, hub, project, wi, labels, catalogs, phone = false, renderStep, answers, useSettings, ticketButler } = props;
  const { run, ledger, header } = snapshot;
  const root = useRef<HTMLDivElement>(null);
  const now = useNow(1000, true);
  const settings = useSettings?.({ wi, profile: hub, phone });
  const view = useMemo(() => runSteps({ header, ledger, now, ...(settings ? { skip: settings.skipped } : {}) }),
    [header, ledger, now, settings?.skipped]);
  const [manual, setManual] = useState<string>();
  const selectedId = manual && view.steps.some(step => step.id === manual) ? manual : view.defaultStep;
  const selected = view.steps.find(step => step.id === selectedId) ?? view.steps[0];
  const selectedHeader = selected ? header.steps.find(step => step.id === selected.id) : undefined;
  const sessionStep = selectedHeader?.run === 'session';
  const [summary, setSummary] = useState<RunSummary>();
  useEffect(() => {
    const controller = new AbortController();
    readRunSummary(wi, hub, controller.signal).then(
      value => { if (!controller.signal.aborted) setSummary(value); },
      () => { /* The run detail is readable without the summary line. */ });
    return () => controller.abort();
  }, [wi, hub]);
  const stepKey = `${view.running ?? ''}|${view.current ?? ''}`;
  const previousStep = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (previousStep.current === undefined) { previousStep.current = stepKey; return; }
    if (previousStep.current === stepKey) return;
    previousStep.current = stepKey;
    settings?.reload();
  }, [stepKey, settings?.reload]);
  const placePopover = useCallback((box: HTMLElement) => {
    const host = root.current;
    if (!host) return;
    const rect = host.getBoundingClientRect();
    const strip = host.querySelector('.run-steps')?.getBoundingClientRect();
    const runningRow = host.querySelector('.run-running-row')?.getBoundingClientRect();
    const composer = host.querySelector('.ticket-butler-session .session-composer')?.getBoundingClientRect();
    const top = Math.max(strip?.top ?? rect.top, 0);
    let bottom = Math.min(runningRow?.top ?? composer?.top ?? rect.bottom, window.innerHeight);
    if (bottom - top < 320) bottom = Math.min(rect.bottom, window.innerHeight);
    bottom = Math.max(bottom, top);
    box.style.position = 'fixed';
    box.style.left = `${Math.max(0, rect.left)}px`;
    box.style.right = `${Math.max(0, window.innerWidth - rect.right)}px`;
    box.style.top = `${top}px`;
    box.style.bottom = `${Math.max(0, window.innerHeight - bottom)}px`;
    box.style.height = 'auto';
    box.style.width = 'auto';
    box.style.minWidth = '0';
    box.style.maxWidth = 'none';
    box.style.maxHeight = 'none';
  }, []);
  const runningRow = <RunningStepRow view={view} labels={labels} catalogs={catalogs} renderStep={renderStep} place={placePopover} />;
  const [composer, setComposer] = useState<boolean>();
  // The question 「我来说」 was pressed on: what is typed answers it for as long as it is open.
  const [chosen, setChosen] = useState<string>();
  const speak = (id: string) => {
    setChosen(id);
    root.current?.querySelector<HTMLTextAreaElement>('.ticket-butler-session textarea')?.focus();
  };
  // While the ticket waits for its owner, the composer answers it: the chosen or newest question, else the stopped run itself.
  const question = answers.open.find(item => item.id === chosen) ?? answers.open.reduce<ButlerPending | undefined>((newest, item) => newest && newest.at >= item.at ? newest : item, undefined);
  const waiting = run.awaiting === 'owner';
  const onAnswer = question || waiting
    ? (text: string) => answers.give(question?.id ?? wi, text, question && { item: question, label: text }) : undefined;
  return <div ref={root} className="run-view">
    {summary && <p className="run-muted run-executor">{[summary.executor && `执行人 ${summary.executor}`,
      summary.local === undefined ? undefined : summary.local ? '本机' : '其他机器'].filter(Boolean).join(' · ')}</p>}
    <TicketAsks answers={answers} labels={labels} waiting={waiting} alone={!ticketButler || composer === false} onSpeak={composer ? speak : undefined} />
    <StepStrip view={view} labels={labels} selectedId={selected?.id}
      waitingId={waiting ? view.defaultStep : undefined} onSelect={id => setManual(id)} />
    <section className="run-section run-step-detail" aria-label="选中步骤">
      <h4 className="run-sr-only">选中步骤{selected ? ` · ${labels.stepLabel(selected.id)}` : ''}</h4>
      {selected ? <StepCard key={selected.id} step={selected} sessionStep={sessionStep} labels={labels} catalogs={catalogs}
        place={placePopover} renderStep={renderStep} settings={settings?.render(selected.id, sessionStep)} />
        : <p className="run-muted" role="status">没有可显示的步骤</p>}
      {view.whole.length > 0 && <DecisionFold label="整票决定" listLabel="整票决定"
        decisions={[...view.whole].reverse()} summaryRight={`${view.whole.length} 项`} defaultOpen />}
    </section>
    {ticketButler
      ? <TicketButlerSection cell={hub} project={project} wi={wi} ticketButler={ticketButler} onAnswer={onAnswer} onComposer={setComposer}
        beforeComposer={<>{runningRow}
          {onAnswer && composer && <p className="run-muted run-answer-note" role="status">在这里发出的话是正式答复{question && `，答的是「${question.title}」`}。</p>}</>} />
      : runningRow}
  </div>;
}
