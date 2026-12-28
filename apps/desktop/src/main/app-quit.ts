import type { QuitView } from '../launcher/bridge.ts';

export type HostMode = 'foreground' | 'background';

export const QUIT_PATIENCE_MS = 30_000;
const TICK_MS = 1_000;

type Cancelable = { preventDefault(): void };

export type QuitFlowDeps = {
  mode(): HostMode;
  begin(): { stop: Promise<void> | undefined; remote: boolean };
  hide(): void;
  show(view: QuitView): void;
  quit(): void;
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
    beforeQuit(event: Cancelable) {
      if (phase === 'idle') start(event);
      else if (waiting()) event.preventDefault();
      else if (phase === 'failed') phase = 'done';
    },
    closeWindow(event: Cancelable) {
      if (phase === 'done') return;
      if (phase === 'idle' && deps.mode() === 'background') {
        deps.hide();
        return;
      }
      event.preventDefault();
      if (waiting()) return;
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
