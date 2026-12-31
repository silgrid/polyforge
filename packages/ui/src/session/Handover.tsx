import { useEffect, useRef, useState } from 'react';
import { harnessLabel } from '@polyforge/contract';
import type { Harness, Session } from '@polyforge/contract';
import { formatBytes, formatDuration } from '../kit/format.ts';
import { outcomeUnknown } from '../kit/host-login.ts';
import { useNow } from '../kit/session-time.ts';
import { Button, Dialog, ErrorDetail, Field, useAction } from '../kit/ui/index.ts';
import type { HarnessChoice } from '../models/model-controls.tsx';
import { SessionPopover } from './SessionPopover.tsx';
import './handover.css';

export type HandoverChange = { type: 'handover'; text?: string; harness?: Harness } | { type: 'cancel_handover' } | { type: 'next_model' };
export type Handover = {
  now?: Session['handover']; said?: number; bytes?: number; own: boolean; timers: string[]; choice?: HarnessChoice;
  start: () => void; cancel: () => void; write: (own: boolean) => void; keep: (text: string) => void; confirm: (text: string, harness?: Harness) => Promise<void>;
};

const steps = [['waiting', '等手上的事做完'], ['writing', '写交接说明'], ['moving', '换到新会话']] as const;

const messages = (count: number) => `${count.toLocaleString('en-US')} 条消息`;
function sentence({ now: { over, step, byUser, failed } = {}, said = 0, bytes = 0 }: Handover): string {
  if (step) return over ? `满 ${'messages' in over ? messages(over.messages) : formatBytes(over.megabytes * 1024 ** 2)}，${byUser ? '' : '自动'}换到新会话。` : '正在换到新会话。';
  if (failed !== undefined) return `没交接成：${failed}。`;
  return `${over && 'messages' in over ? `已有 ${messages(said)}` : `记录已有 ${formatBytes(bytes)}`}，建议换到新会话接着聊。`;
}

export function HandoverSteps({ step, since }: { step: (typeof steps)[number][0]; since?: number }) {
  const clock = useNow(1_000, step === 'writing');
  const at = steps.findIndex(([name]) => name === step);
  return <ol>{steps.map(([name, words], n) => <li key={name} data-state={n < at ? 'done' : n === at ? 'now' : undefined} aria-current={n === at ? 'step' : undefined}>
    <i aria-hidden="true" /><span>{words}</span>{name === 'writing' && step === name && since && <small>{formatDuration(clock - since)}</small>}</li>)}</ol>;
}

export function HandoverPopover({ handover, onGone }: { handover: Handover; onGone: () => void }) {
  const { now, timers, start, cancel, write } = handover;
  if (!now) return null;
  const { step, since } = now, failed = now.failed !== undefined, label = step ? '交接中' : '交接';
  return <SessionPopover label={label} buttonClassName="session-plain session-handover-chip" popoverClassName="session-context-detail session-handover-pop"
    maxWidth={280} buttonProps={{ 'data-step': step }} buttonContent={step ? <><i aria-hidden="true" />{label}</> : label} onGone={onGone}>
    {({ close }) => <div role="dialog" aria-label="交接给新会话">
      <p>{sentence(handover)}</p>
      {step && <HandoverSteps step={step} since={since} />}
      {!step && !failed && timers.length > 0 && <p className="session-handover-timers">{timers.length} 个定时任务会停，由新会话重建。</p>}
      <div className="session-handover-foot">{step ? <Button size="small" disabled={step === 'moving'} onClick={cancel}>取消交接</Button> : <>
        {failed ? <Button size="small" onClick={() => { close(); write(true); }}>自己写说明</Button> : <Button size="small" onClick={close}>以后再说</Button>}
        <Button kind="primary" size="small" onClick={start}>{failed ? '再试一次' : '交接'}</Button></>}</div>
    </div>}
  </SessionPopover>;
}

export function HandoverDialog({ handover: { timers, choice, write, keep, confirm } }: {
  handover: Pick<Handover, 'timers' | 'choice' | 'write' | 'confirm'> & Partial<Pick<Handover, 'keep'>>;
}) {
  const [text, setText] = useState('');
  const [harness, setHarness] = useState(choice?.current);
  const handing = useAction();
  const other = harness !== choice?.current ? harness : undefined;
  const left = useRef(''), unanswered = useRef('');
  left.current = handing.busy || text === unanswered.current ? '' : text;
  useEffect(() => () => { if (left.current.trim()) keep?.(left.current); }, []);
  const close = () => { left.current = ''; write(false); };
  const send = () => confirm(text, other).catch(failure => {
    if (outcomeUnknown(failure)) unanswered.current = text;
    throw failure;
  });
  return <Dialog title="交接给新会话" size="large" onClose={() => { if (!handing.busy) close(); }}
    onSubmit={() => void handing.run(send)}
    footer={<><Button size="small" disabled={handing.busy} onClick={close}>取消</Button>
      <Button kind="primary" size="small" type="submit" busy={handing.busy} disabled={!text.trim()}>交接</Button></>}>
    {handing.error && <ErrorDetail>{handing.error}</ErrorDetail>}
    <Field label="交接说明" hint="新会话先读这份说明，再接着做。名字、权限和智能体都沿用；这个会话会归档，写给它的信转给新会话。">
      <textarea rows={14} value={text} onChange={event => setText(event.target.value)} />
    </Field>
    {choice && <Field label="接手的用" hint={other && `模型和 Effort 用 ${harnessLabel(other)} 的默认。`}>
      <select value={harness} onChange={event => setHarness(event.target.value as Harness)}>
        {choice.options.map(({ id, blocked }) => <option key={id} value={id} disabled={Boolean(blocked) && id !== choice.current}>
          {harnessLabel(id)}{id === choice.current ? '（和现在一样）' : blocked && `（${blocked}）`}</option>)}
      </select></Field>}
    {timers.length > 0 && <div className="session-handover-timers">这个会话的 {timers.length} 个定时任务会停掉：
      <ul>{timers.map((timer, at) => <li key={at} title={timer}>{timer}</li>)}</ul></div>}
  </Dialog>;
}
