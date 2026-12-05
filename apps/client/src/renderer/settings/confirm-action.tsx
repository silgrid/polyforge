import { useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from '../../shared/contract.ts';
import { ConfirmDialog, ErrorDetail, toast, useClosed } from '../ui/index.ts';
import { useSettingsAction } from './ui.tsx';
import './settings-aihub.css';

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
