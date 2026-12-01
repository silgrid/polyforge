// How a local workstation update reaches the page it updates. The main process sends the update's steps and its outcome
// to the owned local workstation page; the preload exposes them on window.polyforgeLocalWorkstation. A Bundle update
// keeps the window and reloads the page, an image switch opens a new window: either way the outcome reaches the page
// that loads next, so it can show it. The sandboxed preload bundles this module: keep it free of Electron runtime
// imports.
import type { IpcRenderer } from 'electron';
import type { LocalUpdateEvents, LocalUpdatePhase, LocalUpdateResult } from '../shared/local-workstation-bridge.ts';

/** Main → page: the update's current step. */
export const LOCAL_UPDATE_PHASE = 'local-workstation:update-phase';
/** Main → page: the update's outcome. It ends every update, a cancelled one included. */
export const LOCAL_UPDATE_RESULT = 'local-workstation:update-result';
/** Page → main, synchronous, once per page load: the outcome of the update that reloaded or reopened this page. */
export const LOCAL_UPDATE_PENDING = 'local-workstation:update-pending';

export type UpdateResult =
  | { status: 'switched' | 'rolled-back'; kind: 'bundle' | 'image'; message: string }
  | { status: 'unchanged' | 'failed' | 'recovery-required' | 'cancelled'; message: string };

/** The page's view of how the main process finishes an update. */
export type UpdateFinish =
  /** Keep the window: show the outcome on the current page. */
  | { action: 'notify'; result: LocalUpdateResult }
  /** A Bundle switched or rolled back inside the same container (same origin, port and password): sign in again once
   * the service answers, reload the page in place and hand it the outcome. */
  | { action: 'reload'; result: LocalUpdateResult }
  /** An image switch may change the container, its volumes and the session: open a new window, hand it the outcome. */
  | { action: 'reopen'; result: LocalUpdateResult }
  /** The outcome is unconfirmed: the launcher shows the recovery message. */
  | { action: 'recover'; message: string };

export function finishUpdate(result: UpdateResult): UpdateFinish {
  if (result.status === 'recovery-required') return { action: 'recover', message: result.message };
  const shown: LocalUpdateResult = { status: result.status, message: result.message };
  if (result.status !== 'switched' && result.status !== 'rolled-back') return { action: 'notify', result: shown };
  return { action: result.kind === 'bundle' ? 'reload' : 'reopen', result: shown };
}

/**
 * Calls `attempt` until it succeeds, `stop()` turns true (resolves undefined) or `timeoutMs` passes (rethrows the last
 * failure). The restarted workstation service answers its login only once it is ready.
 */
export async function retryUntil<T>(attempt: () => Promise<T>, stop: () => boolean,
  { timeoutMs = 30_000, intervalMs = 500, now = Date.now, wait = (ms: number) => new Promise<void>(done => setTimeout(done, ms)) } = {},
): Promise<T | undefined> {
  const deadline = now() + timeoutMs;
  for (;;) {
    if (stop()) return undefined;
    try { return await attempt(); }
    catch (error) {
      if (stop()) return undefined;
      if (now() + intervalMs > deadline) throw error;
    }
    await wait(intervalMs);
  }
}

type PreloadIpc = Pick<IpcRenderer, 'sendSync' | 'on' | 'removeListener'>;

/** window.polyforgeLocalWorkstation's update events, on the owned local workstation entry only. */
export function exposedLocalUpdates(ipc: PreloadIpc, defer: (run: () => void) => void = queueMicrotask): LocalUpdateEvents {
  const listeners = new Set<(result: LocalUpdateResult) => void>();
  let pending = (ipc.sendSync(LOCAL_UPDATE_PENDING) as LocalUpdateResult | null) ?? undefined;
  const flush = () => {
    if (!pending || !listeners.size) return;
    const result = pending;
    pending = undefined;
    for (const listener of [...listeners]) listener(result);
  };
  ipc.on(LOCAL_UPDATE_RESULT, (_event: unknown, result: LocalUpdateResult) => {
    pending = result;
    flush();
  });
  return {
    onUpdatePhase: listener => {
      const forward = (_event: unknown, phase: LocalUpdatePhase) => listener(phase);
      ipc.on(LOCAL_UPDATE_PHASE, forward);
      return () => { ipc.removeListener(LOCAL_UPDATE_PHASE, forward); };
    },
    onUpdateResult: listener => {
      listeners.add(listener);
      // Later, so a page that subscribes, unsubscribes and subscribes again in one task (React's StrictMode) gets it once.
      defer(flush);
      return () => { listeners.delete(listener); };
    },
  };
}
