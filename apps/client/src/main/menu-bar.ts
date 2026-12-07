// The menu bar's item while this Mac's host runs in the background mode (app-quit.ts): the host's state, 「打开 Polyforge」,
// 「停止本机并退出」 and 「退出 Polyforge（本机继续运行）」. The state is the app's own (LocalWorkstation); while the host runs
// a check every MENU_BAR_CHECK_MS, and on wake, asks Kiri whether its container still runs — it only reads: what the
// app does with the host stays the host's own state. Pure: index.ts gives it Electron's Tray and the host.
import type { MenuItemConstructorOptions } from 'electron';
import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';

const copy = WORKSTATION_COPY.menuBar;

/** The host's state on the menu's first line: LocalWorkstation's phase, or what the check found of a running host. */
export type MenuBarPhase = keyof typeof copy.state;
export const MENU_BAR_CHECK_MS = 30_000;

export type MenuBarActions = { open(): void; stopAndQuit(): void; quit(): void };

export function menuBarItems(phase: MenuBarPhase, actions: MenuBarActions): MenuItemConstructorOptions[] {
  return [
    { label: copy.state[phase], enabled: false },
    { label: copy.open, click: () => actions.open() },
    { type: 'separator' },
    { label: copy.stopAndQuit, click: () => actions.stopAndQuit() },
    { label: copy.quit, click: () => actions.quit() },
  ];
}

/**
 * The item's 16 pt template image at `scale` as a BGRA bitmap (premultiplied; nativeImage.createFromBitmap): a ring
 * around a dot, black with alpha, which macOS tints for the menu bar. Drawn here so the package needs no image file.
 */
export function menuBarIcon(scale: number): { width: number; height: number; bitmap: Buffer } {
  const size = 16 * scale;
  const bitmap = Buffer.alloc(size * size * 4);
  const centre = 8;
  const inRing = (d: number) => d <= 7 && d >= 5.3;
  const samples = 4;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let covered = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const d = Math.hypot((x + (sx + 0.5) / samples) / scale - centre, (y + (sy + 0.5) / samples) / scale - centre);
          if (inRing(d) || d <= 2.4) covered++;
        }
      }
      bitmap[(y * size + x) * 4 + 3] = Math.round(covered / (samples * samples) * 255);
    }
  }
  return { width: size, height: size, bitmap };
}

/** What menuBar needs of Electron's Tray. */
export type MenuBarTray = {
  setMenu(items: MenuItemConstructorOptions[]): void;
  setToolTip(text: string): void;
  destroy(): void;
};

export type MenuBarDeps = MenuBarActions & {
  createTray(): MenuBarTray;
  /** LocalWorkstation's own state of the host. */
  phase(): MenuBarPhase;
  /** Whether Kiri says the host's container runs; undefined when Kiri does not answer. */
  probe(): Promise<boolean | undefined>;
  every?(ms: number, tick: () => void): () => void;
};

const systemEvery = (ms: number, tick: () => void) => {
  const timer = setInterval(tick, ms);
  return () => clearInterval(timer);
};

export function menuBar(deps: MenuBarDeps) {
  const every = deps.every ?? systemEvery;
  let tray: MenuBarTray | undefined;
  let stopChecks = () => {};
  /** What the last check found of a running host; cleared when the host's own state changes. */
  let found: MenuBarPhase | undefined;
  let shown: MenuBarPhase | undefined;

  function render() {
    if (!tray) return;
    const own = deps.phase();
    if (own !== 'running') found = undefined;
    const phase = found ?? own;
    if (phase === shown) return;
    shown = phase;
    tray.setMenu(menuBarItems(phase, deps));
    tray.setToolTip(`Polyforge · ${copy.state[phase]}`);
  }

  function check() {
    const current = tray;
    if (!current || deps.phase() !== 'running') return render();
    void deps.probe().then(running => {
      if (tray !== current) return;
      found = running === true ? undefined : running === false ? 'stopped' : 'unreachable';
      render();
    });
  }

  return {
    /** Shows the item while `show` (the host runs in the background mode), else removes it; re-reads the state. */
    sync(show: boolean) {
      if (!show) {
        stopChecks();
        stopChecks = () => {};
        tray?.destroy();
        tray = found = shown = undefined;
        return;
      }
      if (tray) return render();
      tray = deps.createTray();
      stopChecks = every(MENU_BAR_CHECK_MS, check);
      render();
      check();
    },
    /** The Mac woke: the VM slept with it, so the container is checked at once. */
    wake() { check(); },
  };
}
