// How the client draws its windows. The main process uses it for BrowserWindow options and the workstation preload
// for window.polyforgeClient.windowChrome / setThemeSource, so both agree by construction. The sandboxed preload
// bundles this module: keep it free of Electron runtime imports.
import type { BrowserWindowConstructorOptions, IpcRenderer } from 'electron';
import type { ClientAppBridge, WindowChrome } from '../shared/client-app-bridge.ts';

/** Every client window shows this title; neither the page's document.title nor the workstation URL replaces it. */
export const WINDOW_TITLE = 'Polyforge';
/** Height of the workstation page's toolbar row and the launcher page's top strip, which the traffic lights share on macOS. */
export const TOOLBAR_HEIGHT = 44;
// AppKit's standard window buttons: 14 x 16 frames, 6 apart (a 54 x 16 group).
const BUTTON = { width: 14, height: 16, gap: 6 };
// x keeps Electron's own hiddenInset inset (12); y centres the buttons in the toolbar row.
export const TRAFFIC_LIGHT_POSITION = { x: 12, y: (TOOLBAR_HEIGHT - BUTTON.height) / 2 };
// The page's --canvas token in each theme, so a dark start, a reload or a resize never shows a white window.
export const WINDOW_BACKGROUND = { light: '#f7f7f8', dark: '#1e1e20' };

/** Renderer → main, fire and forget: the page's theme choice. */
export const WINDOW_THEME_SOURCE = 'window-chrome:theme-source';
/** Renderer → main, synchronous: whether the sender's window is full screen now. */
export const WINDOW_FULL_SCREEN = 'window-chrome:full-screen';
/** Main → renderer: the workstation window entered (true) or left (false) full screen. */
export const WINDOW_FULL_SCREEN_CHANGED = 'window-chrome:full-screen-changed';

export type ThemeSource = Parameters<NonNullable<ClientAppBridge['setThemeSource']>>[0];

export function isThemeSource(value: unknown): value is ThemeSource {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function windowBackground(dark: boolean): string {
  return dark ? WINDOW_BACKGROUND.dark : WINDOW_BACKGROUND.light;
}

/** The client windows' inset title bar: macOS only; other platforms keep the system title bar and get none. */
export function windowChrome(platform: string): Pick<WindowChrome, 'titleBar' | 'trafficLights'> | undefined {
  if (platform !== 'darwin') return undefined;
  // Electron reserves the button group plus the x inset on each side (WindowButtonsProxy getButtonsContainerBounds).
  const width = 2 * TRAFFIC_LIGHT_POSITION.x + 3 * BUTTON.width + 2 * BUTTON.gap;
  return { titleBar: 'inset', trafficLights: { width } };
}

type ChromeOptions = Pick<BrowserWindowConstructorOptions, 'title' | 'backgroundColor' | 'titleBarStyle' | 'trafficLightPosition'>;

/**
 * Both client windows, the launcher and the workstation, draw the same title bar. On macOS it is inset: the workstation
 * page's toolbar row (the preload's windowChrome) and the launcher page's top strip (style.css), both TOOLBAR_HEIGHT,
 * move the window and keep clear of the traffic lights. Other platforms keep the system title bar.
 */
export function windowOptions(platform: string, dark: boolean): ChromeOptions {
  const options: ChromeOptions = { title: WINDOW_TITLE, backgroundColor: windowBackground(dark) };
  if (!windowChrome(platform)) return options;
  return { ...options, titleBarStyle: 'hiddenInset', trafficLightPosition: { ...TRAFFIC_LIGHT_POSITION } };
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
  };
}

/** window.polyforgeClient.setThemeSource, on every platform. The main process checks the sender and value again. */
export function themeSourceSetter(ipc: PreloadIpc): (theme: ThemeSource) => void {
  return theme => {
    if (!isThemeSource(theme)) throw new TypeError("setThemeSource accepts only 'system', 'light' or 'dark'.");
    ipc.send(WINDOW_THEME_SOURCE, theme);
  };
}
