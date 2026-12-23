import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText, type LaneHeader, type Session, type Transport } from '@polyforge/contract';
import type { LedgerEntry, Run } from '@polyforge/execution/model';
import { call, dateMinute, formatDuration, useNow } from '@polyforge/ui/kit/browser';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';
import { topics } from '@polyforge/events';
import { useTopic } from '../kit/index.ts';
import { SessionPopover } from '@polyforge/ui/session/pane';
import { LaneGraph, type LaneStepStatus } from '../workflow/index.ts';
import { ButlerAskJump, type AskJump, type WorkLabels } from './ButlerAsk.tsx';
import { butlerStateLabels, readRunSummary, readTicketButler, restartButler, type ButlerPending, type ButlerTicketRead, type RunSummary } from './butler-client.ts';
import { runSteps, type RunDecisionView, type RunStepView, type RunSteps } from './run-steps.ts';
import './run-view.css';

export type RunSnapshot = { run: Run; ledger: readonly LedgerEntry[]; header: LaneHeader };
export type RunSettings = {
  skipped: readonly string[];
  render: (step: string | undefined) => ReactNode;
  reload: () => void;
};
export type RunSettingsTarget = { wi: string; profile: string; phone: boolean };
export type RunSettingsHook = (target: RunSettingsTarget) => RunSettings;
export type RunTicketButler = {
  transport: Transport;
  connectionKey: string;
  renderSession: (session: Session, options: { beforeComposer: ReactNode }) => ReactNode;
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
  asks?: readonly ButlerPending[];
  onAskJump?: (target: AskJump) => void;
  useSettings?: RunSettingsHook;
  ticketButler?: RunTicketButler;
  absent?: string;
  takingOver?: 'taking' | 'waiting';
  onOpenWorkItem?: () => void;
};

const stateText: Record<RunStepView['state'], string> = {
  pending: '未开始', running: '运行中', done: '完成', skipped: '跳过', stopped: '已中断',
};
const actionText: Record<RunDecisionView['action'], string> = {
  next: '推进', rework: '返工', accept: '送验', park: '暂停', done: '完成', fail: '失败',
};

/** The shared run view: flow graph, the selected step, the ticket butler's conversation and the composer's step row. */
export function RunView(props: RunViewProps) {
  if (!props.snapshot) return <div className="run-view">
    {props.takingOver
      ? <p className="run-taking-over" role="status">{props.takingOver === 'waiting' ? '排队中，等空位' : '管家正在接手'}</p>
      : <p role="status">{props.absent ?? '本机没有此工单的运行记录，没有可读的执行步骤。'}</p>}
    {props.onOpenWorkItem && <div className="run-actions"><button type="button" className="shell-button" onClick={props.onOpenWorkItem}>打开工单</button></div>}
  </div>;
  return <RunBody {...props} snapshot={props.snapshot} />;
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

function modelName(step: RunStepView, labels: WorkLabels, catalogs?: SettingsHarnessCatalogs) {
  return step.model ? labels.candidateLabel(step.model, catalogs) : '模型未知';
}

function RunningStepRow({ view, labels, renderStep }: { view: RunSteps; labels: WorkLabels; renderStep: (session: string) => ReactNode }) {
  const running = view.running ? view.steps.find(step => step.id === view.running) : undefined;
  if (!running) return <p className="run-running-row run-muted">没有步骤在运行</p>;
  const label = `正在运行的步骤 ${labels.stepLabel(running.id)}`;
  const session = running.sessions.at(-1)?.session;
  if (!session) return <p className="run-running-row run-muted">{label}</p>;
  return <SessionPopover label={label} buttonClassName="shell-button run-running-row" buttonContent={label}
    popoverClassName="session-popover run-step-popover" maxHeight={420}>
    {() => <div className="run-step-popover-body">{renderStep(session)}</div>}
  </SessionPopover>;
}

function TicketButlerSection({ cell, project, wi, ticketButler, beforeComposer }: {
  cell: string; project: string; wi: string; ticketButler?: RunTicketButler; beforeComposer: ReactNode;
}) {
  const [read, setRead] = useState<{ value?: ButlerTicketRead; error?: string }>();
  const [again, setAgain] = useState(0);
  const [session, setSession] = useState<Session>();
  const [sessionError, setSessionError] = useState<string>();
  const [restartError, setRestartError] = useState<string>();
  const [restarting, setRestarting] = useState(false);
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
    setRestarting(true);
    setRestartError(undefined);
    try {
      await restartButler(cell, project, wi);
      setAgain(value => value + 1);
    } catch (error) {
      setRestartError(`无法重启票管家：${errorText(error)}`);
    } finally {
      setRestarting(false);
    }
  }
  const state = running ? butlerStateLabels[running.state] : ended ? '已归档' : undefined;
  const target = running ?? ended;
  const renderSession = ticketButler?.renderSession;
  const sessionBody = !target?.sessionId ? <p className="run-muted run-butler-note">票管家会话还没开始</p>
    : sessionError ? <p className="run-error" role="alert">无法打开票管家会话：{sessionError}</p>
    : !session || !renderSession ? <p className="run-muted" role="status">正在打开票管家会话…</p>
    : <div className="ticket-butler-session">{renderSession(session, { beforeComposer })}</div>;
  const readError = read?.error && <p className="run-error" role="alert">无法读取票管家：{read.error}</p>;
  const content = !read ? <p className="run-muted" role="status">正在读取票管家…</p>
    : !read.value ? readError
    : <>{readError}{sessionBody}</>;
  const sessionShown = Boolean(read?.value && target?.sessionId && session && renderSession && !sessionError);
  return <section className="run-ticket-butler" aria-label="票管家">
    <header className="ticket-butler-head">
      <h2>票管家</h2>
      {state && <span className="ticket-butler-state" data-state={running?.state ?? 'archived'}>● {state}
        {running?.reason && (running.state === 'stopped' || running.state === 'no-model') ? `：${running.reason}` : ''}</span>}
      {running && <span className="ticket-butler-actions">
        <button type="button" className="shell-button" disabled={restarting} onClick={() => void restart()}>
          {restarting ? '正在重启…' : '重启'}
        </button>
      </span>}
    </header>
    {restartError && <p className="run-error" role="alert">{restartError}</p>}
    {content}
    {!sessionShown && beforeComposer}
  </section>;
}

function RunBody(props: RunViewProps & { snapshot: RunSnapshot }) {
  const { snapshot, hub, project, wi, labels, catalogs, phone = false, renderStep, asks, onAskJump, useSettings, ticketButler, onOpenWorkItem } = props;
  const { run, ledger, header } = snapshot;
  const now = useNow(1000, true);
  const settings = useSettings?.({ wi, profile: hub, phone });
  const view = useMemo(() => runSteps({ header, ledger, now, ...(settings ? { skip: settings.skipped } : {}) }),
    [header, ledger, now, settings?.skipped]);
  const [manual, setManual] = useState<string>();
  const selectedId = manual && view.steps.some(step => step.id === manual) ? manual : view.defaultStep;
  const selected = view.steps.find(step => step.id === selectedId) ?? view.steps[0];
  const selectedIndex = selected ? header.steps.findIndex(step => step.id === selected.id) : -1;
  const [summary, setSummary] = useState<RunSummary>();
  useEffect(() => {
    const controller = new AbortController();
    readRunSummary(wi, hub, controller.signal).then(
      value => { if (!controller.signal.aborted) setSummary(value); },
      () => { /* The run detail is readable without the summary line. */ });
    return () => controller.abort();
  }, [wi, hub]);
  const graphStatus: LaneStepStatus[] = view.steps.map(step => ({
    state: step.state,
    ...(step.reworks > 0 ? { reworks: step.reworks } : {}),
    ...(step.durationMs === undefined ? {} : { durationMs: step.durationMs }),
    ...(step.state === 'running' || step.state === 'done' || step.state === 'stopped'
      ? { model: modelName(step, labels, catalogs) } : {}),
  }));
  const awaitingText = run.awaiting === 'owner' ? '待你确认'
    : run.awaiting === 'butler' ? '等待管家' : run.awaiting === 'acceptance' ? '待验收' : undefined;
  const stepKey = `${view.running ?? ''}|${view.current ?? ''}`;
  const previousStep = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (previousStep.current === undefined) { previousStep.current = stepKey; return; }
    if (previousStep.current === stepKey) return;
    previousStep.current = stepKey;
    settings?.reload();
  }, [stepKey, settings?.reload]);
  const runningRow = <RunningStepRow view={view} labels={labels} renderStep={renderStep} />;
  return <div className="run-view">
    {summary && <p className="run-muted">{[summary.executor && `执行人 ${summary.executor}`,
      summary.local === undefined ? undefined : summary.local ? '本机' : '其他机器'].filter(Boolean).join(' · ')}</p>}
    <LaneGraph steps={header.steps} selected={selectedIndex >= 0 ? selectedIndex : undefined}
      onSelect={index => { const step = header.steps[index]; if (step) setManual(step.id); }}
      status={graphStatus} />
    <section className="run-section run-step-detail" aria-label="选中步骤">
      {run.awaiting === 'owner' && asks?.length ? <ButlerAskJump asks={asks} onJump={onAskJump} />
        : awaitingText && <p className="run-state-text">{awaitingText}</p>}
      {view.rejected && <p className="run-acceptance-rejected">验收不过：{view.rejected}</p>}
      {view.whole.length > 0 && <div className="run-whole-decisions">
        <h4>整票决定</h4>
        <DecisionItems decisions={view.whole} label="整票决定" />
      </div>}
      <h4>选中步骤{selected ? ` · ${labels.stepLabel(selected.id)}` : ''}</h4>
      {selected ? <>
        <dl className="run-kv run-step-kv">
          <dt>状态</dt><dd>{stateText[selected.state]}</dd>
          {selected.startedAt && <><dt>开始时间</dt><dd><time dateTime={selected.startedAt}>{dateMinute(selected.startedAt)}</time></dd></>}
          <dt>已用时间</dt><dd>{selected.durationMs === undefined ? '—' : formatDuration(selected.durationMs)}</dd>
          <dt>预算</dt><dd>{selected.budget ?? '未设预算'}</dd>
          <dt>第几轮</dt><dd>第 {selected.round} 轮</dd>
          {selected.state !== 'pending' && selected.state !== 'skipped' && <><dt>实际模型</dt>
            <dd title={selected.model}>{modelName(selected, labels, catalogs)}</dd></>}
        </dl>
        {settings?.render(selected.id)}
        {selected.decisions.length > 0 && <div className="run-step-decisions">
          <h4>这一步的决定</h4>
          <DecisionItems decisions={selected.decisions} label="决定台账" />
        </div>}
        {selected.sessions.length > 0 && <div className="run-step-sessions">
          <h4>历次会话</h4>
          {selected.sessions.map((item, index) => {
            const label = `第 ${index + 1} 次 · ${dateMinute(item.at)}`;
            return <SessionPopover key={`${item.session}:${index}`}
              label={label} buttonClassName="shell-button run-session-button"
              buttonContent={label} popoverClassName="session-popover run-step-popover" maxHeight={420}>
              {() => <div className="run-step-popover-body">{renderStep(item.session)}</div>}
            </SessionPopover>;
          })}
        </div>}
      </> : <p className="run-muted" role="status">没有可显示的步骤</p>}
    </section>
    {ticketButler
      ? <TicketButlerSection cell={hub} project={project} wi={wi} ticketButler={ticketButler} beforeComposer={runningRow} />
      : runningRow}
    {onOpenWorkItem && <div className="run-actions"><button type="button" className="shell-button" onClick={onOpenWorkItem}>打开工单</button></div>}
  </div>;
}
