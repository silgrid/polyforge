import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { isRunID, ownerPausedWhy, parseCandidate, runnerName } from '@polyforge/contract';
import type { LaneHeader, PipelineProgressView, RunMembers, Session, Transport, WorkflowRun } from '@polyforge/contract';
import type { LedgerEntry, Run } from '@polyforge/execution/model';
import { clockMinute, dateMinute, formatDuration, useNow } from '@polyforge/ui/kit/browser';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/models';
import { SessionPopover, TicketWordsContext, type GoTo, type TicketWords } from '@polyforge/ui/session/pane';
import { Asks, type WorkLabels } from './ButlerAsk.tsx';
import { RetryButton } from './RetryButton.tsx';
import { StepSettings, useStepSettingsRead, type StepModels, type StepSettingsRead } from './StepSettings.tsx';
import { StoppedElsewhere } from './StoppedElsewhere.tsx';
import { butlerStateLabels, restartButler, type ButlerPending } from './butler-client.ts';
import { dispatchClient } from './dispatch-client.ts';
import { runSteps, stateIcon, stateText, stepWord, turnRounds, type RunDecisionView, type RunStepView, type RunSteps } from './run-steps.ts';
import { useAnswers, type Asking } from './useAnswers.ts';
import { useTicketButler } from './useTicketButler.ts';
import './run-view.css';

export type RunSnapshot = {
  run: Run;
  ledger: readonly LedgerEntry[];
  header: LaneHeader;
  members?: RunMembers;
  about?: WorkflowRun;
  pipelines?: PipelineProgressView[];
};
export const runEnded = ({ status }: Pick<Run, 'status'>) => status === 'done' || status === 'fail';
export type ButlerSessionSlots = {
  beforeComposer?: ReactNode; transcriptEnd?: ReactNode; placeholder?: string;
  asked?: number; onBeforeSend?: () => Promise<string | undefined>;
  onAnswer?: (text: string) => Promise<void>;
};
export type RunTicketButler = {
  transport: Transport;
  connectionKey: string;
  renderSession: (session: Session, slots: ButlerSessionSlots) => ReactNode;
  onOpened?: (ticket: string, session: string) => void;
  onOpen?: (session: Session) => void;
  starter?: (id: string) => { title: string; open: () => void } | undefined;
};
export type RenderStep = (session: string, goTo?: GoTo) => ReactNode;
export type RunViewProps = {
  snapshot?: RunSnapshot;
  hub: string;
  project: string;
  wi: string;
  title?: string;
  workspace?: string;
  labels: WorkLabels;
  models?: StepModels;
  phone?: boolean;
  renderStep: RenderStep;
  asks?: readonly ButlerPending[];
  onAnswered?: () => void;
  ticketButler?: RunTicketButler;
  takingOver?: 'taking' | 'waiting';
  parked?: boolean;
};

const actionText: Record<RunDecisionView['action'], string> = {
  next: '推进', rework: '返工', accept: '送验', park: '停下问你', done: '完成', fail: '失败',
};
const actionLabel = (action: RunDecisionView['action'], run: boolean) => action === 'rework' && run ? '退回' : actionText[action];

export function useRunSteps({ header, ledger, members }: RunSnapshot, settings: StepSettingsRead): RunSteps {
  const now = useNow(1000, true);
  const readAt = useMemo(() => Date.now(), [members]);
  const view = useMemo(() => runSteps({ header, ledger, now, readAt, woken: members?.woken, quota: members?.quota, skip: settings.skipped }),
    [header, ledger, now, readAt, members, settings.skipped]);
  const stepKey = `${view.running ?? ''}|${view.current ?? ''}`;
  const previousStep = useRef(stepKey);
  useEffect(() => {
    if (previousStep.current === stepKey) return;
    previousStep.current = stepKey;
    settings.reload();
  }, [stepKey, settings.reload]);
  return view;
}

export function RunView(props: RunViewProps) {
  const [session, setSession] = useState<string>();
  const asking = useAnswers({ ...props, session });
  if (!props.snapshot) return <div className="run-view">
    <Asks asking={asking} />
    {props.takingOver
      ? <p className="run-taking-over" role="status">{props.takingOver === 'waiting' ? '排队中' : '正在启动'}</p>
      : props.parked ? <StoppedElsewhere profile={props.hub} wi={props.wi} />
      : <p role="status">此主机没有{isRunID(props.wi) ? ` ${props.wi} ` : '此工单的'}运行记录，没有可读的执行步骤。</p>}
  </div>;
  return <RunBody {...props} asking={asking} onSession={setSession} snapshot={props.snapshot} />;
}

function DecisionItems({ decisions, label, run }: { decisions: readonly RunDecisionView[]; label: string; run: boolean }) {
  return <ol aria-label={label}>{decisions.map(decision => <li key={decision.seq}>
    <time dateTime={decision.at}>{dateMinute(decision.at)}</time>{' '}
    <strong>{decision.held ? '暂停' : actionLabel(decision.action, run)}{decision.target ? ` ${decision.target}` : ''}</strong>
    <p>{decision.why === ownerPausedWhy ? '用户暂停' : decision.why}</p>
    {decision.perOwner && <blockquote>{decision.perOwner}</blockquote>}
    {decision.evidence?.map(path => <code key={path}>{path}</code>)}
  </li>)}</ol>;
}

function DecisionFold({ label, listLabel, decisions, summaryRight, defaultOpen = false, run = false }: {
  label: string; listLabel: string; decisions: readonly RunDecisionView[]; summaryRight?: string; defaultOpen?: boolean; run?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return <details className="run-step-more" open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="pf-disclosure-end"><span>{label}</span><span>{summaryRight ?? ''}</span></summary>
    <div className="run-step-more-body"><DecisionItems decisions={decisions} label={listLabel} run={run} /></div>
  </details>;
}

function modelName(step: RunStepView, labels: WorkLabels, catalogs?: SettingsHarnessCatalogs) {
  return step.model ? labels.candidateLabel(step.model, catalogs) : '模型未知';
}

function OpenedAt({ turn, render }: { turn?: number | null; render: (goTo?: GoTo) => ReactNode }) {
  const [goTo] = useState(() => turn === undefined ? undefined : turn === null ? {} : { turn });
  return render(goTo);
}

function StepSessionPopover({ title, label, session, turn, renderStep, place, className, tap, content, slot }: {
  title: string; label: string; session: string; renderStep: RenderStep;
  turn?: number | null;
  place: (box: HTMLElement) => void; className: string; tap?: boolean; content: ReactNode; slot?: HTMLElement | null;
}) {
  return <SessionPopover label={label} buttonClassName={className} buttonTap={tap} buttonContent={content}
    popoverClassName="session-popover run-step-popover" place={place} slot={slot}>
    {({ close, focusToggle }) => <>
      <header className="run-step-popover-head">
        <b>{title}</b><span className="pf-tag">只读</span>
        <button type="button" className="run-step-popover-close" data-tap="wide" aria-label="关闭步骤会话"
          onClick={() => { close(); focusToggle(); }}>✕</button>
      </header>
      <div className="run-step-popover-body"><OpenedAt turn={turn} render={goTo => renderStep(session, goTo)} /></div>
    </>}
  </SessionPopover>;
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
      const text = waiting ? '等你答复'
        : step.word ? step.word
        : step.reworks > 0 ? `退回 ${step.reworks} 次`
        : step.state === 'skipped' ? stateText.skipped
        : step.state === 'pending' ? stepWord(step) ?? stateText.pending
        : step.durationMs === undefined ? stateText[step.state] : formatDuration(step.durationMs, true);
      const word = waiting ? '等你答复' : stepWord(step) ?? stateText[step.state];
      return <button key={step.id} type="button" role="tab" className="run-step-tab"
        data-state={step.state} data-waiting={waiting ? 'owner' : undefined} aria-selected={selectedId === step.id}
        aria-label={`${label} ${word}`} title={`${label} · ${word}`}
        onClick={() => onSelect(step.id)} onKeyDown={event => move(event, index)}>
        <span className="run-step-dot" aria-hidden="true">{stateIcon(step.state, waiting)}</span>
        <strong>{label}</strong>
        <small data-back={step.reworks > 0 && !waiting && !step.word || undefined}>{text}</small>
      </button>;
    })}
  </div>;
}

function StepCard({ step, sessionStep, labels, catalogs, place, renderStep, settings, run }: {
  step: RunStepView; sessionStep: boolean; labels: WorkLabels; catalogs?: SettingsHarnessCatalogs;
  place: (box: HTMLElement) => void; renderStep: RenderStep; settings?: ReactNode; run: boolean;
}) {
  const label = labels.stepLabel(step.id);
  const budgetMs = step.budgetMs;
  const over = step.state !== 'done' && budgetMs !== undefined && step.durationMs !== undefined && step.durationMs > budgetMs;
  const pct = budgetMs && budgetMs > 0 ? Math.min(100, Math.max(0, (step.durationMs ?? 0) / budgetMs * 100)) : 0;
  const duration = step.durationMs === undefined ? undefined : formatDuration(step.durationMs);
  const limit = budgetMs === undefined ? '未设上限' : `最多 ${formatDuration(budgetMs)}`;
  const latest = step.sessions.at(-1), newest = step.woken ?? latest;
  const showModel = sessionStep && step.state !== 'pending' && step.state !== 'skipped';
  const meta = step.state === 'skipped' ? limit
    : [step.quotaUntil && `预计 ${clockMinute(step.quotaUntil)} 恢复后自动继续`, step.state === 'done' ? stateText.done : undefined, limit,
      over ? '已超时' : undefined].filter(Boolean).join(' · ');
  return <div className="run-step-card">
    <div className="run-step-now">
      <div className="run-step-time">
        <p>
          {step.state === 'pending' ? <b>{stepWord(step) ?? stateText.pending}</b>
            : step.state === 'skipped' ? <b>{stateText.skipped}</b>
            : <>
              {(step.state === 'stopped' || step.state === 'interrupted' || step.state === 'failed')
                && <span className="run-step-state-text" data-state={step.state}>{stateText[step.state]}</span>}
              <b>{step.word ?? duration ?? stateText[step.state]}</b>
              {meta && <span>{meta}</span>}
            </>}
          {(step.state === 'pending' || step.state === 'skipped') && meta && <span>{meta}</span>}
        </p>
        {budgetMs !== undefined && step.startedAt
          && <div className="run-step-progress" data-over={over || undefined}><i style={{ width: `${over ? 100 : pct}%` }} /></div>}
      </div>
      {showModel && <div className="run-step-fact"><span>实际模型</span>
        <b title={step.model ?? '模型未知'}>{modelName(step, labels, catalogs)}</b></div>}
      {step.startedAt && <div className="run-step-fact"><span>开始</span>
        <b><time dateTime={step.startedAt}>{dateMinute(step.startedAt)}</time></b></div>}
      <div className="run-step-fact"><span>轮次</span><b>第 {step.round} 轮</b></div>
      {newest && <StepSessionPopover title={step.woken ? label : `${label} · 第 ${latest!.round} 轮`} label="查看会话" session={newest.session}
        renderStep={renderStep} place={place} className="shell-button run-step-open" content="查看会话" />}
    </div>
    {step.decisions.length > 0 && <DecisionFold label="这步的决定" listLabel="决定台账"
      decisions={[...step.decisions].reverse()} defaultOpen run={run}
      summaryRight={step.reworks > 0 ? `退回 ${step.reworks} 次` : `${step.decisions.length} 条`} />}
    {settings && <div className="run-step-set">{settings}</div>}
    {step.sessions.length > 1 && <details className="run-step-more run-step-past">
      <summary className="pf-disclosure-end"><span>历次会话</span><span>{step.sessions.length} 次</span></summary>
      <div className="run-step-more-body run-step-past-list">
        {step.sessions.map((item, index) => {
          const sessionLabel = `第 ${index + 1} 次 · ${dateMinute(item.at)}`;
          return <StepSessionPopover key={`${item.session}:${index}`} title={`${label} · 第 ${item.round} 轮`}
            label={sessionLabel} session={item.session} turn={index + 1 < step.sessions.length ? item.turn : null}
            renderStep={renderStep} place={place} className="shell-button run-session-button" tap content={sessionLabel} />;
        })}
      </div>
    </details>}
  </div>;
}

function RunningStepRow({ step, labels, catalogs, renderStep, place, slot }: {
  step: RunStepView; labels: WorkLabels; catalogs?: SettingsHarnessCatalogs;
  renderStep: RenderStep; place: (box: HTMLElement) => void; slot: HTMLElement | null;
}) {
  const label = labels.stepLabel(step.id);
  const duration = step.word || step.durationMs === undefined ? undefined : formatDuration(step.durationMs);
  const session = (step.woken ?? step.sessions.at(-1))?.session;
  if (!session) return slot && createPortal(<p className="run-running-row run-running-tool">
    <i className="run-running-dot" aria-hidden="true" /><strong>正在运行的步骤 {label}</strong>
    {duration && <span>{duration}</span>}
  </p>, slot);
  const model = step.model ? modelName(step, labels, catalogs) : undefined;
  return <StepSessionPopover title={step.woken ? label : `${label} · 第 ${step.round} 轮`} label={`正在运行的步骤 ${label}`}
    session={session} renderStep={renderStep} place={place} slot={slot} className="shell-button run-running-row"
    content={<>
      <i className="run-running-dot" aria-hidden="true" /><b>{label}{step.quotaUntil ? '在等额度' : step.word ?? '正在运行'}</b>
      <span className="run-running-meta">{[duration, model].filter(Boolean).join(' · ')}</span>
      <em>看它在做什么 ›</em>
    </>} />;
}

function TicketButlerSection({ cell, project, wi, ticketButler, runningRows, asking, onSession }: {
  cell: string; project: string; wi: string; ticketButler?: RunTicketButler; runningRows: ReactNode; asking: Asking; onSession: (id?: string) => void;
}) {
  const { read, running, ended, target, session, sessionError, reload, restart, restarting } = useTicketButler(cell, project, wi, ticketButler);
  const beforeComposer = <>{runningRows}<Asks asking={asking} session={session?.id} /></>;
  const state = running ? butlerStateLabels[running.state] : ended ? '已归档' : undefined;
  const renderSession = ticketButler?.renderSession;
  const down = running?.state === 'stopped' || running?.state === 'no-model';
  const sessionBody = !target?.sessionId ? !down && <p className="run-muted run-butler-note">启动智能体会话还没开始</p>
    : sessionError ? <p className="run-error" role="alert">无法打开启动智能体会话：{sessionError}</p>
    : !session || !renderSession ? <p className="run-muted" role="status">正在打开启动智能体会话…</p>
    : <div className="ticket-butler-session">{renderSession(session, { ...asking.slots, beforeComposer })}</div>;
  const readError = read?.error && <p className="run-error" role="alert">无法读取启动智能体：{read.error}</p>;
  const content = !read ? <p className="run-muted" role="status">正在读取启动智能体…</p>
    : !read.value ? readError
    : <>{readError}{sessionBody}</>;
  const sessionShown = Boolean(read?.value && target?.sessionId && session && renderSession && !sessionError);
  useEffect(() => onSession(session?.id), [session?.id, onSession]);
  return <section className="run-ticket-butler" aria-label="启动智能体">
    <header className="ticket-butler-head">
      <h3>启动智能体</h3>
      {state && <span className="pf-tag" data-tone={down ? 'red' : running?.state === 'running' ? 'green' : undefined}>{state}</span>}
      {running && <button type="button" className="run-icon-button" data-tap="wide" aria-label="重启启动智能体"
        title={restarting.busy ? '正在重启…' : '重启启动智能体'} disabled={restarting.busy} onClick={() => void restart()}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
          strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M13.2 8A5.2 5.2 0 1 1 11.4 4.1M11.6 1.6v2.7H8.9" /></svg>
      </button>}
    </header>
    {restarting.error && <p className="run-error" role="alert">{restarting.error}</p>}
    {down && <div className="run-butler-down">
      <p className="run-error" role="status">启动智能体没起来：{running?.reason ?? state}</p>
      <RetryButton name="启动智能体" run={() => restartButler(cell, project, wi)} onDone={reload} /></div>}
    {content}
    {!sessionShown && beforeComposer}
  </section>;
}

export function useTicketWords(snapshot: RunSnapshot | undefined, title: string | undefined, { stepLabel }: WorkLabels): TicketWords {
  return useMemo(() => {
    if (!snapshot) return { stepLabel, title };
    const runner = runnerName(snapshot.run.wi);
    const run = isRunID(snapshot.run.wi);
    const { ledger, members } = snapshot;
    const begun = [...ledger.flatMap(({ change }) => change.kind === 'step.started' ? [change] : []), ...Object.values(members?.woken ?? {})];
    const harnesses = new Map(begun.flatMap(({ session, model }) => {
      const harness = model ? parseCandidate(model)?.harness : undefined;
      return harness ? [[session, harness] as const] : [];
    }));
    return { stepLabel, title, runner, ...(run && { run }), roundOf: turnRounds(ledger), harnessOf: session => harnesses.get(session),
      members: new Map([...Object.entries(members?.agents ?? {}).map(([step, id]) => [id, step] as const), ...(members?.butler ? [[members.butler, 'butler'] as const] : [])]) };
  }, [snapshot, title, stepLabel]);
}

function RunBody(props: RunViewProps & { snapshot: RunSnapshot; asking: Asking; onSession: (id?: string) => void }) {
  const { snapshot, hub, project, wi, workspace, labels, models, phone = false, renderStep, asking, onSession, ticketButler } = props;
  const { header } = snapshot;
  const root = useRef<HTMLDivElement>(null);
  const client = useMemo(() => dispatchClient(wi, hub, workspace), [wi, hub, workspace]);
  const settings = useStepSettingsRead(client);
  const view = useRunSteps(snapshot, settings);
  const [manual, setManual] = useState<string>();
  const selectedId = manual && view.steps.some(step => step.id === manual) ? manual : view.defaultStep;
  const selected = view.steps.find(step => step.id === selectedId) ?? view.steps[0];
  const selectedHeader = selected ? header.steps.find(step => step.id === selected.id) : undefined;
  const sessionStep = selectedHeader?.run === 'session';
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
  const [runningSlot, setRunningSlot] = useState<HTMLElement | null>(null);
  const runningRows = <div ref={setRunningSlot} className="run-running-rows" />;
  const standalone = isRunID(wi);
  const wholeLabel = standalone ? '整次运行决定' : '整张工单决定';
  const words = useTicketWords(snapshot, props.title, labels);
  return <TicketWordsContext value={words}><div ref={root} className="run-view">
    <StepStrip view={view} labels={labels} selectedId={selected?.id}
      waitingId={asking.stopped && !asking.held ? view.defaultStep : undefined} onSelect={id => setManual(id)} />
    <section className="run-section run-step-detail" aria-label="选中步骤">
      <h4 className="run-sr-only">选中步骤{selected ? ` · ${labels.stepLabel(selected.id)}` : ''}</h4>
      {selected ? <StepCard key={selected.id} step={selected} sessionStep={sessionStep} labels={labels} catalogs={models?.catalogs}
        place={placePopover} renderStep={renderStep} run={standalone} settings={runEnded(snapshot.run) ? undefined
          : <StepSettings client={client} models={models} read={settings} step={selected.id} readOnly={phone}
            stepLabel={labels.stepLabel} sessionStep={sessionStep} stepAccess={selectedHeader?.access} />} />
        : <p className="run-muted" role="status">没有可显示的步骤</p>}
      {view.whole.length > 0 && <DecisionFold label={wholeLabel} listLabel={wholeLabel}
        decisions={[...view.whole].reverse()} summaryRight={`${view.whole.length} 项`} defaultOpen run={standalone} />}
    </section>
    {ticketButler
      ? <TicketButlerSection cell={hub} project={project} wi={wi} ticketButler={ticketButler} runningRows={runningRows} asking={asking} onSession={onSession} />
      : <>{runningRows}<Asks asking={asking} /></>}
    {view.steps.filter(step => step.state === 'running').map(step => <RunningStepRow key={step.id} step={step}
      labels={labels} catalogs={models?.catalogs} renderStep={renderStep} place={placePopover} slot={runningSlot} />)}
  </div></TicketWordsContext>;
}
