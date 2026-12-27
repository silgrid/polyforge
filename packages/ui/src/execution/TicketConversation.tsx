import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { ReactNode, RefObject } from 'react';
import type { CardRow } from '@polyforge/contract';
import { formatDuration } from '@polyforge/ui/kit/browser';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';
import { ButlerAsk, type WorkLabels } from './ButlerAsk.tsx';
import { restartButler, type ButlerPending } from './butler-client.ts';
import { useRun } from './LivePanels.tsx';
import { RetryButton } from './RetryButton.tsx';
import { readRun } from './run-client.ts';
import { stepWord, type RunStepView } from './run-steps.ts';
import { cardRef, cardTitle, moveInRow } from './RunCards.tsx';
import { runEnded, useRunSteps, useTicketWords, type RunSettingsHook, type RunSnapshot, type RunTicketButler } from './RunView.tsx';
import { TicketWordsContext } from '@polyforge/ui/session/pane';
import { StepFlyout } from './StepFlyout.tsx';
import { useAnswers, type Answers } from './useAnswers.ts';
import { useTicketButler } from './useTicketButler.ts';
import './run-view.css';
import './ticket-conversation.css';

type StepParts = {
  labels: WorkLabels; catalogs?: SettingsHarnessCatalogs; useSettings?: RunSettingsHook;
  renderStep: (session: string) => ReactNode;
  phone: boolean;
  /** The panel the step's flyout stands beside. */
  panel: RefObject<HTMLElement | null>;
  /** The step whose flyout is open. */
  step?: string; onStep: (step?: string) => void;
};

/** The composer's box; without a session its stand-in, which takes nothing. */
const composerOf = (root: HTMLElement | null) => root?.querySelector<HTMLTextAreaElement>('.session-composer textarea');
export const stepCell = (root: HTMLElement | null, step: string) =>
  root?.querySelector<HTMLElement>(`.run-conv-steps [data-step="${CSS.escape(step)}"]`);

const stateWords: Record<RunStepView['state'], string> = { pending: '未开始', running: '运行中', done: '完成', skipped: '已跳过', stopped: '停下' };
const stateIcons: Record<RunStepView['state'], string> = { pending: '', running: '', done: '✓', skipped: '–', stopped: '!' };

/** The run's steps in one row; a press opens that step's flyout, another one closes it. */
function Steps({ snapshot, wi, profile, labels, catalogs, useSettings, renderStep, phone, panel, step: shown, onStep }: StepParts & {
  snapshot: RunSnapshot; wi: string; profile: string;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const settings = useSettings?.({ wi, profile, readOnly: false });
  const view = useRunSteps(snapshot, settings);
  const waitingId = snapshot.run.awaiting === 'owner' ? view.defaultStep : undefined;
  useLayoutEffect(() => {
    const box = strip.current!, now = view.defaultStep && stepCell(box.parentElement, view.defaultStep);
    if (now) box.scrollLeft = now.offsetLeft - (box.clientWidth - now.offsetWidth) / 2;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const open = view.steps.find(step => step.id === shown), openRun = snapshot.header.steps.find(step => step.id === shown)?.run;
  return <>
    <div ref={strip} className="run-conv-steps" role="group" aria-label="步骤" onKeyDown={moveInRow}>{view.steps.map(step => {
      const waiting = step.id === waitingId, back = step.reworks > 0 && step.state !== 'done';
      const note = waiting ? '等你' : step.word ? step.word : step.state === 'skipped' ? '跳过' : back ? `退回 ${step.reworks} 次`
        : step.durationMs === undefined ? stepWord(step) ?? stateWords[step.state] : formatDuration(step.durationMs, true);
      const name = labels.stepLabel(step.id);
      return <button key={step.id} type="button" className="run-step-tab" data-step={step.id} data-state={step.state} data-waiting={waiting ? 'owner' : undefined}
        aria-haspopup="dialog" aria-expanded={step.id === shown}
        aria-label={[name, waiting ? '停下等你' : stepWord(step) ?? stateWords[step.state], step.reworks > 0 && `退回 ${step.reworks} 次`, '看这一步的会话'].filter(Boolean).join('，')}
        onClick={() => onStep(step.id === shown ? undefined : step.id)}>
        <span className="run-step-dot" aria-hidden="true">{waiting ? '!' : stateIcons[step.state]}</span>
        <strong>{name}</strong>
        <small data-back={back && !waiting && !step.word || undefined}>{note}</small>
      </button>;
    })}</div>
    {open && <StepFlyout step={open} run={openRun!} ledger={snapshot.ledger}
      waiting={open.id === waitingId} labels={labels} catalogs={catalogs} renderStep={renderStep}
      settings={runEnded(snapshot.run) ? undefined : settings?.render(open.id, openRun === 'session')}
      anchor={panel} phone={phone} opener={() => stepCell(panel.current, open.id)} onClose={() => onStep(undefined)} />}
  </>;
}

/** The questions put to the owner, after the last message: of an answered one the owner's words, where it stood. */
function Asks({ answers, labels, alone, reveal, onSpeak }: {
  answers: Answers; labels: WorkLabels; alone: boolean;
  /** Bring the first open question into view once: the ticket was just opened with it. */
  reveal: RefObject<boolean>; onSpeak?: (question: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const ask = box.current?.querySelector('[data-ask-id]'), thread = ask?.closest('.session-thread');
    if (reveal.current && ask && thread) thread.scrollTop += ask.getBoundingClientRect().top - thread.getBoundingClientRect().top - 12;
    reveal.current = false;
  }, [reveal]);
  const { open, answered, give, stopped, waiting } = answers;
  const rows: { item: ButlerPending; label?: string }[] = [...answered, ...open.map(item => ({ item }))];
  return <div ref={box} className="run-conv-asks">
    {rows.sort((a, b) => a.item.at.localeCompare(b.item.at)).map(({ item, label }) => <ButlerAsk key={item.id} item={item} answered={label}
      inline={{ stopped: waiting }} alone={alone} onSpeak={onSpeak && (() => onSpeak(item.id))} stepLabel={labels.stepLabel}
      onAnswer={({ id, label: words }) => give(item.id, id || undefined, { item, label: words })} />)}
    {stopped && <p className="run-conv-stopped">票停着等你。{!alone && '告诉票管家怎么做，它就接着跑。'}</p>}
  </div>;
}

/**
 * One ticket under the cards: its title, its steps and its butler's conversation, where its questions are answered. It
 * is keyed by the ticket alone, so what is typed and read in it stands whatever the cards above it do.
 */
export function TicketConversation({ row, asks, onAnswered, onBack, onOpenWorkItem, ticketButler, ...steps }: StepParts & {
  row: CardRow; asks: readonly ButlerPending[];
  /** The owner answered or retried: the questions and the cards are read again. */
  onAnswered: () => void;
  /** A phone's way back to the cards. */
  onBack?: () => void;
  onOpenWorkItem?: (wi: string) => void;
  ticketButler?: RunTicketButler;
}) {
  const { profile, project } = row, wi = row.wi!, { labels } = steps;
  const root = useRef<HTMLElement>(null), body = useRef<HTMLDivElement>(null);
  const read = useCallback((hub: string, id: string, signal: AbortSignal) => readRun(project, hub, id, signal), [project]);
  const { known, snapshot, error } = useRun(profile, wi, read);
  const butler = useTicketButler(profile, project, wi, ticketButler);
  const answers = useAnswers({ wi, asks, snapshot, onAnswered });
  const reveal = useRef(asks.length > 0);
  useEffect(() => { if (onBack) root.current?.querySelector<HTMLElement>('.run-conv-back')?.focus(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const { running, target, session, sessionError } = butler;
  const down = running?.state === 'stopped' || running?.state === 'no-model';
  const starting = running?.state === 'starting' || running?.state === 'restarting';
  const opening = !butler.read || (Boolean(target) && !session && !sessionError);
  const shown = !down && !starting && session;
  const { question, open, answered, stopped, onAnswer } = answers;
  const alone = !shown || shown.archived;
  const end = (open.length > 0 || answered.length > 0 || stopped)
    && <Asks answers={answers} labels={labels} alone={alone} reveal={reveal}
      onSpeak={alone ? undefined : id => { answers.choose(id); composerOf(root.current)?.focus(); }} />;
  // The button pressed goes with what it ends; the focus stays in the conversation.
  const settle = () => { if (document.activeElement === document.body) body.current?.focus({ preventScroll: true }); };
  const reread = async () => { onAnswered(); await butler.reload(); requestAnimationFrame(settle); };
  const hint = down || starting ? '票管家起来后才能发消息' : !opening && !shown && (sessionError || butler.read?.error) ? '会话没读到，现在不能发消息'
    : row.status === 'stuck' || (stopped && !question) ? '告诉票管家接下来怎么做'
    : question ? '也可以直接打字回答' : '给票管家发消息';
  const title = cardTitle(row), words = useTicketWords(snapshot, title, labels);
  return <TicketWordsContext value={words}><section ref={root} className="run-conv" aria-label="票管家对话">
    <header className="run-conv-head">
      {onBack && <button type="button" className="run-icon-button run-conv-back" aria-label="返回卡片列表" onClick={onBack}>‹</button>}
      <div className="run-conv-who"><b title={cardRef(row)}>{cardRef(row)}</b>{labels.workStatus({ value: row.status })}</div>
      <div className="run-conv-tools">
        <button type="button" className="run-icon-button" aria-label="重启票管家" title={butler.restarting.busy ? '正在重启…' : '重启票管家'}
          disabled={!running || down || starting || opening || butler.restarting.busy} onClick={() => void butler.restart().then(() => requestAnimationFrame(settle))}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"
            strokeLinejoin="round" aria-hidden="true"><path d="M13.2 8A5.2 5.2 0 1 1 11.4 4.1M11.6 1.6v2.7H8.9" /></svg></button>
        {onOpenWorkItem && <button type="button" className="shell-button" onClick={() => onOpenWorkItem(wi)}>打开工单</button>}
      </div>
      <h2 title={title}>{title}</h2>
      {row.reason && !down && <p className="run-conv-reason">{row.reason}</p>}
    </header>
    {snapshot && <Steps snapshot={snapshot} wi={wi} profile={profile} {...steps} />}
    {[error, butler.read?.error && `无法读取票管家：${butler.read.error}`, butler.restarting.error].map(text => text
      && <p key={text} className="run-error run-conv-error" role="alert">{text}</p>)}
    <div ref={body} className="run-conv-body" tabIndex={-1} data-keyboard-slide={shown ? '' : undefined}>{shown && ticketButler
      ? ticketButler.renderSession(shown, { transcriptEnd: end, onAnswer, placeholder: hint, beforeComposer: onAnswer
        && <p className="run-muted run-answer-note" role="status" data-slide="input">在这里发出的话是正式答复{question && `，答的是「${question.title}」`}。</p> })
      : <>
        <div className="run-conv-log">
          {down ? <div className="run-conv-down" role="alert"><strong>票管家没起来</strong><p>{running?.reason ?? row.reason}</p>
            <RetryButton name="票管家" run={() => restartButler(profile, project, wi)} onDone={reread} /></div>
            : starting ? <p className="run-conv-wait" role="status"><i aria-hidden="true" />正在启动票管家…</p>
            : opening ? <><p className="run-conv-wait" role="status"><i aria-hidden="true" />正在打开票管家会话…</p>
              <div className="run-conv-bones" aria-hidden="true"><i /><i /><i /></div></>
            : sessionError ? <p className="run-error" role="alert">无法打开票管家会话：{sessionError}</p>
            : row.waiting ? <p role="status">{row.waiting === 'waiting' ? '排队中，等空位' : '正在开跑'}</p>
            : known && !snapshot ? <p role="status">本机没有此工单的运行记录，没有可读的执行步骤。</p>
            : <p className="run-muted">票管家会话还没开始</p>}
          {!starting && !opening && end}
        </div>
        <form className="run-conv-composer"><textarea aria-label="消息" placeholder={hint} disabled />
          <button type="submit" className="primary" aria-label="发送" disabled>↑</button></form>
      </>}
    </div>
  </section></TicketWordsContext>;
}
