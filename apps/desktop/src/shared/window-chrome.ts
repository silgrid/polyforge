// The sandboxed preload bundles this module: no Electron runtime import.
import type { BaseWindowConstructorOptions, IpcRenderer } from 'electron';
import type { WindowChrome } from '@polyforge/ui/kit/browser';
import type { ClientAppBridge } from './client-app-bridge.ts';

export const WINDOW_TITLE = 'Polyforge';
/** Must equal --shell-lights-height (app-shell.css) and the launcher's top strip (launcher/style.css). */
export const TRAFFIC_LIGHT_ROW_HEIGHT = 48;
const BUTTON = { width: 14, height: 16, gap: 6 };
// x is Electron's own hiddenInset inset.
export const TRAFFIC_LIGHT_POSITION = { x: 12, y: (TRAFFIC_LIGHT_ROW_HEIGHT - BUTTON.height) / 2 };
// Must equal each theme's --canvas (tokens.css).
export const WINDOW_BACKGROUND = { light: '#f7f7f8', dark: '#1e1e20' };

export const WINDOW_THEME_SOURCE = 'window-chrome:theme-source';
export const WINDOW_FULL_SCREEN = 'window-chrome:full-screen';
export const WINDOW_GLASS_RAIL = 'window-chrome:glass-rail';
export const WINDOW_FULL_SCREEN_CHANGED = 'window-chrome:full-screen-changed';

export type ThemeSource = Parameters<ClientAppBridge['setThemeSource']>[0];

export function isThemeSource(value: unknown): value is ThemeSource {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function isWindowCanvas(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
}

export function windowBackground(dark: boolean, canvas?: string): string {
  return canvas ?? (dark ? WINDOW_BACKGROUND.dark : WINDOW_BACKGROUND.light);
}

export function windowChrome(platform: string): Pick<WindowChrome, 'titleBar' | 'trafficLights'> | undefined {
  if (platform !== 'darwin') return undefined;
  // Electron reserves the button group plus the x inset on each side (WindowButtonsProxy getButtonsContainerBounds).
  const width = 2 * TRAFFIC_LIGHT_POSITION.x + 3 * BUTTON.width + 2 * BUTTON.gap;
  return { titleBar: 'inset', trafficLights: { width } };
}

type ChromeOptions = Pick<BaseWindowConstructorOptions,
  'title' | 'backgroundColor' | 'titleBarStyle' | 'trafficLightPosition' | 'vibrancy' | 'visualEffectState'>;

export function windowOptions(platform: string, dark: boolean, title: string = WINDOW_TITLE): ChromeOptions {
  const options: ChromeOptions = { title, backgroundColor: windowBackground(dark) };
  if (!windowChrome(platform)) return options;
  return {
    ...options, titleBarStyle: 'hiddenInset', trafficLightPosition: { ...TRAFFIC_LIGHT_POSITION },
    // Electron makes the surface see-through only when the window is made with a material.
    vibrancy: 'under-window', visualEffectState: 'active',
  };
}

type PreloadIpc = Pick<IpcRenderer, 'send' | 'sendSync' | 'on' | 'removeListener'>;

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

export function themeSourceSetter(ipc: PreloadIpc): (theme: ThemeSource, canvas?: string) => void {
  return (theme, canvas) => {
    if (!isThemeSource(theme)) throw new TypeError("setThemeSource accepts only 'system', 'light' or 'dark'.");
    ipc.send(WINDOW_THEME_SOURCE, theme, isWindowCanvas(canvas) ? canvas : undefined);
  };
}
