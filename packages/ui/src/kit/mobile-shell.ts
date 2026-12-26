// The phone apps' shell around this page (plan-android §2.2–§2.4; the iPhone app, plan-ios §3, the same way): detection,
// the back gesture's overlay stack and the soft keyboard. A Mac app and a browser are detected as no shell; the stack and
// the keyboard inset then stay idle.
import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { PageBridge } from './page-bridge.ts';

/** The phone apps: both offer the same page (plan-android §4); only the keyboard differs (slideKeyboard, watchKeyboard). */
export type ShellPlatform = 'android' | 'ios';

/**
 * Appended to the WebView's user agent by each phone app — Android `settings.userAgentString += " PolyforgeAndroid/<v>"`,
 * iOS `applicationNameForUserAgent = "Mobile/15E148 PolyforgeIOS/<v>"` (V/ios/App/Sources/WebHost.swift): the fallback
 * when the bridge did not arrive (a WebView without document-start scripts).
 */
export const shellUserAgentTokens = { android: 'PolyforgeAndroid/', ios: 'PolyforgeIOS/' } as const satisfies Record<ShellPlatform, string>;

type Bridge = Partial<PageBridge>;
const bridge = () => (window as Window & { polyforgeClient?: Bridge }).polyforgeClient;

/** The bridge says which app; only a page without a bridge platform looks at the user agent. */
export function shellPlatform(app: Bridge | undefined, userAgent: string): ShellPlatform | undefined {
  const platforms = Object.keys(shellUserAgentTokens) as ShellPlatform[];
  if (app?.platform !== undefined) return platforms.find(platform => platform === app.platform);
  return platforms.find(platform => userAgent.includes(shellUserAgentTokens[platform]));
}

let platform: ShellPlatform | undefined;
/**
 * Which phone app this page runs in, undefined in a Mac app or a browser; fixed once installMobileShell ran. The host
 * menu lists the app's saved hosts (app-hosts.ts), and the side panel is chosen for the
 * visit only (App.tsx).
 */
export const phoneShell = () => platform;

// ---- A phone ----

/** The phone layout, as the stylesheets write it (jobs-pane.css, session-view.css …): a touch screen up to 700 px wide. */
const phoneLayout = '(max-width: 700px) and (pointer: coarse)';

/**
 * A phone: one of the phone apps, at any width (turned sideways too), or a browser at the phone layout. There Enter
 * only breaks the line in a message box, and its send button sends (owner 2026-12-05).
 */
export const onPhone = (win: Window = window) => platform !== undefined || win.matchMedia(phoneLayout).matches;

function watchPhone(change: () => void) {
  const media = window.matchMedia(phoneLayout);
  media.addEventListener('change', change);
  return () => media.removeEventListener('change', change);
}

/** onPhone for a render: it follows the window across the phone layout's width. */
export const usePhone = () => useSyncExternalStore(watchPhone, () => onPhone(), () => false);

/*
 * A phone keeps the main things (「移动端把主要的功能应用上就可以了」): sessions, the work
 * items and answering, team messages, hosts, memory, the terminal; files, 工作流 and AIHub (只看我的) read only. What
 * only a desktop has is not rendered on a phone at all — the drawer's workspace menu, the panes' split, a
 * file's editor, 「下次派发设置」, AIHub's ops view and its management, and 设置's desktop pages (settings/nav.tsx
 * desktopOnly) and rows. A link that still lands on one says this instead.
 */
export const desktopOnlyText = '请在电脑或平板上操作。';

// ---- The back gesture's overlay stack ----

/**
 * What a back press (Android's back button or gesture, the iPhone app's left-edge swipe) closes, top first after the page's modal dialogs, popovers and menus (found in the DOM): the
 * navigation drawer (drawn over everything else), a level inside the right panel (the files panel's editor back to the
 * file, the file back to the tree), the right panel, a detail's 「返回列表」 (`[data-back-action]`, found in the DOM), a data page
 * (工单, 记忆) back to the conversations, a 网页 tab a link opened back to that link's session, and an open conversation
 * back to the session list.
 */
export type BackRank = 'drawer' | 'panel-level' | 'panel' | 'detail' | 'page' | 'session';
const ranks: readonly BackRank[] = ['drawer', 'panel-level', 'panel', 'detail', 'page', 'session'];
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
  const open = [...doc.querySelectorAll<HTMLElement>('[popover]')].filter(element => element.matches(':popover-open'));
  // A background task's detail lies over the list it was opened from, which comes later in the page: its own close button.
  const detail = open.findLast(element => element.matches('[role="dialog"][popover="manual"]') && shown(element));
  const close = detail?.querySelector<HTMLElement>('button[aria-label^="关闭"]');
  if (close) {
    close.click();
    return true;
  }
  const top = open.at(-1);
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
  // An in-page detail shown as a dialog (a run's detail): its own close button.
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
 * One back press, as Esc would close things: dialog → popover → menu → drawer → a level in the right panel → right panel → detail → page →
 * conversation → this origin's history. False: nothing left, the app goes on (its host list or the background).
 */
export function handleBack(doc: Document = document, win: Window = window) {
  return closeDialog(doc) || closePopover(doc) || closeMenu(doc)
    || closeLayers(layers, 'drawer', 'detail') || closeDetail(doc) || closeLayers(layers, 'page')
    || historyBack(win);
}

// ---- The soft keyboard ----

/**
 * How much of the layout viewport the soft keyboard covers. Zero where the browser shrinks the page for it (Chrome with
 * interactive-widget=resizes-content), as an Android app from before onKeyboard does; small changes (a browser's
 * address bar) are no keyboard. A visual viewport panned down (`offsetTop`, WebKit's pan to the focused
 * field) leaves that much less to lift: the lifted content still ends at the keyboard's top edge as seen.
 */
export function keyboardInset(layoutHeight: number, viewport: { height: number; offsetTop: number } | null | undefined) {
  if (!viewport) return 0;
  const inset = Math.round(layoutHeight - viewport.height - viewport.offsetTop);
  return inset >= 120 ? inset : 0;
}

const typing = (element: Element | null): element is HTMLElement =>
  element instanceof HTMLElement && element.matches('textarea, input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"]), [contenteditable="true"]');

/** Scrolls the focused field in, also 300 ms after its focus: a keyboard already open reports nothing then. */
function watchField(win: Window) {
  // Only a touch screen has a soft keyboard: a desktop window's resize or focus moves nothing.
  const touch = win.matchMedia('(pointer: coarse)');
  const reveal = () => {
    const active = win.document.activeElement;
    if (touch.matches && typing(active)) active.scrollIntoView({ block: 'nearest' });
  };
  win.document.addEventListener('focusin', event => { if (touch.matches && typing(event.target as Element)) win.setTimeout(reveal, 300); });
  return reveal;
}

/**
 * Keeps the focused field (the composer) above the keyboard: --pf-keyboard-inset for app-shell.css, then, once the size
 * has stopped changing, scrolls it in.
 * In the iPhone app the keyboard always covers the page (WKWebView keeps its size; the home indicator's safe area lies
 * under the keyboard, app-shell.css takes the larger of the two) and WebKit pans the page up to the field: the page lifts
 * its content by the inset instead and scrolls the window back to the top, so the top bar stays in view.
 */
function watchKeyboard(win: Window, root: HTMLElement, ios: boolean) {
  const viewport = win.visualViewport;
  const reveal = watchField(win);
  let last = -1;
  let settled: number | undefined;
  const update = () => {
    const covered = viewport ? win.innerHeight - viewport.height : 0;
    // WebKit's pan hides the top bar: scroll back to the top; the scroll event then lifts the content by the whole cover.
    if (ios && covered >= 120 && (win.scrollY !== 0 || viewport!.offsetTop !== 0)) win.scrollTo(0, 0);
    const inset = keyboardInset(win.innerHeight, viewport);
    if (inset !== last) {
      last = inset;
      root.style.setProperty('--pf-keyboard-inset', `${inset}px`);
    }
    win.clearTimeout(settled);
    settled = win.setTimeout(reveal, 120);
  };
  viewport?.addEventListener('resize', update);
  // WebKit's pan to the focused field moves the visual viewport without resizing it.
  if (ios) viewport?.addEventListener('scroll', update);
  win.addEventListener('resize', update);
  update();
}

/** The keyboard's own motion on Android. */
const slideMotion = 'translate 285ms cubic-bezier(0.2, 0, 0, 1)';
/** How far a part is moved right now, midway too. */
const moved = (part: Element) => parseFloat(getComputedStyle(part).translate.split(' ')[1] ?? '0');

/**
 * The Android app's keyboard covers the page, and the app says its final height once, as it starts to move
 * (`onKeyboard`). What the field stands in slides along: a `data-keyboard-slide` block with one `data-slide="list"`
 * around its scrolling messages (moved itself, a scroller is painted from end to end), the other `data-slide` parts
 * going with the composer. The page is laid out once, at the taller size
 * of the two, before a closing slide and in the frame an opening one ends in, so no frame of the slide lays it out and
 * neither end jumps. That layout is written on the two elements it changes: a variable on the root restyles the whole
 * page, a long session's every message, so dialogs hear of the height there only once the slide is over. A field
 * elsewhere (设置, a dialog) is laid out at once and scrolled in.
 */
function slideKeyboard(app: Bridge, win: Window, root: HTMLElement) {
  const reveal = watchField(win);
  let bar = 0;
  /** The keyboard's height the page is laid out for. */
  let laid = 0;
  let block: HTMLElement | null = null;
  let telling: number | undefined;
  let turn = 0;
  const shell = () => root.querySelector<HTMLElement>('.app-shell');

  // The keyboard lies over the navigation bar: its strip goes in the same frame.
  const lay = (height: number) => {
    laid = height;
    shell()!.style.paddingBottom = `${height || bar}px`;
    block!.style.setProperty('--pf-slide-bar', `${height ? 0 : bar}px`);
  };
  /** The page's own variables say what is laid out, for everything else that reads them. */
  const tell = () => {
    root.style.setProperty('--pf-keyboard-inset', `${laid}px`);
    root.style.setProperty('--pf-app-inset-bottom', `${laid ? 0 : bar}px`);
    shell()?.style.removeProperty('padding-bottom');
    block?.style.removeProperty('--pf-slide-bar');
  };
  const move = (transition: string, list: string, rest: string) => {
    for (const part of block?.querySelectorAll<HTMLElement>('[data-slide]') ?? []) {
      part.style.transition = transition;
      part.style.translate = part.dataset.slide === 'list' ? list : rest;
    }
  };
  // Menus standing on a button that moved place themselves again.
  const settle = () => {
    win.dispatchEvent(new Event('resize'));
    reveal();
  };
  const stop = () => {
    move('', '', '');
    delete block?.dataset.sliding;
  };

  app.onBottomInset?.(px => {
    bar = px;
    tell();
  });
  app.onKeyboard!(height => {
    const active = win.document.activeElement;
    // Closing may come with the focus gone: the block that slid up then.
    const next = typing(active) ? active.closest<HTMLElement>('[data-keyboard-slide]') : block;
    const mine = ++turn;
    win.clearTimeout(telling);
    if (next !== block) {
      stop();
      tell();
    }
    block = next;
    const part = block?.querySelector<HTMLElement>('[data-slide="list"]');
    // Gone from the screen, or its chat is: 「← 消息列表」, a butler starting again.
    if (!block || !part || !shown(part)) {
      stop();
      laid = height;
      tell();
      settle();
      // A dialog is only now on its way to its new height (desktop-surfaces.css): the field in it again, once it is there.
      telling = win.setTimeout(settle, 300);
      return;
    }
    const list = part.firstElementChild!;
    const foot = block.querySelector<HTMLElement>('[data-slide="input"]')!;
    if (height < laid) {
      const bottom = foot.getBoundingClientRect().bottom, top = list.scrollTop;
      lay(height);
      // The taller list may have pulled its scroll back: both are held where they stood.
      const scrolled = list.scrollTop - top, lowered = foot.getBoundingClientRect().bottom - bottom;
      move('none', `0 ${moved(part) + scrolled}px`, `0 ${moved(foot) - lowered}px`);
      block.getBoundingClientRect();
    }
    const rise = height === laid ? 0 : height - (laid || bar + parseFloat(getComputedStyle(block).paddingBottom));
    let scroll = 0;
    // A list at its end stays there: up by what the shorter one will scroll, nothing while its messages still fit.
    if (rise && list.scrollHeight - list.scrollTop - list.clientHeight < 80) {
      list.scrollTop = list.scrollHeight;
      const end = list.lastElementChild!.getBoundingClientRect().bottom + parseFloat(getComputedStyle(list).paddingBottom);
      scroll = Math.max(0, rise + end - list.getBoundingClientRect().bottom);
    }
    block.dataset.sliding = '';
    move(slideMotion, `0 ${-scroll}px`, `0 ${-rise}px`);
    void Promise.all(foot.getAnimations().map(motion => motion.finished)).then(() => {
      const top = list.scrollTop + scroll;
      stop();
      lay(height);
      if (scroll) list.scrollTop = top;
      settle();
      telling = win.setTimeout(() => {
        tell();
        settle();
      }, 50);
    }, () => {
      // Turned round midway, the next slide has it; else the block went away (its panel was closed).
      if (mine !== turn) return;
      stop();
      laid = height;
      tell();
    });
  });
}

/**
 * Once at start: marks <html data-shell="android|ios"> in a phone app (app-shell.css hides there what phones do not
 * offer), hands its back gesture to handleBack, and watches the soft keyboard. Without an app nothing changes but the
 * keyboard inset, which stays 0 on a desktop.
 */
export function installMobileShell(win: Window = window) {
  const root = win.document.documentElement;
  const app = bridge();
  platform = shellPlatform(app, win.navigator.userAgent);
  if (platform) root.dataset.shell = platform;
  if (typeof app?.onBack === 'function') app.onBack(() => handleBack(win.document, win));
  if (app?.onKeyboard) {
    slideKeyboard(app, win, root);
    return;
  }
  // The navigation bar under the page is one more bottom safe area (--pf-safe-bottom, style.css).
  if (typeof app?.onBottomInset === 'function') {
    app.onBottomInset(px => root.style.setProperty('--pf-app-inset-bottom', `${Number.isFinite(px) && px > 0 ? Math.round(px) : 0}px`));
  }
  watchKeyboard(win, root, platform === 'ios');
}
