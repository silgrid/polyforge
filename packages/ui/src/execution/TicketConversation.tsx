import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { errorText, frozenWorkflowVersion, isRunID, runRow, type CardRow, type FrozenWorkflowLane } from '@polyforge/contract';
import { dateMinute, formatDuration, type OpenWorkItem } from '@polyforge/ui/kit/browser';
import { Icon, RailMenu } from '@polyforge/ui/kit/components';
import { SafeSessionMarkdown } from '@polyforge/ui/kit/components';
import { continueRun, stopRun, versionText } from '@polyforge/ui/workflow';
import { Asks, type WorkLabels } from './ButlerAsk.tsx';
import { restartButler, type ButlerPending } from './butler-client.ts';
import { useRun } from './LivePanels.tsx';
import { RetryButton } from './RetryButton.tsx';
import { readRun } from './run-client.ts';
import { stateIcon, stateText, stepWord } from './run-steps.ts';
import { cardRef, cardTitle, cardWorkflowName, moveInRow, runnerOf, workflowDisplayName } from './RunCards.tsx';
import { runEnded, useRunSteps, useTicketWords, type RenderStep, type RunSnapshot, type RunTicketButler } from './RunView.tsx';
import { TicketWordsContext } from '@polyforge/ui/session/pane';
import { dispatchClient } from './dispatch-client.ts';
import { StepFlyout } from './StepFlyout.tsx';
import { StepSettings, useStepSettingsRead, type StepModels } from './StepSettings.tsx';
import { StoppedElsewhere } from './StoppedElsewhere.tsx';
import { useAnswers } from './useAnswers.ts';
import { useTicketButler } from './useTicketButler.ts';
import './run-view.css';
import './ticket-conversation.css';

type StepParts = {
  labels: WorkLabels; models?: StepModels;
  renderStep: RenderStep;
  phone: boolean;
  panel: RefObject<HTMLElement | null>;
  step?: string; onStep: (step?: string) => void;
};

const MoreIcon = () => <Icon name="more" />;
export const stepCell = (root: HTMLElement | null, step: string) =>
  root?.querySelector<HTMLElement>(`.run-conv-steps [data-step="${CSS.escape(step)}"]`);

function runSkipped(settings: RunSnapshot['run']['settings']): string[] {
  const step = settings.step as Record<string, { skip?: boolean }> | undefined;
  return step ? Object.entries(step).flatMap(([id, config]) => config.skip ? [id] : []) : [];
}

function Steps({ snapshot, wi, profile, project, labels, models, renderStep, phone, panel, step: shown, onStep }: StepParts & {
  snapshot: RunSnapshot; wi: string; profile: string; project: string;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const run = isRunID(wi);
  const client = useMemo(() => dispatchClient(wi, profile), [wi, profile]);
  const settings = useStepSettingsRead(client, !run);
  const stepSettings = useMemo(() => run ? { ...settings, skipped: runSkipped(snapshot.run.settings) } : settings,
    [run, settings, snapshot.run.settings]);
  const view = useRunSteps(snapshot, stepSettings);
  const waitingId = snapshot.run.awaiting === 'owner' && !snapshot.run.held ? view.defaultStep : undefined;
  useLayoutEffect(() => {
    const box = strip.current!, now = view.defaultStep && stepCell(box.parentElement, view.defaultStep);
    if (now) box.scrollLeft = now.offsetLeft - (box.clientWidth - now.offsetWidth) / 2;
  }, []);
  const open = view.steps.find(step => step.id === shown);
  const openSpec = snapshot.header.steps.find(step => step.id === shown);
  return <>
    <div ref={strip} className="run-conv-steps" role="group" aria-label="步骤" onKeyDown={moveInRow}>{view.steps.map(step => {
      const waiting = step.id === waitingId, back = step.reworks > 0 && step.state !== 'done';
      const awake = step.state === 'running' && step.id !== view.running, waits = step.id === view.running && snapshot.members?.waits;
      const word = awake && step.word === '处理来信' ? '醒着' : waits ? `等 ${waits} 个子代理` : stepWord(step);
      const endedBad = step.state === 'stopped' || step.state === 'interrupted' || step.state === 'failed';
      const note = waiting ? '等你' : awake || waits || step.word ? word : step.state === 'skipped' ? '跳过' : back ? `退回 ${step.reworks} 次`
        : step.durationMs === undefined || endedBad ? word ?? stateText[step.state] : formatDuration(step.durationMs, true);
      const name = labels.stepLabel(step.id);
      return <button key={step.id} type="button" className="run-step-tab" data-step={step.id} data-state={awake ? 'awake' : step.state} data-waiting={waiting ? 'owner' : undefined}
        aria-haspopup="dialog" aria-expanded={step.id === shown}
        aria-label={[name, waiting ? '等你答复' : word ?? stateText[step.state], step.reworks > 0 && `退回 ${step.reworks} 次`, '看这一步的会话'].filter(Boolean).join('，')}
        onClick={() => onStep(step.id === shown ? undefined : step.id)}>
        <span className="run-step-dot" aria-hidden="true">{stateIcon(step.state, waiting)}</span>
        <strong>{name}</strong>
        <small data-back={back && !waiting && !word || undefined}>{note}</small>
      </button>;
    })}</div>
    {open && openSpec && <StepFlyout step={open} spec={openSpec} ledger={snapshot.ledger}
      runTarget={{ hub: profile, project, wi }}
      waiting={open.id === waitingId} labels={labels} catalogs={models?.catalogs} renderStep={renderStep}
      settings={runEnded(snapshot.run) || run ? undefined
        : <StepSettings client={client} models={models} read={settings} step={open.id} readOnly={false}
          stepLabel={labels.stepLabel} sessionStep={openSpec.run === 'session'} stepAccess={openSpec.access} />}
      anchor={panel} phone={phone} opener={() => stepCell(panel.current, open.id)} onClose={() => onStep(undefined)} />}
  </>;
}

export function TicketConversation({ row: card, asks, onAnswered, onBack, onOpenWorkItem, ticketButler, ...steps }: StepParts & {
  row: CardRow; asks: readonly ButlerPending[];
  onAnswered: () => void;
  onBack?: () => void;
  onOpenWorkItem?: OpenWorkItem;
  ticketButler?: RunTicketButler;
}) {
  const { profile, project } = card, wi = card.wi!, { labels } = steps, run = isRunID(wi);
  const root = useRef<HTMLElement>(null), body = useRef<HTMLDivElement>(null);
  const read = useCallback((hub: string, id: string, signal: AbortSignal) => readRun(project, hub, id, signal), [project]);
  const butler = useTicketButler(profile, project, wi, ticketButler);
  const { running, target, session, sessionError } = butler;
  const { known, snapshot, error } = useRun(profile, wi, read, session?.id), about = snapshot?.about;
  const row = about && !card.goal ? runRow(about) : card, name = runnerOf(row);
  const asking = useAnswers({ hub: profile, project, wi, slug: row.slug, asks, snapshot, session: session?.id, onAnswered });
  const [moving, setMoving] = useState<{ busy?: true; error?: string }>({});
  useEffect(() => { if (onBack) root.current?.querySelector<HTMLElement>('.run-conv-back')?.focus(); }, []);

  const down = (running?.state === 'stopped' || running?.state === 'no-model') && (!run || running.reason !== undefined);
  const starting = !down && !asking.stopped && running && (running.state !== 'running' || !running.sessionId);
  const opening = !butler.read || (Boolean(target?.sessionId) && !session && !sessionError);
  const over = snapshot !== undefined && runEnded(snapshot.run), held = about?.state === 'stopped';
  const [settled, setSettled] = useState(0);
  const settle = () => setSettled(count => count + 1);
  useEffect(() => {
    if (settled && document.activeElement === document.body) body.current?.focus({ preventScroll: true });
  }, [settled]);
  const reread = async () => {
    onAnswered();
    await butler.reload();
    settle();
  };
  async function move(act: typeof stopRun) {
    setMoving({ busy: true });
    try { await act(wi); setMoving({}); } catch (failure) { setMoving({ error: errorText(failure) }); }
  }
  const hint = asking.slots.placeholder ?? (row.status === 'stuck' ? `告诉${name}接下来怎么做` : `和${name}说话…`);
  const title = cardTitle(row);
  const ref = cardRef(row);
  const words = useTicketWords(snapshot, title, labels);
  const starter = row.opener ? ticketButler?.starter?.(row.opener) : undefined;
  const starterName = starter?.title ?? about?.openerName ?? row.openerName;
  const rawVersion = row.workflowVersion ?? about?.workflowVersion
    ?? frozenWorkflowVersion(snapshot?.run.lane as FrozenWorkflowLane | undefined);
  const wfName = workflowDisplayName(snapshot?.header.lane) ?? cardWorkflowName(row) ?? ref;
  const wfVersion = rawVersion ? versionText(rawVersion) : undefined;
  const result = over && about && <section className="run-result" data-state={about.state}>
    <h4>{about.state === 'failed' ? '失败' : '结果'}</h4>{about.why && <p>{about.why}</p>}
    {about.result && <><h5>最后一次交接</h5><SafeSessionMarkdown text={about.result} /></>}</section>;
  return <TicketWordsContext value={words}><section ref={root} className="run-conv" aria-label={`${name}对话`}>
    <header className="run-conv-head">
      {onBack && <button type="button" className="run-icon-button run-conv-back" data-tap="wide" aria-label="返回卡片列表" onClick={onBack}>‹</button>}
      <div className="run-conv-who">
        <b className="run-conv-workflow" title={wfName}>{wfName}</b>
        {wfVersion && <span className="run-conv-version" title={wfVersion}>{wfVersion}</span>}
        {labels.workStatus({ value: !over ? row.status : snapshot.run.status === 'fail' ? 'failed' : 'done', wi })}
      </div>
      <div className="run-conv-tools">
        {ticketButler?.onOpen && <button type="button" className="shell-button" data-tap disabled={!session}
          onClick={() => ticketButler.onOpen!({ ...session!, title: `${name} · ${run ? wi : ref}` })}>打开会话</button>}
        {run ? snapshot && !over && !asking.question && <button type="button" className="shell-button" data-tap disabled={moving.busy}
          onClick={() => void move(held ? continueRun : stopRun)}>{held ? '继续' : '暂停'}</button>
          : onOpenWorkItem && <button type="button" className="shell-button" data-tap onClick={() => onOpenWorkItem(wi, row)}>打开工单</button>}
        <RailMenu button label="更多操作" icon={MoreIcon} onOpen={() => void butler.reload()} items={[
          { label: `重启${name}`, disabled: !running || down || starting || opening || held || butler.restarting.busy, run: () => void butler.restart().then(settle) },
          { label: '公开给队友', checked: running?.public === true, disabled: !running?.sessionId,
            run: () => void butler.publish(running!.sessionId!, !running!.public) }]} />
      </div>
      {run
        ? <h2 title={title}>{title || wi}</h2>
        : <h2 title={[ref, title].filter(Boolean).join(' ')}><span className="run-conv-ref">{ref}</span>{title && <> {title}</>}</h2>}
      {(run || starterName) && <p className="run-conv-from">
        {run && <span className="run-conv-id">{wi} · </span>}
        {!starterName ? row.opener ? '会话里开的' : '从「工作流」页开的'
          : <>会话「{starter ? <button type="button" className="session-link" onClick={starter.open}>{starterName}</button> : starterName}」开的</>}
        {about && ` · ${dateMinute(about.at)}`}
      </p>}
      {row.reason && !down && <p className="run-conv-reason">{row.reason}</p>}
    </header>
    {snapshot && <Steps snapshot={snapshot} wi={wi} profile={profile} project={project} {...steps} />}
    {[error, butler.read?.error && `无法读取${name}：${butler.read.error}`, butler.restarting.error, butler.publishError, moving.error].map(text => text
      && <p key={text} className="run-error run-conv-error" role="alert">{text}</p>)}
    <div ref={body} className="run-conv-body" tabIndex={-1} data-keyboard-slide={session ? '' : undefined}>
      <h3 className="run-conv-name">{name}</h3>
      {down ? <div className="run-conv-down" role="alert"><strong>{name}没起来</strong><p>{running?.reason ?? row.reason}</p>
        <RetryButton name={name} run={() => restartButler(profile, project, wi)} onDone={reread} /></div>
        : starting && <p className="run-conv-wait" role="status"><i aria-hidden="true" />{name}正在启动…</p>}
      {session && ticketButler ? ticketButler.renderSession(session, { ...asking.slots, placeholder: hint,
        beforeComposer: <Asks asking={asking} session={session.id} />,
        transcriptEnd: result })
        : <div className="run-conv-log">
          {starting || down ? null
            : opening ? <><p className="run-conv-wait" role="status"><i aria-hidden="true" />正在打开{name}的会话…</p>
              <div className="run-conv-bones" aria-hidden="true"><i /><i /><i /></div></>
            : sessionError ? <p className="run-error" role="alert">无法打开{name}的会话：{sessionError}</p>
            : row.waiting ? <p role="status">{row.waiting === 'waiting' ? '排队中' : '正在启动'}</p>
            : known && !snapshot ? row.status === 'parked' ? <StoppedElsewhere profile={profile} wi={wi} />
              : <p role="status">此主机没有{run ? ` ${wi} ` : '此工单的'}运行记录，没有可读的执行步骤。</p>
            : <p className="run-muted">{name}的会话还没开始</p>}
          {!opening && <Asks asking={asking} />}{result}
        </div>}
    </div>
  </section></TicketWordsContext>;
}
