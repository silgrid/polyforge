import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import { scriptOf } from '@polyforge/contract';
import { scriptEnd, type LedgerEntry } from '@polyforge/execution/model';
import { clockMinute, formatDuration } from '@polyforge/ui/kit/browser';
import { candidateName, candidateText, type SettingsHarnessCatalogs } from '@polyforge/ui/models';
import type { GoTo } from '@polyforge/ui/session/pane';
import type { WorkLabels } from './ButlerAsk.tsx';
import { stateText, stepWord, type RunStepState, type RunStepView } from './run-steps.ts';
import type { RunTarget } from './run-client.ts';
import type { RenderStep } from './RunView.tsx';
import { ScriptProgressView } from './ScriptProgressView.tsx';
import { stepTool, toolLines } from './step-tool.ts';
import './run-pane.css';
import './run-view.css';
import './step-flyout.css';

const stateTone: Partial<Record<RunStepState, string>> = {
  running: 'green', done: 'green', failed: 'red', stopped: 'amber', interrupted: 'amber',
};

export type StepFlyoutProps = {
  step: RunStepView;
  spec: { run: string; script?: string };
  ledger: readonly LedgerEntry[];
  runTarget?: RunTarget;
  waiting?: boolean;
  labels: WorkLabels;
  catalogs?: SettingsHarnessCatalogs;
  settings?: ReactNode;
  renderStep: RenderStep;
  anchor: RefObject<HTMLElement | null>;
  phone: boolean;
  inert?: boolean;
  opener: () => HTMLElement | null | undefined;
  onClose: () => void;
};

export function StepFlyout({
  step,
  spec,
  ledger,
  runTarget,
  waiting = false,
  labels,
  catalogs,
  settings,
  renderStep,
  anchor,
  phone,
  inert,
  opener,
  onClose,
}: StepFlyoutProps) {
  const box = useRef<HTMLDialogElement>(null);
  const latest = useRef(opener);
  useLayoutEffect(() => { latest.current = opener; });
  const [place, setPlace] = useState<CSSProperties>();
  const [visible, setVisible] = useState(false);
  useLayoutEffect(() => {
    const dialog = box.current!;
    if (phone) dialog.showModal();
    else dialog.show();
    setVisible(true);
    return () => dialog.close();
  }, [phone]);
  useLayoutEffect(() => {
    if (phone || !anchor.current) { setPlace(undefined); return; }
    const measure = () => {
      const rect = anchor.current?.getBoundingClientRect();
      if (!rect) return;
      const right = Math.min(window.innerWidth - rect.left + 12, Math.max(12, window.innerWidth - 332));
      const top = rect.top + 12, room = Math.min(window.innerHeight, rect.bottom) - 12 - top;
      setPlace({ top, height: room * .8, right, width: Math.min(696, window.innerWidth - right - 12) });
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(anchor.current);
    window.addEventListener('resize', measure);
    return () => { resize.disconnect(); window.removeEventListener('resize', measure); };
  }, [anchor, phone]);
  const closing = useRef(false);
  const close = () => { closing.current = true; onClose(); };
  // After the commit that removes the flyout: until then a modal one keeps the page behind it inert.
  useEffect(() => () => { if (closing.current) latest.current()?.focus({ preventScroll: true }); }, []);

  const name = labels.stepLabel(step.id);
  const session = spec.run === 'session' || Boolean(step.woken);
  const isScript = !session && Boolean(scriptOf(spec));
  const idle = step.startedAt === undefined;
  const tool = session ? undefined : stepTool(ledger, step.id);
  const script = scriptEnd(tool);
  const scriptRunning = isScript && !idle && !tool;
  const started = !idle || step.round > 1;
  const rounds: { round: number; turn?: number }[] = started && step.sessions.at(-1)?.round !== step.round ? [...step.sessions, { round: step.round }] : step.sessions;
  const [picked, setPicked] = useState<{ step: string; round: number; goTo: GoTo }>();
  const chosen = session && picked?.step === step.id && picked.round <= step.round ? picked : undefined;
  const round = chosen?.round ?? step.round;
  const past = round < step.round;
  const shown = !past && step.woken || (past || !idle ? step.sessions.find(row => row.round === round) : undefined);
  const model = shown?.model;
  const limit = step.budgetMs === undefined ? '未设上限' : `最多 ${Math.round(step.budgetMs / 60_000)} 分钟`;
  const state = past ? '已结束' : waiting ? '等你答复' : stepWord(step) ?? stateText[step.state];
  const facts = past ? '' : [...(step.quotaUntil ? [`预计 ${clockMinute(step.quotaUntil)} 恢复后自动继续`] : []),
    ...(idle || step.durationMs === undefined ? [] : [`用时 ${formatDuration(step.durationMs, true)}`]),
    ...(idle || !step.startedAt ? [] : [`${clockMinute(step.startedAt)} 开始`]), limit].join(' · ');
  const nothing = step.state === 'skipped' ? '这一步跳过了，没有会话。' : started ? '这一轮还没开始，没有会话。' : '这一步还没开始，没有会话。';
  return createPortal(<dialog ref={box} className="step-flyout" aria-label={`${name}${started ? ` · 第 ${round} 轮` : ''}`} data-phone={phone || undefined} inert={inert || undefined} style={place}
    onCancel={event => { if (event.target === event.currentTarget) { event.preventDefault(); close(); } }}
    // The browser closes a modal dialog itself when it will not let it keep a cancel.
    onClose={event => { if (event.target === event.currentTarget && !event.currentTarget.open) close(); }}
    onKeyDown={event => {
      if (event.key !== 'Escape' || (event.target as Element).closest('dialog') !== box.current) return;
      event.preventDefault(); event.stopPropagation(); close();
    }}>
    <header>
      <div className="step-flyout-head">
        <b>{name}</b><span className="pf-tag step-flyout-state" data-tone={past ? undefined : waiting ? 'amber' : stateTone[step.state]}>{state}</span>
        {facts && <span className="step-flyout-facts">{facts}</span>}
        <button type="button" className="run-icon-button" data-tap="wide" aria-label="关闭步骤浮框" onClick={close}>✕</button>
      </div>
      <div className="step-flyout-model">
        {session && rounds.length > 1 ? <span className="pf-inline-segments step-flyout-rounds" role="group" aria-label="看哪一轮">
          {rounds.map(({ round: n, turn }) => <button key={n} type="button" data-tap aria-pressed={n === round}
            onClick={() => setPicked({ step: step.id, round: n, goTo: n < step.round ? { turn } : {} })}>第 {n} 轮</button>)}
        </span> : started && <span>第 {round} 轮</span>}
        {!session ? <span>不用模型，由程序执行</span>
          : shown && <span className="step-flyout-used" title={model && labels.candidateLabel(model, catalogs)}>本轮 <b>{model
            ? candidateText({ ...candidateName(model, catalogs), connection: undefined }) : '模型未知'}</b></span>}
        {settings}
      </div>
    </header>
    {shown ? <div key={shown.session} className="step-flyout-session">{visible && renderStep(shown.session, chosen?.goTo)}</div>
      : <div className="step-flyout-note" tabIndex={0} role="region" aria-label={session ? `${name}的会话` : `${name}的结果`}>
        {session ? <p className="step-flyout-none">{nothing}</p>
          : idle ? <p className="step-flyout-none">{step.state === 'skipped' ? '这一步跳过了，没有结果。' : '这一步还没开始，没有结果。'}</p>
          : <><p className="step-flyout-who">{isScript ? '脚本' : '程序'}</p>
            {!(scriptRunning && runTarget) && toolLines(tool).map((row, index) => <p key={index}>{row.repo && <b>{row.repo}</b>} {row.text}
              {row.commit && <> <code>{row.commit.slice(0, 7)}</code></>}
              {row.link && <> <a href={row.link} target="_blank" rel="noreferrer">{row.link}</a></>}</p>)}
            {script && !tool?.cause && <p className="step-flyout-text">{script.text}</p>}
            {script && Object.entries(script.fields).map(([key, value]) => <p key={key}><code>{key}</code> {value}</p>)}
            {isScript && runTarget && !past && step.turn !== undefined
              && <ScriptProgressView target={runTarget} step={step.id} turn={step.turn} running={scriptRunning} />}
            {script?.output && <><p className="step-flyout-who">日志 {script.log} 的最后几行</p><pre>{script.output}</pre></>}</>}
      </div>}
  </dialog>, anchor.current?.closest('.app-shell') ?? document.body);
}
