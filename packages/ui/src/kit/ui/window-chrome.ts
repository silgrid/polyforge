import type { PageBridge } from '../page-bridge.ts';
import { appThemeSource } from './theme.ts';
import type { ThemeChoice } from './theme.ts';

type Bridge = Partial<PageBridge>;
const bridge = () => (window as Window & { polyforgeClient?: Bridge }).polyforgeClient;

/**
 * The Mac app's inset title bar (window.polyforgeClient.windowChrome): marks <html data-titlebar="inset"> and gives
 * the traffic lights' width as --titlebar-inset (0 while the window is full screen, where macOS hides them), so the
 * toolbar row can move the window and leave room for them (app-shell.css). Full screen also marks <html data-fullscreen>:
 * with no lights the brand centres in its whole block. An app that can put the system's material under the page
 * (glassRail) is asked to, and <html data-glass> has the sidebar drawn see-through (rail-glass.css). Without them — an
 * older app, a browser — the page is unchanged.
 */
export function applyWindowChrome(root = document.documentElement) {
  const chrome = bridge()?.windowChrome;
  const width = chrome?.trafficLights?.width;
  if (chrome?.titleBar !== 'inset' || typeof width !== 'number' || !Number.isFinite(width) || width < 0 || width > 240) return;
  const inset = (fullScreen: boolean) => {
    root.style.setProperty('--titlebar-inset', fullScreen ? '0px' : `${Math.round(width)}px`);
    root.toggleAttribute('data-fullscreen', fullScreen);
  };
  root.dataset.titlebar = 'inset';
  inset(chrome.fullScreen === true);
  if (typeof chrome.onFullScreenChange === 'function') chrome.onFullScreenChange(fullScreen => inset(fullScreen === true));
  if (typeof chrome.glassRail === 'function') {
    root.dataset.glass = '';
    chrome.glassRail();
  }
}

/**
 * Tells the client app the page's theme choice, so its native theme and the colour around the page (the Mac window,
 * Android's system bars) match; a browser has no app. The app knows schemes only: 雾青 goes as light, with its canvas.
 */
export function setAppThemeSource(choice: ThemeChoice) {
  const set = bridge()?.setThemeSource;
  const [theme, canvas] = appThemeSource(choice);
  if (typeof set === 'function') set(theme, canvas);
}
