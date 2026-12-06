// Closing and quitting the Mac app (CLOSE-QUIT polyforge#332). The red button and ⌘W (the window's 'close') and ⌘Q
// (before-quit) are one quit: this Mac's host stops — kept, not removed (local-workstation.ts close()) — while the
// window shows 「正在保存本机现场…」 (the launcher's quit view), then the app quits. A remote host's page only closes: the
// host is never stopped. A stop past QUIT_PATIENCE_MS, or one that fails, offers 「强制退出」 with the reason. An image
// upgrade's question (remote-install.ts imageUpgradeQuitGate, the first before-quit listener) holds the quit until it is
// answered. Pure: index.ts gives it the app, the host and the window.
import type { QuitView } from '../launcher/bridge.ts';

/**
 * How the app runs its hosts. Only 'foreground' today: closing quits the app and stops this Mac's host. rc.2's
 * HOST-BACKGROUND (polyforge#331) adds 'background', in which closing only closes the window and the host runs on:
 * its case goes in closeAction, and closeWindow acts on it.
 */
export type HostMode = 'foreground';
export type CloseAction = 'quit';

export function closeAction(mode: HostMode): CloseAction {
  switch (mode) {
    case 'foreground': return 'quit';
  }
}

/** How long a stop runs before the box offers 「强制退出」 (it keeps waiting and quits once the host has stopped). */
export const QUIT_PATIENCE_MS = 30_000;
/** How long 「强制退出」 waits for cleanup before it exits anyway. */
const CLEANUP_MS = 2_000;
/** The box's 「已等待 N 秒」 counts in these steps. */
const TICK_MS = 1_000;

type Cancelable = { preventDefault(): void };

export type QuitFlowDeps = {
  mode(): HostMode;
  /** An image upgrade's question holds this quit (it prevented the event already). */
  held(): boolean;
  /**
   * The quit starts: the app stops taking requests and this Mac's host starts stopping. `stop` is that stop (undefined
   * when no local host runs), `remote` whether a remote host's page was open (it only disconnects).
   */
  begin(): { stop: Promise<void> | undefined; remote: boolean };
  /** The box's state; the first call puts the box in the window in place of the host pages, which close. */
  show(view: QuitView): void;
  /** app.quit(): the app's quit again, once the host has stopped or a failed stop is closed again. */
  quit(): void;
  /** app.exit(0): 「强制退出」, without waiting for the stop. */
  exit(): void;
  /**
   * What the normal quit's will-quit does and app.exit() skips (index.ts: the copied host key leaves the clipboard,
   * local-host-key.ts): run before exit, which waits for it at most CLEANUP_MS.
   */
  cleanup(): Promise<void>;
  clock?: { now(): number; every(ms: number, tick: () => void): () => void };
};

const systemClock = {
  now: () => Date.now(),
  every(ms: number, tick: () => void) {
    const timer = setInterval(tick, ms);
    return () => clearInterval(timer);
  },
};

/**
 * The quit's states: idle; stopping (the box counts); slow (past the patience: 「强制退出」 too); failed (the reason and
 * 「强制退出」; closing or quitting again quits, nothing is left to wait for); done (the quit goes through).
 */
export function quitFlow(deps: QuitFlowDeps) {
  const clock = deps.clock ?? systemClock;
  let phase: 'idle' | 'stopping' | 'slow' | 'failed' | 'done' = 'idle';
  let stopTicking = () => {};
  const waiting = () => phase === 'stopping' || phase === 'slow';

  function start(event: Cancelable) {
    const { stop, remote } = deps.begin();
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
    /** The app's before-quit (⌘Q, the menu's 退出, the Dock's, a system logout, and closeWindow's quit). */
    beforeQuit(event: Cancelable) {
      if (deps.held()) return;
      if (phase === 'idle') start(event);
      else if (waiting()) event.preventDefault();
      else if (phase === 'failed') phase = 'done';
    },
    /** The window's 'close' (the red button, ⌘W). */
    closeWindow(event: Cancelable) {
      // The quit itself closes the window.
      if (phase === 'done') return;
      event.preventDefault();
      // The box stays while the host stops.
      if (waiting()) return;
      // HOST-BACKGROUND (rc.2) adds its own action here: close the window, the host runs on.
      if (closeAction(deps.mode()) === 'quit') deps.quit();
    },
    /** The box's 「强制退出」: only once it is offered (a slow or failed stop); the cleanup first, then the exit. */
    forceQuit() {
      if (phase !== 'slow' && phase !== 'failed') return;
      stopTicking();
      phase = 'done';
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, CLEANUP_MS); });
      let cleaning: Promise<void>;
      try { cleaning = deps.cleanup().catch(() => {}); }
      catch { cleaning = Promise.resolve(); }
      void Promise.race([cleaning, limit])
        .finally(() => { clearTimeout(timer); deps.exit(); });
    },
  };
}
