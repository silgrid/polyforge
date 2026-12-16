import { errorText } from '@polyforge/contract';

/** A running action shows its caller's "what is happening" sentence only once it passes this delay. */
export const ACTION_SLOW_MS = 300;

export type ActionRunOptions = {
  /** Identifies the button/action for `active`/`isBusy` and `ActionFeedback at`; default ''. */
  key?: string;
  /** Shown beside the button once the action has run longer than ACTION_SLOW_MS. */
  slow?: string;
  /** The caller reports its own failures: a rejection is caught but not recorded in `error`. */
  handled?: boolean;
};

export type ActionSnapshot = {
  busy: boolean;
  active: string;
  slow: string;
  error: string;
  failed: string;
};

export type ActionStore = {
  getSnapshot(): ActionSnapshot;
  subscribe(listener: () => void): () => void;
  /** Runs one action at a time; a second call while one runs is ignored and returns undefined. */
  run<T>(work: () => Promise<T> | T, options?: ActionRunOptions | string): Promise<T | undefined>;
  clearError(): void;
  dispose(): void;
};

const idle: ActionSnapshot = { busy: false, active: '', slow: '', error: '', failed: '' };

/** The one async-action state machine shared by the React hook and non-React pages (the launcher). */
export function createAction(): ActionStore {
  let snapshot: ActionSnapshot = idle;
  const listeners = new Set<() => void>();
  let running = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function publish(next: ActionSnapshot) {
    snapshot = next;
    for (const listener of [...listeners]) listener();
  }

  async function run<T>(work: () => Promise<T> | T, options?: ActionRunOptions | string): Promise<T | undefined> {
    if (running || disposed) return undefined;
    const resolved = typeof options === 'string' ? { slow: options } : options ?? {};
    const key = resolved.key ?? '';
    const slow = resolved.slow?.trim() ?? '';
    running = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    publish({ busy: true, active: key, slow: '', error: '', failed: '' });
    if (slow) timer = setTimeout(() => {
      timer = undefined;
      if (!disposed && running && snapshot.busy && snapshot.active === key) publish({ ...snapshot, slow });
    }, ACTION_SLOW_MS);
    try {
      return await work();
    } catch (caught) {
      if (!resolved.handled && !disposed) publish({ ...snapshot, error: errorText(caught), failed: key });
      return undefined;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      running = false;
      if (!disposed) publish({ busy: false, active: '', slow: '', error: snapshot.error, failed: snapshot.failed });
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    run,
    clearError() {
      if (snapshot.error || snapshot.failed) publish({ ...snapshot, error: '', failed: '' });
    },
    dispose() {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      listeners.clear();
    },
  };
}
