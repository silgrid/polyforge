// The Android app's shell around this page (plan-android §2.2–§2.4): detection, the back button's overlay stack and
// the soft keyboard. A Mac app and a browser are detected as no shell; the stack and the keyboard inset then stay idle.
import { useEffect, useRef } from 'react';
import type { ClientAppBridge } from '../shared/client-app-bridge.ts';

/**
 * Appended to the WebView's user agent by the Android app (`settings.userAgentString += " PolyforgeAndroid/<version>"`):
 * the fallback when the bridge did not arrive (a WebView without document-start scripts).
 */
export const androidUserAgentToken = 'PolyforgeAndroid/';

type Bridge = Partial<ClientAppBridge>;
const bridge = () => (window as Window & { polyforgeClient?: Bridge }).polyforgeClient;

/** The bridge says so; only a page without a bridge platform looks at the user agent. */
export function isAndroidShell(app: Bridge | undefined, userAgent: string) {
  if (app?.platform !== undefined) return app.platform === 'android';
  return userAgent.includes(androidUserAgentToken);
}

let android = false;
/** Whether this page runs in the Android app; fixed once installMobileShell ran. */
export const androidShell = () => android;

// ---- The back button's overlay stack ----

/**
 * What a back press closes, top first after the page's modal dialogs, popovers and menus (found in the DOM): the
 * navigation drawer (drawn over everything else), the right panel, a detail's 「返回列表」 (`[data-back-action]`, found in the DOM), a data page
 * (工单, 记忆) back to the conversations, and an open conversation back to the session list.
 */
export type BackRank = 'drawer' | 'panel' | 'detail' | 'page' | 'session';
const ranks: readonly BackRank[] = ['drawer', 'panel', 'detail', 'page', 'session'];
/** `close` returns false when it did not close anything after all; the next layer is tried then. */
export type BackLayer = { rank: BackRank; close: () => boolean | void };

const layers: BackLayer[] = [];

/** Adds a layer; the returned function removes it. Within one rank the layer added last closes first. */
export function registerBackLayer(rank: BackRank, close: () => boolean | void) {
  const layer = { rank, close };
  layers.push(layer);
  return () => {
    const at = layers.indexOf(layer);
    if (at >= 0) layers.splice(at, 1);
  };
}

/** The layers in the order a back press tries them. */
export function backOrder(list: readonly BackLayer[]) {
  return list.map((layer, at) => ({ layer, at }))
    .sort((a, b) => ranks.indexOf(a.layer.rank) - ranks.indexOf(b.layer.rank) || b.at - a.at)
    .map(({ layer }) => layer);
}

/** Tries `list` in back order up to `before` (exclusive); true once one closed something. */
export function closeLayers(list: readonly BackLayer[], from: BackRank, before?: BackRank) {
  const low = ranks.indexOf(from);
  const high = before ? ranks.indexOf(before) : ranks.length;
  for (const layer of backOrder(list)) {
    const rank = ranks.indexOf(layer.rank);
    if (rank < low || rank >= high) continue;
    if (layer.close() !== false) return true;
  }
  return false;
}

/** A layer while `active`; `close` is read when the press comes, so it may change every render. */
export function useBackLayer(rank: BackRank, active: boolean, close: () => boolean | void) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => active ? registerBackLayer(rank, () => latest.current()) : undefined, [rank, active]);
}

const shown = (element: Element) => element.checkVisibility({ visibilityProperty: true });

/** The topmost modal <dialog>: a cancel the dialog keeps is its own close (ui/Dialog.tsx), else it closes. */
function closeDialog(doc: Document) {
  const top = [...doc.querySelectorAll('dialog')].filter(dialog => dialog.open && dialog.matches(':modal')).at(-1);
  if (!top) return false;
  if (top.dispatchEvent(new Event('cancel', { cancelable: true }))) top.close();
  return true;
}

function closePopover(doc: Document) {
  const top = [...doc.querySelectorAll<HTMLElement>('[popover]')].filter(element => element.matches(':popover-open')).at(-1);
  if (!top) return false;
  top.hidePopover();
  return true;
}

/** The top bar's and the sidebar's <details> menus, then a dropdown its trigger opened (CheckboxSelect, model picker). */
function closeMenu(doc: Document) {
  // Only menus: a <details> that folds content (a tool call, 详情) stays as it is.
  const menu = [...doc.querySelectorAll<HTMLDetailsElement>('details[open]:is(.shell-station-menu, .shell-group-menu, .pane-menu)')]
    .filter(shown).at(-1);
  if (menu) {
    menu.open = false;
    menu.querySelector<HTMLElement>(':scope > summary')?.focus({ preventScroll: true });
    return true;
  }
  const trigger = [...doc.querySelectorAll<HTMLElement>('[aria-haspopup][aria-expanded="true"]:not(summary)')].filter(shown).at(-1);
  if (trigger) {
    trigger.click();
    return true;
  }
  // An in-page detail shown as a dialog (a background task's detail): its own close button.
  const detail = [...doc.querySelectorAll<HTMLElement>('[role="dialog"]:not(dialog):not([popover])')].filter(shown).at(-1);
  const close = detail?.querySelector<HTMLElement>('button[aria-label^="关闭"]');
  if (close) {
    close.click();
    return true;
  }
  return false;
}

/** A visible 「返回列表」 of a list → detail page (work items, memory), the last one in the page. */
function closeDetail(doc: Document) {
  const back = [...doc.querySelectorAll<HTMLElement>('[data-back-action]')].filter(shown).at(-1);
  if (!back) return false;
  back.click();
  return true;
}

/** Back within this origin's own history (the Navigation API lists same-origin entries only). */
function historyBack(win: Window) {
  const navigation = (win as Window & { navigation?: { canGoBack?: boolean } }).navigation;
  if (!navigation?.canGoBack) return false;
  win.history.back();
  return true;
}

/**
 * One back press, as Esc would close things: dialog → popover → menu → drawer → right panel → detail → page →
 * conversation → this origin's history. False: nothing left, the app goes on (its host list or the background).
 */
export function handleBack(doc: Document = document, win: Window = window) {
  return closeDialog(doc) || closePopover(doc) || closeMenu(doc)
    || closeLayers(layers, 'drawer', 'detail') || closeDetail(doc) || closeLayers(layers, 'page')
    || historyBack(win);
}

// ---- The soft keyboard ----

/**
 * How much of the layout viewport the soft keyboard covers. Zero where the app or the browser shrinks the page for it
 * (the Android app pads the WebView by the IME inset; Chrome with interactive-widget=resizes-content); small changes
 * (a browser's address bar) are no keyboard.
 */
export function keyboardInset(layoutHeight: number, viewport: { height: number; offsetTop: number } | null | undefined) {
  if (!viewport) return 0;
  const inset = Math.round(layoutHeight - viewport.height - viewport.offsetTop);
  return inset >= 120 ? inset : 0;
}

const typing = (element: Element | null): element is HTMLElement =>
  element instanceof HTMLElement && element.matches('textarea, input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"]), [contenteditable="true"]');

/** Keeps the focused field (the composer) above the keyboard: --pf-keyboard-inset for app-shell.css, then scrolls it in. */
function watchKeyboard(win: Window, root: HTMLElement) {
  const viewport = win.visualViewport;
  let last = -1;
  // Only a touch screen has a soft keyboard: a desktop window's resize or focus moves nothing.
  const touch = win.matchMedia('(pointer: coarse)');
  const reveal = () => {
    const active = win.document.activeElement;
    if (touch.matches && typing(active)) active.scrollIntoView({ block: 'nearest' });
  };
  const update = () => {
    const inset = keyboardInset(win.innerHeight, viewport);
    if (inset !== last) {
      last = inset;
      root.style.setProperty('--pf-keyboard-inset', `${inset}px`);
    }
    // The page has its new size by the next frame.
    win.requestAnimationFrame(reveal);
  };
  viewport?.addEventListener('resize', update);
  win.addEventListener('resize', update);
  // The keyboard opens after the focus; the resize above reveals the field then, this covers a keyboard already open.
  win.document.addEventListener('focusin', event => { if (touch.matches && typing(event.target as Element)) win.setTimeout(reveal, 300); });
  update();
}

/**
 * Once at start: marks <html data-shell="android"> in the Android app, hands its back button to handleBack, and
 * watches the soft keyboard. Without the app nothing changes but the keyboard inset, which stays 0 on a desktop.
 */
export function installMobileShell(win: Window = window) {
  const root = win.document.documentElement;
  const app = bridge();
  android = isAndroidShell(app, win.navigator.userAgent);
  if (android) root.dataset.shell = 'android';
  if (typeof app?.onBack === 'function') app.onBack(() => handleBack(win.document, win));
  watchKeyboard(win, root);
}
