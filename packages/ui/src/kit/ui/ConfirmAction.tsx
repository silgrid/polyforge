import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '@polyforge/contract';
import { ConfirmDialog } from './Dialog.tsx';
import { failureDetail } from '../action.ts';
import { ErrorDetail } from './ErrorDetail.tsx';
import { toast } from './toast.tsx';

/* An action that asks first, the one way on every page. A failure stays in the dialog in one sentence, the host's
   words under 「详情」. Cancel, Esc and × close the dialog also while it works: the action goes on, and a toast says
   how it ended. */

/** For the toast once the dialog is gone. `result` '': the caller tells a success itself. */
type Said<T> = { title: string; confirmLabel: string; result?: string; failed?: string; done?: (subject: T) => void };

/** `T`: what the dialog asks about (a device, a version …); `true` for an action about nothing in particular. */
export function useConfirmAction<T = true>() {
  const [subject, setSubject] = useState<T>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ message: string; detail: string }>();
  // Undefined once the dialog closed or its page went: an action that ends then tells in a toast.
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
  /** One at a time; true once it succeeded. */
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

/**
 * `points`: at most three, each ≤25 字 (what is lost, whether it comes back); `body`: a message of its own shape instead
 * of or under them; `more`: what they leave out (a command, a path), folded by the caller. `done`: after it succeeded
 * with the dialog still open (which then closes); `result`: the toast once it succeeded (the object it acted on may be
 * gone from the page); without one, a success is told only when the dialog had been closed meanwhile.
 */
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
