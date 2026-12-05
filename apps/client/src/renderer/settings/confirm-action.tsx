import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '../../shared/contract.ts';
import { ConfirmDialog, ErrorDetail, toast, useClosed } from '../ui/index.ts';
import { failureDetail, LearnMore, useSettingsAction } from './ui.tsx';
import './confirm-action.css';
import './settings-aihub.css';

// Two shapes of one rule (dev.30 CU8 (c)), from the two lanes that wrote them at once (SETPAGE-AIHUB's ConfirmAction,
// SETPAGE-HOST's useConfirmAction/ConfirmActionDialog); they could become one.

/**
 * A confirm dialog that runs its action in place (dev.30 CU8 (c)): the dialog stays while the action runs, its confirm
 * key red; a refusal stays in the dialog under its points; closed meanwhile (×, Esc, 取消), the action goes on and a
 * toast says how it ended. `points`: at most three, each ≤25 字 (what is lost, whether it comes back); `more` folds what
 * they leave out (a command, a path). `done`: after the action succeeded with the dialog still open (it then closes);
 * `result`: the toast once it succeeded (the object it acted on may be gone from the page).
 */
export function ConfirmAction({ title, confirmLabel, points, more, work, onClose, done, result }: {
  title: string; confirmLabel: string; points: readonly ReactNode[]; more?: ReactNode;
  work: () => unknown | Promise<unknown>; onClose: () => void; done?: () => void; result?: string;
}) {
  const action = useSettingsAction();
  const closed = useClosed();
  return <ConfirmDialog title={title} danger busy={action.pending} confirmLabel={action.pending ? `正在${confirmLabel}…` : confirmLabel}
    onCancel={onClose} onConfirm={() => void action.run(async () => {
      try { await work(); } catch (failure) {
        if (!closed.current) throw failure;
        toast(`${title.replace(/[？?]$/, '')}未完成：${errorText(failure)}`, { tone: 'error' });
        return;
      }
      if (result || closed.current) toast(result ?? `已${confirmLabel}。`);
      if (!closed.current) { onClose(); done?.(); }
    })} message={<>
      <ul className="pf-settings-confirm">{points.map((point, index) => <li key={index}>{point}</li>)}</ul>
      {more}
      {action.error && <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail>}
    </>} />;
}

/** Whether a page's confirm dialog shows: `open` and `close` for its button and its ConfirmAction. */
export function useConfirm() {
  const [shown, setShown] = useState(false);
  return { shown, open: () => setShown(true), close: () => setShown(false) };
}

/*
 * A 设置 action that asks first (dev.30 CU8 (c), inventory §2.2 rule 3): the dialog says in at most three points what
 * goes and whether it comes back, longer detail under 「了解更多」; the confirm key runs the action while the dialog
 * stays, busy. A failure stays in the dialog in one sentence with the host's words under 「详情」; once the dialog has
 * been closed (cancel, Esc and × close it also while busy) the failure shows in a toast instead. A success closes it.
 */

/** `T`: what the dialog asks about (a device, a version …); `true` for an action about nothing in particular. */
export function useConfirmAction<T = true>() {
  const [subject, setSubject] = useState<T>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ message: string; detail: string }>();
  // The subject the dialog shows now: a failure arriving after it closed goes to a toast.
  const shown = useRef<T>(undefined);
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
  /** Runs `work` for the subject asked about; true once it succeeded. */
  async function confirm(work: (subject: T) => unknown) {
    const current = subject;
    if (current === undefined || busy) return false;
    setBusy(true);
    setFailure(undefined);
    try {
      await work(current);
      if (shown.current === current) cancel();
      return true;
    } catch (caught) {
      const message = errorText(caught);
      if (shown.current === current) setFailure({ message, detail: failureDetail(caught) });
      else toast(message, { tone: 'error', durationMs: 8000 });
      return false;
    } finally {
      setBusy(false);
    }
  }
  return { subject, busy, failure, ask, cancel, confirm };
}
export type ConfirmActionState<T> = ReturnType<typeof useConfirmAction<T>>;

/** The dialog of a useConfirmAction while it asks: `points` (≤3, ≤25 字 each), `more` under 「了解更多」. */
export function ConfirmActionDialog<T>({ action, title, points, more, confirmLabel, danger = true, onConfirm }: {
  action: ConfirmActionState<T>; title: ReactNode; points: readonly ReactNode[]; more?: ReactNode; confirmLabel: string; danger?: boolean;
  onConfirm: (subject: T) => unknown;
}) {
  if (action.subject === undefined) return null;
  return <ConfirmDialog title={title} danger={danger} busy={action.busy} confirmLabel={confirmLabel}
    onCancel={action.cancel} onConfirm={() => void action.confirm(onConfirm)}
    message={<div className="pf-settings-confirm">
      {points.map((point, index) => <p key={index}>{point}</p>)}
      {more && <LearnMore>{more}</LearnMore>}
      {action.failure && <ErrorDetail className="pf-settings-error" detail={action.failure.detail}>{action.failure.message}</ErrorDetail>}
    </div>} />;
}
