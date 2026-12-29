import { useState } from 'react';
import { harnessLabel } from '@polyforge/contract';
import type { Harness } from '@polyforge/contract';
import { Button, Dialog, ErrorDetail, Field, toast, useAction } from '../kit/ui/index.ts';
import type { HarnessChoice } from '../models/model-controls.tsx';

export type Handover = {
  why?: string; step?: 'writing' | 'written' | 'failed'; written?: string; full: boolean; note?: string; timers: string[]; choice?: HarnessChoice;
  start: () => void; edit: (note?: string) => void; confirm: (text: string, harness?: Harness) => Promise<void>;
};

export function HandoverButton({ handover: { why, start }, label = '交接给新会话', className = 'session-link', onStart }: {
  handover: Handover; label?: string; className?: string; onStart?: () => void;
}) {
  return <button type="button" className={className} title={why} aria-disabled={why ? true : undefined}
    onClick={() => { if (why) { toast(why); return; } onStart?.(); start(); }}>{label}</button>;
}

export function HandoverNotice({ handover }: { handover: Handover }) {
  const { step, written, full, edit } = handover;
  if (step === 'writing') return <p className="session-notice session-handover" role="status">正在写交接说明，写好了在这里给你看。</p>;
  if (step === 'written') return <div className="session-notice session-notice-action session-handover" role="status">交接说明写好了，看过再交接。
    <button type="button" className="session-link" onClick={() => edit(written)}>看交接说明</button></div>;
  if (step === 'failed') return <div className="session-notice session-notice-action session-handover" role="status">交接说明没写出来。
    <HandoverButton handover={handover} label="再写一次" />
    <button type="button" className="session-link" onClick={() => edit('')}>自己写</button></div>;
  return full && <div className="session-notice session-notice-action" role="status">上下文快满了，再聊下去会忘掉前面的事。
    <HandoverButton handover={handover} /></div>;
}

export function HandoverDialog({ handover: { note = '', timers, choice, edit, confirm } }: { handover: Handover }) {
  const [text, setText] = useState(note);
  const [harness, setHarness] = useState(choice?.current);
  const handing = useAction();
  const other = harness !== choice?.current ? harness : undefined;
  return <Dialog title="交接给新会话" size="large" onClose={() => { if (!handing.busy) edit(undefined); }}
    onSubmit={() => void handing.run(() => confirm(text, other))}
    footer={<><Button size="small" disabled={handing.busy} onClick={() => edit(undefined)}>取消</Button>
      <Button kind="primary" size="small" type="submit" busy={handing.busy} disabled={!text.trim()}>交接</Button></>}>
    {handing.error && <ErrorDetail>{handing.error}</ErrorDetail>}
    <Field label="交接说明（可以改）" hint="新会话先读这份说明，再接着做。名字、权限和智能体都沿用；这个会话会归档，写给它的信转给新会话。">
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
