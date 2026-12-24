import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import type { LedgerEntry } from '@polyforge/execution/model';
import { dateMinute, formatDuration } from '@polyforge/ui/kit/browser';
import type { SettingsHarnessCatalogs } from '@polyforge/ui/kit/state';
import type { WorkLabels } from './ButlerAsk.tsx';
import { nextRound, type RunStepView } from './run-steps.ts';
import { stepTool, toolLines } from './step-tool.ts';
import './run-pane.css';
import './run-view.css';
import './step-flyout.css';

export type StepFlyoutProps = {
  /** The step as runSteps gives it; another one swaps the content of the open flyout. */
  step: RunStepView;
  /** The step's `run` in the lane header: `session`, or `tool:…` for one the program runs. */
  run: string;
  ledger: readonly LedgerEntry[];
  /** The run stopped on this step and waits for its owner. */
  waiting?: boolean;
  labels: WorkLabels;
  catalogs?: SettingsHarnessCatalogs;
  /** The step's 「下次模型」 fold (StepSettings). */
  settings?: ReactNode;
  /** Renders a step session by id, read-only. */
  renderStep: (session: string) => ReactNode;
  /** The panel the flyout stands beside; a phone's covers the screen. */
  anchor: RefObject<HTMLElement | null>;
  phone: boolean;
  /** The step's cell in the strip: it takes the focus back after ✕ or Esc. */
  opener: () => HTMLElement | null | undefined;
  onClose: () => void;
};

const stateText: Record<RunStepView['state'], string> = {
  pending: '还没开始', running: '运行中', done: '完成', skipped: '已跳过', stopped: '停下',
};

/** 11:38 today, 12-22 11:38 on another day. */
function clock(at: string): string {
  const text = dateMinute(at);
  return text.slice(0, -6) === dateMinute(Date.now()).slice(0, -6) ? text.slice(-5) : text;
}

/** One step's session and settings, over the page beside the panel (a desktop) or the whole screen (a phone, modal). */
export function StepFlyout({ step, run, ledger, waiting = false, labels, catalogs, settings, renderStep, anchor, phone, opener, onClose }: StepFlyoutProps) {
  const box = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const latest = useRef(opener);
  useLayoutEffect(() => { latest.current = opener; });
  const [place, setPlace] = useState<CSSProperties>();
  // The session returns to where it was last read as it mounts, which takes a dialog that is already shown.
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
      // Readable even where the panel leaves too little space beside it.
      const right = Math.min(window.innerWidth - rect.left + 12, Math.max(12, window.innerWidth - 332));
      setPlace({ top: rect.top + 12, bottom: Math.max(12, window.innerHeight - rect.bottom + 12), right, width: Math.min(580, window.innerWidth - right - 12) });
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
  const session = run === 'session';
  const idle = step.state === 'pending' || step.state === 'skipped';
  const tool = session ? undefined : stepTool(ledger, step.id);
  // A step sent back and not started again has its next round ahead of it, with nothing to read yet.
  const started = session ? step.sessions.length : tool!.rounds;
  const rounds = started + (idle && started ? 1 : 0);
  const [picked, setPicked] = useState<{ step: string; round: number }>();
  const round = session && picked?.step === step.id && picked.round <= rounds ? picked.round : rounds;
  const past = round < rounds;
  const shown = past || !idle ? step.sessions[round - 1] : undefined;
  const model = shown?.model;
  const limit = step.budgetMs === undefined ? '未设上限' : `最多 ${Math.round(step.budgetMs / 60_000)} 分钟`;
  const facts = past ? '已结束' : [waiting ? '停下等你' : nextRound(step) ?? stateText[step.state],
    ...(idle || step.durationMs === undefined ? [] : [`用时 ${formatDuration(step.durationMs, true)}`]), limit,
    ...(idle || !step.startedAt ? [] : [`${clock(step.startedAt)} 开始`])].join(' · ');
  const nothing = step.state === 'skipped' ? '这一步跳过了，没有会话。' : started ? '这一轮还没开始，没有会话。' : '这一步还没开始，没有会话。';
  return <dialog ref={box} className="step-flyout" aria-labelledby={titleId} data-phone={phone || undefined} style={place}
    onCancel={event => { if (event.target === event.currentTarget) { event.preventDefault(); close(); } }}
    // The browser closes a modal dialog itself when it will not let it keep a cancel.
    onClose={event => { if (event.target === event.currentTarget && !event.currentTarget.open) close(); }}
    onKeyDown={event => {
      // The session opens dialogs of its own, which take their Esc.
      if (event.key !== 'Escape' || (event.target as Element).closest('dialog') !== box.current) return;
      event.preventDefault(); event.stopPropagation(); close();
    }}>
    <header>
      <b id={titleId}>{name}{rounds > 0 && ` · 第 ${round} 轮`}</b><span className="run-pill">只读</span>
      <button type="button" className="run-icon-button" aria-label="关闭步骤浮框" onClick={close}>✕</button>
    </header>
    <div className="step-flyout-facts">
      <span>{facts}</span>
      {session && shown && <span>实际模型 <b>{model ? labels.candidateLabel(model, catalogs) : '模型未知'}</b></span>}
      {session && rounds > 1 && <span className="step-flyout-rounds" role="group" aria-label="看哪一轮">
        {Array.from({ length: rounds }, (_, index) => <button key={index} type="button" aria-pressed={index + 1 === round}
          onClick={() => setPicked({ step: step.id, round: index + 1 })}>第 {index + 1} 轮</button>)}
      </span>}
    </div>
    <div className="step-flyout-set">{session ? settings
      : <p className="step-flyout-program"><span>下次模型</span>不用模型，由程序执行</p>}</div>
    {shown ? <div key={shown.session} className="step-flyout-session">{visible && renderStep(shown.session)}</div>
      : <div className="step-flyout-note" tabIndex={0} role="region" aria-label={session ? `${name}的会话` : `${name}的结果`}>
        {session ? <p className="step-flyout-none">{nothing}</p>
          : idle ? <p className="step-flyout-none">{step.state === 'skipped' ? '这一步跳过了，没有结果。' : '这一步还没开始，没有结果。'}</p>
          : <><p className="step-flyout-who">程序</p>
            {toolLines(tool!.done).map((row, index) => <p key={index}>{row.repo && <b>{row.repo}</b>} {row.text}
              {row.commit && <> <code>{row.commit.slice(0, 7)}</code></>}
              {row.link && <> <a href={row.link} target="_blank" rel="noreferrer">{row.link}</a></>}</p>)}</>}
      </div>}
  </dialog>;
}
