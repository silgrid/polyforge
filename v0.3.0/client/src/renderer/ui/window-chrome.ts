import type { ClientAppBridge } from '../../shared/client-app-bridge.ts';

type Bridge = Partial<ClientAppBridge>;
const bridge = () => (window as Window & { polyforgeClient?: Bridge }).polyforgeClient;

/**
 * The Mac app's inset title bar (window.polyforgeClient.windowChrome): marks <html data-titlebar="inset"> and gives
 * the traffic lights' width as --titlebar-inset (0 while the window is full screen, where macOS hides them), so the
 * toolbar row can move the window and leave room for them (app-shell.css). Without it — an older app, a browser — the
 * page is unchanged.
 */
export function applyWindowChrome(root = document.documentElement) {
  const chrome = bridge()?.windowChrome;
  const width = chrome?.trafficLights?.width;
  if (chrome?.titleBar !== 'inset' || typeof width !== 'number' || !Number.isFinite(width) || width < 0 || width > 240) return;
  const inset = (fullScreen: boolean) => root.style.setProperty('--titlebar-inset', fullScreen ? '0px' : `${Math.round(width)}px`);
  root.dataset.titlebar = 'inset';
  inset(chrome.fullScreen === true);
  if (typeof chrome.onFullScreenChange === 'function') chrome.onFullScreenChange(fullScreen => inset(fullScreen === true));
}

/** Tells the client app the page's theme choice, so its window background and native theme match; a browser has no app. */
export function setAppThemeSource(theme: 'system' | 'light' | 'dark') {
  const set = bridge()?.setThemeSource;
  if (typeof set === 'function') set(theme);
}
