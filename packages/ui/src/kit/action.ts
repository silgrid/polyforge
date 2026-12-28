import { errorText } from '@polyforge/contract';

/** A running action shows its caller's "what is happening" sentence only past this delay. */
export const ACTION_SLOW_MS = 300;

/** Empty without. */
export const failureDetail = (failure: unknown) =>
  failure instanceof Error && 'detail' in failure && typeof failure.detail === 'string' ? failure.detail : '';

export type ActionRunOptions = {
  /** For `active`/`isBusy` and `ActionFeedback at`; default ''. */
  key?: string;
  /** Shown beside the button past ACTION_SLOW_MS. */
  slow?: string;
  /** The caller reports its own failures: a rejection is caught but not recorded in `error`. */
  handled?: boolean;
  done?: string;
};

export type ActionSnapshot = {
  busy: boolean;
  active: string;
  slow: string;
  error: string;
  failed: string;
  detail?: string;
  done?: { key: string; text: string };
};

export type ActionStore = {
  getSnapshot(): ActionSnapshot;
  subscribe(listener: () => void): () => void;
  /** A second call while one runs is ignored and returns undefined. */
  run<T>(work: () => Promise<T> | T, options?: ActionRunOptions | string): Promise<T | undefined>;
  clearError(): void;
  dispose(): void;
};

const idle: ActionSnapshot = { busy: false, active: '', slow: '', error: '', failed: '' };

/** Shared by the React hook and non-React pages (the launcher). */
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
    let end: Partial<ActionSnapshot> = {};
    try {
      const result = await work();
      if (resolved.done) end = { done: { key, text: resolved.done } };
      return result;
    } catch (caught) {
      if (!resolved.handled) {
        const detail = failureDetail(caught);
        end = { error: errorText(caught), failed: key, ...(detail && { detail }) };
      }
      return undefined;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      running = false;
      if (!disposed) publish({ ...idle, ...end });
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
      const { detail: _, ...rest } = snapshot;
      if (rest.error || rest.failed) publish({ ...rest, error: '', failed: '' });
    },
    dispose() {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      listeners.clear();
    },
  };
}
