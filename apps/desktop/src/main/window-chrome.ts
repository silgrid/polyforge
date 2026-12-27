// How the client draws its window. The main process uses it for the BaseWindow's options and the workstation preload
// for window.polyforgeClient.windowChrome / setThemeSource, so both agree by construction. The sandboxed preload
// bundles this module: keep it free of Electron runtime imports.
import type { BaseWindowConstructorOptions, IpcRenderer } from 'electron';
import type { WindowChrome } from '@polyforge/ui/kit/browser';
import type { ClientAppBridge } from '../shared/client-app-bridge.ts';

/** The client's window shows this title; neither a page's document.title nor the workstation URL replaces it. */
export const WINDOW_TITLE = 'Polyforge';
/**
 * Height of the row the traffic lights sit in on macOS: the top of the workstation page's brand block, where its mark and
 * name centre (renderer app-shell.css --shell-lights-height), and the launcher page's top strip (launcher style.css). The
 * workstation's toolbar row beside it is 42 (--shell-toolbar-height): with the sidebar folded away the lights sit there,
 * 3px below its centre.
 */
export const TRAFFIC_LIGHT_ROW_HEIGHT = 48;
// AppKit's standard window buttons: 14 x 16 frames, 6 apart (a 54 x 16 group).
const BUTTON = { width: 14, height: 16, gap: 6 };
// x keeps Electron's own hiddenInset inset (12); y centres the buttons in the brand row.
export const TRAFFIC_LIGHT_POSITION = { x: 12, y: (TRAFFIC_LIGHT_ROW_HEIGHT - BUTTON.height) / 2 };
// The page's --canvas token in each theme, so a dark start, a reload or a resize never shows a white window. On macOS a
// page with a glass sidebar shows the window's material there instead (host-stage.ts).
export const WINDOW_BACKGROUND = { light: '#f7f7f8', dark: '#1e1e20' };

/** Renderer → main, fire and forget: the page's theme choice. */
export const WINDOW_THEME_SOURCE = 'window-chrome:theme-source';
/** Renderer → main, synchronous: whether the sender's window is full screen now. */
export const WINDOW_FULL_SCREEN = 'window-chrome:full-screen';
/** Renderer → main, fire and forget: the page draws a glass sidebar. */
export const WINDOW_GLASS_RAIL = 'window-chrome:glass-rail';
/** Main → renderer, to every host page: the window entered (true) or left (false) full screen. */
export const WINDOW_FULL_SCREEN_CHANGED = 'window-chrome:full-screen-changed';

export type ThemeSource = Parameters<ClientAppBridge['setThemeSource']>[0];

export function isThemeSource(value: unknown): value is ThemeSource {
  return value === 'system' || value === 'light' || value === 'dark';
}

/** A page's canvas colour, setThemeSource's second argument: `#rrggbb` only. */
export function isWindowCanvas(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
}

/** The shown page's canvas (a palette it picked, such as 雾青), else the scheme's. */
export function windowBackground(dark: boolean, canvas?: string): string {
  return canvas ?? (dark ? WINDOW_BACKGROUND.dark : WINDOW_BACKGROUND.light);
}

/** The client window's inset title bar: macOS only; other platforms keep the system title bar and get none. */
export function windowChrome(platform: string): Pick<WindowChrome, 'titleBar' | 'trafficLights'> | undefined {
  if (platform !== 'darwin') return undefined;
  // Electron reserves the button group plus the x inset on each side (WindowButtonsProxy getButtonsContainerBounds).
  const width = 2 * TRAFFIC_LIGHT_POSITION.x + 3 * BUTTON.width + 2 * BUTTON.gap;
  return { titleBar: 'inset', trafficLights: { width } };
}

type ChromeOptions = Pick<BaseWindowConstructorOptions,
  'title' | 'backgroundColor' | 'titleBarStyle' | 'trafficLightPosition' | 'vibrancy' | 'visualEffectState'>;

/**
 * The client's one window, which shows the launcher page or a workstation page. On macOS its title bar is inset: the
 * workstation page's brand and toolbar rows (the preload's windowChrome) and the launcher page's top strip (style.css)
 * move the window and keep clear of the traffic lights, centred in the TRAFFIC_LIGHT_ROW_HEIGHT top of the brand block and
 * the launcher strip. Other platforms keep the system title bar.
 */
export function windowOptions(platform: string, dark: boolean, title: string = WINDOW_TITLE): ChromeOptions {
  const options: ChromeOptions = { title, backgroundColor: windowBackground(dark) };
  if (!windowChrome(platform)) return options;
  return {
    ...options, titleBarStyle: 'hiddenInset', trafficLightPosition: { ...TRAFFIC_LIGHT_POSITION },
    // Electron makes the window's surface see-through only when it is made with a material; host-stage.ts turns it off and
    // on from there. 'active': the same look while the window is in the background.
    vibrancy: 'under-window', visualEffectState: 'active',
  };
}

// Preload side. A contextBridge value is a copy, so fullScreen is the state at page load and changes arrive through
// onFullScreenChange.
type PreloadIpc = Pick<IpcRenderer, 'send' | 'sendSync' | 'on' | 'removeListener'>;

/** window.polyforgeClient.windowChrome: only where the window has the inset title bar (macOS). */
export function exposedWindowChrome(platform: string, ipc: PreloadIpc): WindowChrome | undefined {
  const chrome = windowChrome(platform);
  if (!chrome) return undefined;
  return {
    ...chrome,
    fullScreen: ipc.sendSync(WINDOW_FULL_SCREEN) === true,
    onFullScreenChange: listener => {
      const forward = (_event: unknown, fullScreen: unknown) => listener(fullScreen === true);
      ipc.on(WINDOW_FULL_SCREEN_CHANGED, forward);
      return () => { ipc.removeListener(WINDOW_FULL_SCREEN_CHANGED, forward); };
    },
    glassRail: () => { ipc.send(WINDOW_GLASS_RAIL); },
  };
}

/**
 * window.polyforgeClient.setThemeSource, on every platform; a canvas that is no `#rrggbb` colour goes as none. The main
 * process checks the sender and values again.
 */
export function themeSourceSetter(ipc: PreloadIpc): (theme: ThemeSource, canvas?: string) => void {
  return (theme, canvas) => {
    if (!isThemeSource(theme)) throw new TypeError("setThemeSource accepts only 'system', 'light' or 'dark'.");
    ipc.send(WINDOW_THEME_SOURCE, theme, isWindowCanvas(canvas) ? canvas : undefined);
  };
}
