import { useEffect, useState, useSyncExternalStore } from 'react';
import { createAction, type ActionSnapshot, type ActionStore } from '../action.ts';

export type ActionState = ActionSnapshot & {
  run: ActionStore['run'];
  clearError: () => void;
  /** Whether the action named `key` is the one running; without a key, whether any action runs. */
  isBusy(key?: string): boolean;
};

/** The client's one async-action wrapper: immediate busy, slow text after ~300ms, failures kept until the next run. */
export function useAction(): ActionState {
  const [store] = useState(createAction);
  useEffect(() => () => store.dispose(), [store]);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return {
    ...snapshot,
    run: store.run,
    clearError: store.clearError,
    isBusy: (key?: string) => snapshot.busy && (key === undefined || snapshot.active === key),
  };
}

export type ActionFeedbackProps = {
  action: Pick<ActionSnapshot, 'active' | 'slow' | 'error' | 'failed'>;
  /** Only show the slow sentence/failure of this key; omitted shows whichever key it belongs to. */
  at?: string;
  className?: string;
};

/** The slow sentence and the kept failure shown beside the button that started the action. */
export function ActionFeedback({ action, at, className }: ActionFeedbackProps) {
  const slow = action.slow && (at === undefined || action.active === at) ? action.slow : '';
  const error = action.error && (at === undefined || action.failed === at) ? action.error : '';
  if (!slow && !error) return null;
  return <span className={className ? `desktop-action-feedback ${className}` : 'desktop-action-feedback'}>
    {slow && <span className="desktop-action-feedback-slow" role="status">{slow}</span>}
    {error && <span className="desktop-action-feedback-error" role="alert">{error}</span>}
  </span>;
}
