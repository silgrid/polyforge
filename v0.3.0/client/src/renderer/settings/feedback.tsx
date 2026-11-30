import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef } from 'react';
import { Button } from './ui.tsx';

export type SettingsFeedback = {
  /** Mirrors the latest confirmed change in the dialog footer's status line. */
  notify: (message: string) => void;
  /** Marks an unsaved draft and how its owner drops it; no draft clears the mark. The dialog asks before navigation discards it. */
  setDraft: (owner: string, draft?: { note: string; discard: () => void }) => void;
  /** Runs next at once, or after the operator agrees to discard the open drafts: every owner drops its draft first. */
  confirmLeave: (next: () => void) => void;
};

export const SettingsFeedbackContext = createContext<SettingsFeedback>({ notify() {}, setDraft() {}, confirmLeave: next => next() });

export function useSettingsFeedback() {
  return useContext(SettingsFeedbackContext);
}

/**
 * Registers a draft note while the caller has unsaved input, and clears it on unmount.
 * discard must drop that input (for example close its editor); the next edit registers a new draft.
 */
export function useSettingsDraft(note: string | undefined, discard: () => void) {
  const { setDraft } = useSettingsFeedback();
  const owner = useId();
  const latest = useRef(discard);
  useLayoutEffect(() => { latest.current = discard; });
  useEffect(() => setDraft(owner, note ? { note, discard: () => latest.current() } : undefined), [owner, note, setDraft]);
  useEffect(() => () => setDraft(owner), [owner, setDraft]);
}

export function DiscardDraftDialog({ onKeep, onDiscard }: { onKeep: () => void; onDiscard: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog ref={dialog} className="pf-settings-confirm" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); onKeep(); }}>
    <h3 id={titleId}>放弃连接草稿？</h3>
    <p>本次编辑的内容将被清除。</p>
    <div className="pf-settings-actions">
      <Button autoFocus onClick={onKeep}>继续编辑</Button>
      <Button kind="primary" onClick={onDiscard}>放弃并继续</Button>
    </div>
  </dialog>;
}
