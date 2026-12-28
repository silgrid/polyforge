// Closing and quitting the Mac app. Foreground mode: the red button, ⌘W and ⌘Q are one quit, which waits for this Mac's
// host to stop. Background mode: the red button and ⌘W only close the window and the app stays in the menu bar. A remote
// host is never stopped, its page only closes. Pure: index.ts gives it the app, the host and the window.
import type { QuitView } from '../launcher/bridge.ts';

export type HostMode = 'foreground' | 'background';
export type CloseAction = 'quit' | 'hide';

export function closeAction(mode: HostMode): CloseAction {
  switch (mode) {
    case 'foreground': return 'quit';
    case 'background': return 'hide';
  }
}

/** Past this the box offers 「强制退出」; the quit still waits for the host. */
export const QUIT_PATIENCE_MS = 30_000;
const TICK_MS = 1_000;

type Cancelable = { preventDefault(): void };

export type QuitFlowDeps = {
    /** 'background' while this Mac's host runs. */
  mode(): HostMode;
    /**
     * The app stops taking requests. `keep`: the host may stay running. `stop` is undefined when nothing is to stop;
     * `remote`: a remote host's page was open (it only disconnects).
     */
  begin(keep: boolean): { stop: Promise<void> | undefined; remote: boolean };
    /** The window's 'close' is not prevented. */
  hide(): void;
    /** The first call puts the box in the window in place of the host pages, which close. */
  show(view: QuitView): void;
    /** Once the host has stopped, or a failed stop is closed again. */
  quit(): void;
    /** 「强制退出」, without waiting for the stop. */
  exit(): void;
  clock?: { now(): number; every(ms: number, tick: () => void): () => void };
};

const systemClock = {
  now: () => Date.now(),
  every(ms: number, tick: () => void) {
    const timer = setInterval(tick, ms);
    return () => clearInterval(timer);
  },
};

/** After `failed` nothing is left to wait for: closing or quitting again quits. */
export function quitFlow(deps: QuitFlowDeps) {
  const clock = deps.clock ?? systemClock;
  let phase: 'idle' | 'stopping' | 'slow' | 'failed' | 'done' = 'idle';
  let stopTicking = () => {};
    /** stopAndQuit asked for this quit: the host stops whatever the mode. */
  let stopping = false;
  const waiting = () => phase === 'stopping' || phase === 'slow';

  function start(event: Cancelable) {
    const { stop, remote } = deps.begin(!stopping && deps.mode() === 'background');
    if (!stop) {
      phase = 'done';
      return;
    }
    event.preventDefault();
    phase = 'stopping';
    const started = clock.now();
    deps.show({ phase, seconds: 0, remote });
    stopTicking = clock.every(TICK_MS, () => {
      if (!waiting()) return;
      const elapsed = clock.now() - started;
      if (elapsed >= QUIT_PATIENCE_MS) phase = 'slow';
      deps.show({ phase: phase as 'stopping' | 'slow', seconds: Math.floor(elapsed / 1_000), remote });
    });
    stop.then(() => {
      stopTicking();
      if (!waiting()) return;
      phase = 'done';
      deps.quit();
    }, (error: unknown) => {
      stopTicking();
      if (!waiting()) return;
      phase = 'failed';
      deps.show({ phase, reason: (error instanceof Error && error.message) || '无法停止本机。', remote });
    });
  }

  return {
    get quitting() { return phase !== 'idle'; },
        /** Every way out ends here: ⌘Q, the menus' 退出, the Dock's, a system logout, and closeWindow's quit. */
    beforeQuit(event: Cancelable) {
      if (phase === 'idle') start(event);
      else if (waiting()) event.preventDefault();
      else if (phase === 'failed') phase = 'done';
    },
    closeWindow(event: Cancelable) {
      // The quit itself closes the window.
      if (phase === 'done') return;
      if (phase === 'idle' && closeAction(deps.mode()) === 'hide') {
        deps.hide();
        return;
      }
      event.preventDefault();
      if (waiting()) return;
      deps.quit();
    },
        /** The quit that stops this Mac's host in either mode. */
    stopAndQuit() {
      if (waiting()) return;
      stopping = true;
      deps.quit();
    },
    forceQuit() {
      if (phase !== 'slow' && phase !== 'failed') return;
      stopTicking();
      phase = 'done';
      deps.exit();
    },
  };
}
