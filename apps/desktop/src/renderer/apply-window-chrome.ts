import type { PageBridge } from '@polyforge/ui/kit/browser';
import { appThemeSource } from '@polyforge/ui/kit/theme';
import type { ThemeChoice } from '@polyforge/ui/kit/theme';

type Bridge = Partial<PageBridge>;
const bridge = () => (window as Window & { polyforgeClient?: Bridge }).polyforgeClient;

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

export function setAppThemeSource(choice: ThemeChoice) {
  const set = bridge()?.setThemeSource;
  const [theme, canvas] = appThemeSource(choice);
  if (typeof set === 'function') set(theme, canvas);
}
