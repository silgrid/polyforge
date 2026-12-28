import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import { ConfirmDialog } from './Dialog.tsx';
import { failureDetail } from '../action.ts';
import { ErrorDetail } from './ErrorDetail.tsx';
import { toast } from './toast.tsx';

type Said<T> = { title: string; confirmLabel: string; result?: string; failed?: string; done?: (subject: T) => void };

export function useConfirmAction<T = true>() {
  const [subject, setSubject] = useState<T>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ message: string; detail: string }>();
  const shown = useRef<T>(undefined);
  const running = useRef(false);
  useEffect(() => () => { shown.current = undefined; }, []);
  function ask(next: T) {
    shown.current = next;
    setFailure(undefined);
    setSubject(next);
  }
  function cancel() {
    shown.current = undefined;
    setFailure(undefined);
    setSubject(undefined);
  }
  async function confirm(work: (subject: T) => unknown, said: Said<T>) {
    const current = subject;
    if (current === undefined || running.current) return false;
    running.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      await work(current);
    } catch (caught) {
      const message = errorText(caught);
      if (shown.current === current) setFailure({ message, detail: failureDetail(caught) });
      else toast(`${said.failed ?? `${said.title.replace(/[？?]$/, '')}未完成`}：${message}`, { tone: 'error', durationMs: 8000 });
      return false;
    } finally {
      running.current = false;
      setBusy(false);
    }
    const open = shown.current === current;
    if (open) cancel();
    const told = said.result ?? (open ? '' : `已${said.confirmLabel}。`);
    if (told) toast(told);
    if (open) said.done?.(current);
    return true;
  }
  return { subject, busy, failure, ask, cancel, confirm };
}
export type ConfirmActionState<T> = ReturnType<typeof useConfirmAction<T>>;

export function ConfirmActionDialog<T>({ action, title, points = [], body, more, confirmLabel, danger = true, onConfirm, done, result }: {
  action: ConfirmActionState<T>; title: string; points?: readonly ReactNode[]; body?: ReactNode; more?: ReactNode; confirmLabel: string;
  danger?: boolean; onConfirm: (subject: T) => unknown; done?: (subject: T) => void; result?: string;
}) {
  if (action.subject === undefined) return null;
  return <ConfirmDialog title={title} danger={danger} busy={action.busy} confirmLabel={action.busy ? `正在${confirmLabel}…` : confirmLabel}
    onCancel={action.cancel} onConfirm={() => void action.confirm(onConfirm, { title, confirmLabel, result, done })}
    message={<div className="desktop-confirm">
      {points.length === 1 ? <p>{points[0]}</p> : points.length > 1 &&
        <ul className="desktop-confirm-points">{points.map((point, index) => <li key={index}>{point}</li>)}</ul>}
      {body}
      {more}
      {action.failure && <ErrorDetail className="desktop-confirm-error" detail={action.failure.detail}>{action.failure.message}</ErrorDetail>}
    </div>} />;
}
