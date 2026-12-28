import { clientApp } from './client-workstations.ts';
import type { Theme } from '@polyforge/ui/kit/theme';

export function standalone(win: Window = window): boolean {
  return (win.navigator as Navigator & { standalone?: boolean }).standalone === true ||
    win.matchMedia('(display-mode: standalone)').matches || win.matchMedia('(display-mode: fullscreen)').matches;
}

export function appleMobile(userAgent: string, touchPoints = 0): boolean {
  return /\b(iPhone|iPad|iPod)\b/.test(userAgent) || (/\bMacintosh\b/.test(userAgent) && touchPoints > 1);
}

export const inAppShell = () => clientApp() !== undefined;

/** At most 64 characters (devices.ts). */
export function browserDeviceName(userAgent: string, touchPoints = 0, installed = false): string {
  const device = /\biPad\b/.test(userAgent) || (/\bMacintosh\b/.test(userAgent) && touchPoints > 1) ? 'iPad'
    : /\biPhone\b/.test(userAgent) ? 'iPhone' : /\biPod\b/.test(userAgent) ? 'iPod'
      : /\bAndroid\b/.test(userAgent) ? 'Android' : /\bMacintosh\b/.test(userAgent) ? 'Mac'
        : /\bWindows\b/.test(userAgent) ? 'Windows' : /\b(CrOS)\b/.test(userAgent) ? 'ChromeOS'
          : /\bLinux\b/.test(userAgent) ? 'Linux' : '设备';
  const browser = /\bEdg(?:A|iOS)?\//.test(userAgent) ? 'Edge' : /\bSamsungBrowser\//.test(userAgent) ? 'Samsung Internet'
    : /\b(?:OPR|OPT)\//.test(userAgent) ? 'Opera' : /\b(?:Firefox|FxiOS)\//.test(userAgent) ? 'Firefox'
      : /\b(?:Chrome|CriOS)\//.test(userAgent) ? 'Chrome' : /\bSafari\//.test(userAgent) ? 'Safari' : '浏览器';
  return [device, installed ? '主屏幕' : browser].join(' · ').slice(0, 64);
}

export function registerAppWorker(win: Window = window): void {
  if (inAppShell() || !win.isSecureContext || !('serviceWorker' in win.navigator)) return;
  const scope = win.location.pathname.match(/^\/app\//)?.[0];
  if (!scope) return;
  void win.navigator.serviceWorker.register(`${scope}sw.js`, { scope }).catch(() => undefined);
}

type InstallPrompt = Event & { prompt(): Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> };
let deferred: InstallPrompt | undefined;
const waiting = new Set<() => void>();

export function captureInstallPrompt(win: Window = window): void {
  win.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    deferred = event as InstallPrompt;
    for (const listener of waiting) listener();
  });
  win.addEventListener('appinstalled', () => {
    deferred = undefined;
    for (const listener of waiting) listener();
  });
}
export const installPromptReady = () => deferred !== undefined;
export function onInstallPrompt(listener: () => void) {
  waiting.add(listener);
  return () => { waiting.delete(listener); };
}
export async function promptInstall(): Promise<boolean> {
  const prompt = deferred;
  if (!prompt) return false;
  deferred = undefined;
  await prompt.prompt();
  const { outcome } = await prompt.userChoice;
  for (const listener of waiting) listener();
  return outcome === 'accepted';
}

const guideKey = 'polyforge-install-guide';
export function requestInstallGuide(): void {
  try { sessionStorage.setItem(guideKey, '1'); } catch {}
}
export function takeInstallGuide(): boolean {
  try {
    const asked = sessionStorage.getItem(guideKey) === '1';
    sessionStorage.removeItem(guideKey);
    return asked;
  } catch { return false; }
}

const themeColors: Readonly<Record<Theme, string>> = { light: '#ffffff', mist: '#f4f8f7', dark: '#1a1a1c' };

export function followThemeColor(doc: Document = document): void {
  const metas = [...doc.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')];
  if (!metas.length) return;
  const apply = () => {
    const theme = doc.documentElement.dataset.theme;
    for (const meta of metas) {
      const own = meta.media.includes('dark') ? themeColors.dark : themeColors.light;
      meta.content = theme && Object.hasOwn(themeColors, theme) ? themeColors[theme as Theme] : own;
    }
  };
  new MutationObserver(apply).observe(doc.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  apply();
}
