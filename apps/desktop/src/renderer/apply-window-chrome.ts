import type { PageBridge } from '@polyforge/ui/kit/browser';
import { appThemeSource } from '@polyforge/ui/kit/theme';
import type { ThemeChoice } from '@polyforge/ui/kit/theme';

type Bridge = Partial<PageBridge>;
const bridge = () => (window as Window & { polyforgeClient?: Bridge }).polyforgeClient;

/**
 * Marks <html data-titlebar="inset"> and gives the traffic lights' width as --titlebar-inset (0 while the window is
 * full screen, where macOS hides them), so the toolbar row can move the window and leave room for them (app-shell.css).
 * Full screen also marks <html data-fullscreen>: with no lights the brand centres in its whole block. <html data-glass>
 * has the sidebar drawn see-through (rail-glass.css), where the app can put the system's material under the page.
 * Without them (a phone app, a browser, the Linux app) the page is unchanged.
 */
export function applyWindowChrome(root = document.documentElement) {
  const chrome = bridge()?.windowChrome;
  if (!chrome) return;
  const inset = (fullScreen: boolean) => {
    root.style.setProperty('--titlebar-inset', fullScreen ? '0px' : `${chrome.trafficLights.width}px`);
    root.toggleAttribute('data-fullscreen', fullScreen);
  };
  root.dataset.titlebar = chrome.titleBar;
  inset(chrome.fullScreen);
  chrome.onFullScreenChange(inset);
  root.dataset.glass = '';
  chrome.glassRail();
}

/**
 * So its native theme and the colour around the page (the Mac window, Android's system bars) match. The app knows
 * schemes only: 雾青 goes as light, with its canvas.
 */
export function setAppThemeSource(choice: ThemeChoice) {
  const set = bridge()?.setThemeSource;
  const [theme, canvas] = appThemeSource(choice);
  if (typeof set === 'function') set(theme, canvas);
}
