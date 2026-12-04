// The host page as an installable web app (PWA lane, dev.27): an iPhone (the native app is paused) or any phone browser
// reaches the host's https ts.net address through the official Tailscale app, signs in by scanning the pairing QR code
// (PairLanding.tsx, a "web" device of devices.ts) and adds the page to its Home Screen (InstallGuide.tsx). This module:
// display-mode detection, the service worker's registration (the host serves /app/sw.js, workstation/service/
// app-worker.ts), Android Chrome's install prompt, the browser's name for the device list, and the status bar colour.
import type { ClientAppBridge } from '../shared/client-app-bridge.ts';
import { phoneShell } from './mobile-shell.ts';
import type { Theme } from './ui/theme.ts';

const bridge = () => (window as Window & { polyforgeClient?: Partial<ClientAppBridge> }).polyforgeClient;

/** The page runs as an installed web app: iOS's Home Screen web app (navigator.standalone) or display-mode standalone. */
export function standalone(win: Window = window): boolean {
  return (win.navigator as Navigator & { standalone?: boolean }).standalone === true ||
    win.matchMedia('(display-mode: standalone)').matches || win.matchMedia('(display-mode: fullscreen)').matches;
}

/** iPhone, iPod or iPad — iPadOS reports a Mac, told apart by its touch screen. */
export function appleMobile(userAgent: string, touchPoints = 0): boolean {
  return /\b(iPhone|iPad|iPod)\b/.test(userAgent) || (/\bMacintosh\b/.test(userAgent) && touchPoints > 1);
}

/** Any phone or tablet browser (the settings page and the install guide speak to it). */
export function phoneBrowser(userAgent: string, touchPoints = 0): boolean {
  return appleMobile(userAgent, touchPoints) || /\bAndroid\b/.test(userAgent);
}

/**
 * A Polyforge app around the page (the Mac app's bridge; the phone apps' bridge or user agent token, after
 * installMobileShell): never an installed web app, and it registers no worker.
 */
export const inAppShell = () => bridge() !== undefined || phoneShell() !== undefined;

/**
 * The device list's name for this browser, from its user agent: 「iPhone · Safari」, 「Android · Chrome」; a Home Screen
 * web app adds 「主屏幕」. At most 64 characters (devices.ts).
 */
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

/** Registers /app/sw.js on the host's own page (https, or http on loopback), in a browser only; a failure changes nothing. */
export function registerAppWorker(win: Window = window): void {
  if (inAppShell() || !win.isSecureContext || !('serviceWorker' in win.navigator)) return;
  const scope = win.location.pathname.match(/^\/app\//)?.[0];
  if (!scope) return; // The Playwright fixture serves the page at /; only the host serves the worker.
  void win.navigator.serviceWorker.register(`${scope}sw.js`, { scope }).catch(() => undefined);
}

// ---- Android Chrome's install prompt (beforeinstallprompt, Chromium only; iOS has none) ----

type InstallPrompt = Event & { prompt(): Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> };
let deferred: InstallPrompt | undefined;
const waiting = new Set<() => void>();

/** Keeps Chrome's install prompt for the guide's 「安装」 button; call once at start, before the event can fire. */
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
/** Shows Chrome's own install dialog; true once the user accepted. The prompt can be used once. */
export async function promptInstall(): Promise<boolean> {
  const prompt = deferred;
  if (!prompt) return false;
  deferred = undefined;
  await prompt.prompt();
  const { outcome } = await prompt.userChoice;
  for (const listener of waiting) listener();
  return outcome === 'accepted';
}

// ---- After pairing: the guide shows once on the page the pairing page opens ----

const guideKey = 'polyforge-install-guide';
export function requestInstallGuide(): void {
  try { sessionStorage.setItem(guideKey, '1'); } catch { /* storage off: no guide */ }
}
export function takeInstallGuide(): boolean {
  try {
    const asked = sessionStorage.getItem(guideKey) === '1';
    sessionStorage.removeItem(guideKey);
    return asked;
  } catch { return false; }
}

// ---- The status bar and Android's task colour follow the page's theme (index.html's theme-color metas) ----

// Each theme's --surface (style.css).
const themeColors: Readonly<Record<Theme, string>> = { light: '#ffffff', mist: '#f4f8f7', dark: '#1a1a1c' };

/**
 * index.html names the system's light and dark colours; once the page picks a theme of its own (<html data-theme>,
 * 设置 → 常规 → 外观) both follow it.
 */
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
