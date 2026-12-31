import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { PageBridge } from './page-bridge.ts';

type Bridge = Partial<PageBridge>;
const bridge = () => (window as Window & { polyforgeClient?: Bridge }).polyforgeClient;

let platform: PageBridge['platform'];
export const phoneShell = () => platform;

const phoneLayout = '(max-width: 700px) and (pointer: coarse)';

export const onPhone = (win: Window = window) => platform !== undefined || win.matchMedia(phoneLayout).matches;

function watchPhone(change: () => void, win: Window = window) {
  const media = win.matchMedia(phoneLayout);
  media.addEventListener('change', change);
  return () => media.removeEventListener('change', change);
}

export const usePhone = () => useSyncExternalStore(watchPhone, () => onPhone(), () => false);

export const desktopOnlyText = '请在电脑或平板上操作。';

export type BackRank = 'drawer' | 'terminal' | 'panel-level' | 'panel' | 'detail' | 'page' | 'session';
const ranks: readonly BackRank[] = ['drawer', 'terminal', 'panel-level', 'panel', 'detail', 'page', 'session'];
export type BackLayer = { rank: BackRank; close: () => boolean | void };

const layers: BackLayer[] = [];

export function registerBackLayer(rank: BackRank, close: () => boolean | void) {
  const layer = { rank, close };
  layers.push(layer);
  return () => {
    const at = layers.indexOf(layer);
    if (at >= 0) layers.splice(at, 1);
  };
}

export function backOrder(list: readonly BackLayer[]) {
  return list.map((layer, at) => ({ layer, at }))
    .sort((a, b) => ranks.indexOf(a.layer.rank) - ranks.indexOf(b.layer.rank) || b.at - a.at)
    .map(({ layer }) => layer);
}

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

export function useBackLayer(rank: BackRank, active: boolean, close: () => boolean | void) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => active ? registerBackLayer(rank, () => latest.current()) : undefined, [rank, active]);
}

const shown = (element: Element) => element.checkVisibility({ visibilityProperty: true });

function closeDialog(doc: Document) {
  const top = [...doc.querySelectorAll('dialog')].filter(dialog => dialog.open && dialog.matches(':modal')).at(-1);
  if (!top || top.querySelector('[popover]:not(.desktop-toast):popover-open')) return false;
  if (top.dispatchEvent(new Event('cancel', { cancelable: true }))) top.close();
  return true;
}

function closePopover(doc: Document) {
  const open = [...doc.querySelectorAll<HTMLElement>('[popover]:not(.desktop-toast)')].filter(element => element.matches(':popover-open'));
  const back = open.flatMap(element => [...element.querySelectorAll<HTMLElement>('[data-back-action]')]).filter(shown).at(-1);
  if (back) {
    back.click();
    return true;
  }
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

function closeDetailsMenu(doc: Document) {
  const menu = [...doc.querySelectorAll<HTMLDetailsElement>('details[open]:is(.shell-station-menu, .shell-group-menu, .pane-menu)')]
    .filter(shown).at(-1);
  if (!menu) return false;
  menu.open = false;
  menu.querySelector<HTMLElement>(':scope > summary')?.focus({ preventScroll: true });
  return true;
}

function closeMenu(doc: Document) {
  const trigger = [...doc.querySelectorAll<HTMLElement>('[aria-haspopup][aria-expanded="true"]:not(summary)')].filter(shown).at(-1);
  if (trigger) {
    trigger.click();
    return true;
  }
  const detail = [...doc.querySelectorAll<HTMLElement>('[role="dialog"]:not(dialog):not([popover])')].filter(shown).at(-1);
  const close = detail?.querySelector<HTMLElement>('button[aria-label^="关闭"]');
  if (close) {
    close.click();
    return true;
  }
  return false;
}

function closeDetail(doc: Document) {
  const back = [...doc.querySelectorAll<HTMLElement>('[data-back-action]')].filter(shown).at(-1);
  if (!back) return false;
  back.click();
  return true;
}

function historyBack(win: Window) {
  const navigation = (win as Window & { navigation?: { canGoBack?: boolean } }).navigation;
  if (!navigation?.canGoBack) return false;
  win.history.back();
  return true;
}

export function handleBack(doc: Document = document, win: Window = window) {
  return closeDialog(doc) || closeDetailsMenu(doc) || closePopover(doc) || closeMenu(doc)
    || closeLayers(layers, 'drawer', 'detail') || closeDetail(doc) || closeLayers(layers, 'page')
    || historyBack(win);
}

/** Zero where the browser shrinks the page itself; WebKit's pan to the focused field (offsetTop) leaves less to lift. */
export function keyboardInset(layoutHeight: number, viewport: { height: number; offsetTop: number } | null | undefined) {
  if (!viewport) return 0;
  const inset = Math.round(layoutHeight - viewport.height - viewport.offsetTop);
  return inset >= 120 ? inset : 0;
}

export const takesTyping = (element: Element | null): element is HTMLElement =>
  element instanceof HTMLElement && element.matches('textarea, input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"]), [contenteditable="true"]');

/** Also 300 ms after its focus: a keyboard already open reports nothing then. */
function watchField(win: Window) {
  const touch = win.matchMedia('(pointer: coarse)');
  const reveal = () => {
    const active = win.document.activeElement;
    if (touch.matches && takesTyping(active)) active.scrollIntoView({ block: 'nearest' });
  };
  win.document.addEventListener('focusin', event => { if (touch.matches && takesTyping(event.target as Element)) win.setTimeout(reveal, 300); });
  return reveal;
}

function watchKeyboard(win: Window, root: HTMLElement) {
  const viewport = win.visualViewport;
  const reveal = watchField(win);
  let last = -1;
  let settled: number | undefined;
  const update = () => {
    const inset = keyboardInset(win.innerHeight, viewport);
    if (inset !== last) {
      last = inset;
      root.style.setProperty('--pf-keyboard-inset', `${inset}px`);
    }
    win.clearTimeout(settled);
    settled = win.setTimeout(reveal, 120);
  };
  viewport?.addEventListener('resize', update);
  win.addEventListener('resize', update);
  update();
}

const slideMotion = 'translate 285ms cubic-bezier(0.2, 0, 0, 1)';
const moved = (part: Element) => parseFloat(getComputedStyle(part).translate.split(' ')[1] ?? '0');

// Laid out once: at the taller size before a closing slide, in the last frame of an opening one, so neither end jumps.
// The height goes on two elements: a variable on the root would restyle every message, so dialogs get it after the slide.
// A moved scroller is painted from end to end: move the list inside it.
function slideKeyboard(app: Bridge, win: Window, root: HTMLElement) {
  const reveal = watchField(win);
  let bar = 0;
  let laid = 0;
  let block: HTMLElement | null = null;
  let telling: number | undefined;
  let turn = 0;
  const shell = () => root.querySelector<HTMLElement>('.app-shell');

  const lay = (height: number) => {
    laid = height;
    shell()!.style.paddingBottom = `${height || bar}px`;
    block!.style.setProperty('--pf-slide-bar', `${height ? 0 : bar}px`);
  };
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
    const next = takesTyping(active) ? active.closest<HTMLElement>('[data-keyboard-slide]') : block;
    const mine = ++turn;
    win.clearTimeout(telling);
    if (next !== block) {
      stop();
      tell();
    }
    block = next;
    const part = block?.querySelector<HTMLElement>('[data-slide="list"]');
    if (!block || !part || !shown(part)) {
      stop();
      laid = height;
      tell();
      settle();
      telling = win.setTimeout(settle, 300);
      return;
    }
    const list = part.firstElementChild!;
    const foot = block.querySelector<HTMLElement>('[data-slide="input"]')!;
    if (height < laid) {
      const bottom = foot.getBoundingClientRect().bottom, top = list.scrollTop;
      lay(height);
      const scrolled = list.scrollTop - top, lowered = foot.getBoundingClientRect().bottom - bottom;
      move('none', `0 ${moved(part) + scrolled}px`, `0 ${moved(foot) - lowered}px`);
      block.getBoundingClientRect();
    }
    const rise = height === laid ? 0 : height - (laid || bar + parseFloat(getComputedStyle(block).paddingBottom));
    let scroll = 0;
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
      if (mine !== turn) return;
      stop();
      laid = height;
      tell();
    });
  });
}

export function installMobileShell(win: Window = window) {
  const root = win.document.documentElement;
  const app = bridge();
  platform = app?.platform;
  if (platform) root.dataset.shell = platform;
  const markPhone = () => root.toggleAttribute('data-handheld', onPhone(win));
  markPhone();
  watchPhone(markPhone, win);
  if (typeof app?.onBack === 'function') app.onBack(() => handleBack(win.document, win));
  if (app?.onKeyboard) {
    slideKeyboard(app, win, root);
    return;
  }
  if (typeof app?.onBottomInset === 'function') {
    app.onBottomInset(px => root.style.setProperty('--pf-app-inset-bottom', `${Number.isFinite(px) && px > 0 ? Math.round(px) : 0}px`));
  }
  watchKeyboard(win, root);
}
