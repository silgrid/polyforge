import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, MouseEvent, RefObject } from 'react';
import type { Workspace } from '@polyforge/contract';

export const projectsIn = ({ bindings }: Workspace) =>
  bindings.flatMap(({ profile, projects }) => projects.map(name => ({ key: `${profile}/${name}`, name })));

export function roveFocus(event: KeyboardEvent, items: readonly HTMLElement[]) {
  const at = items.indexOf(document.activeElement as HTMLElement);
  const next = { ArrowDown: at + 1, ArrowUp: Math.max(at, 0) - 1, Home: 0, End: -1 }[event.key];
  if (next === undefined) return false;
  event.preventDefault();
  items.at(next % items.length)?.focus();
  return true;
}

export function useDismiss(open: boolean, inside: readonly RefObject<HTMLElement | null>[], close: (how: 'press' | 'focus' | 'escape') => void) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const leave = ({ target, type }: Event) => {
      if (!inside.some(ref => target instanceof Node && ref.current?.contains(target))) latest.current(type === 'focusin' ? 'focus' : 'press');
    };
    // In the capture phase: the panel or dialog around the menu must not close on the same Esc.
    const escape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      latest.current('escape');
    };
    document.addEventListener('pointerdown', leave, true);
    document.addEventListener('focusin', leave, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', leave, true);
      document.removeEventListener('focusin', leave, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open]);
}

export function useMenu(selector: string, focus: (items: HTMLElement[], byKey: boolean) => void) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const byKey = useRef(false);
  const items = () => [...popup.current?.querySelectorAll<HTMLElement>(`${selector}:enabled`) ?? []];
  const close = () => {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  };
  useDismiss(open, [root], how => how === 'escape' ? close() : setOpen(false));
  useEffect(() => { if (open) focus(items(), byKey.current); }, [open]);
  const triggerProps = {
    ref: trigger, type: 'button' as const, 'aria-expanded': open, 'aria-controls': open ? id : undefined,
    onKeyDown(event: KeyboardEvent) {
      if (event.key !== 'ArrowDown' || open) return;
      event.preventDefault();
      byKey.current = true;
      setOpen(true);
    },
    onClick(event: MouseEvent) {
      byKey.current = event.detail === 0;
      setOpen(!open);
    },
  };
  return { id, open, setOpen, root, popup, items, triggerProps, close };
}

const margin = 8;

function followPopover(popup: HTMLElement, observed: readonly (Element | null | undefined)[], place: () => void) {
  popup.showPopover();
  place();
  const resize = new ResizeObserver(place);
  for (const element of observed) {
    if (element) resize.observe(element);
  }
  window.addEventListener('resize', place);
  window.addEventListener('scroll', place, true);
  return () => {
    resize.disconnect();
    window.removeEventListener('resize', place);
    window.removeEventListener('scroll', place, true);
    if (popup.matches(':popover-open')) popup.hidePopover();
  };
}

export function placePopover(popup: HTMLElement, anchor: Element, { within, gap, shift = 0, maxWidth, maxHeight = Infinity, prefer, align }: {
  within?: Element | null; gap: number; shift?: number; maxWidth: number; maxHeight?: number; prefer?: 'below'; align?: 'end';
}) {
  const place = () => {
    const area = within?.getBoundingClientRect();
    const [left, top] = [Math.max(0, area?.left ?? 0) + margin, Math.max(0, area?.top ?? 0) + margin];
    const right = Math.min(window.innerWidth, area?.right ?? Infinity) - margin;
    const bottom = Math.min(window.innerHeight, area?.bottom ?? Infinity) - margin;
    const at = anchor.getBoundingClientRect();
    popup.style.maxWidth = `${Math.max(0, Math.min(maxWidth, right - left))}px`;
    const above = at.top - gap - top, below = bottom - at.bottom - gap;
    const content = Math.min(maxHeight, popup.scrollHeight + popup.offsetHeight - popup.clientHeight);
    const up = prefer === 'below' ? below < content && above > below : above >= content || above >= below;
    popup.style.maxHeight = `${Math.max(0, Math.min(maxHeight, up ? above : below))}px`;
    const { offsetWidth: width, offsetHeight: height } = popup;
    const ideal = align === 'end' && at.right - width >= left ? at.right - width : at.left + shift;
    popup.style.left = `${Math.round(Math.max(left, Math.min(ideal, right - width)))}px`;
    popup.style.top = `${Math.round(Math.max(top, Math.min(up ? at.top - gap - height : at.bottom + gap, bottom - height)))}px`;
  };
  return followPopover(popup, [anchor, popup, within], place);
}

type PopoverRightOptions = { gap: number; maxWidth: number; maxHeight?: number };

export function positionPopoverRight(popup: HTMLElement, anchor: Element, { gap, maxWidth, maxHeight = Infinity }: PopoverRightOptions) {
  const at = anchor.getBoundingClientRect();
  const right = window.innerWidth - margin;
  const bottom = window.innerHeight - margin;
  const width = Math.max(0, Math.min(maxWidth, right - margin));
  popup.style.width = `${width}px`;
  popup.style.maxHeight = `${Math.max(0, Math.min(maxHeight, bottom - margin))}px`;
  const { offsetWidth, offsetHeight } = popup;
  const fitsRight = right - (at.right + gap) >= offsetWidth;
  const left = fitsRight ? at.right + gap : Math.max(margin, right - offsetWidth);
  const top = Math.max(margin, Math.min(at.top - margin, bottom - offsetHeight));
  popup.style.left = `${Math.round(left)}px`;
  popup.style.top = `${Math.round(top)}px`;
}

export function placePopoverRight(popup: HTMLElement, anchor: Element, options: PopoverRightOptions) {
  const place = () => positionPopoverRight(popup, anchor, options);
  return followPopover(popup, [anchor, popup], place);
}

export type RightPopoverClose = 'escape' | 'outside' | 'button';

function clampPopover(popup: HTMLElement, maxWidth: number) {
  const right = window.innerWidth - margin;
  const bottom = window.innerHeight - margin;
  const width = Math.max(0, Math.min(maxWidth, right - margin));
  popup.style.width = `${width}px`;
  popup.style.maxHeight = `${Math.max(0, bottom - margin)}px`;
  const left = parseFloat(popup.style.left) || margin;
  const top = parseFloat(popup.style.top) || margin;
  popup.style.left = `${Math.round(Math.max(margin, Math.min(left, right - popup.offsetWidth)))}px`;
  popup.style.top = `${Math.round(Math.max(margin, Math.min(top, bottom - popup.offsetHeight)))}px`;
}

export function useRightPopover(
  anchor: HTMLElement,
  onClose: (how: RightPopoverClose) => void,
  { gap, maxWidth, ignoreEscape, focusOnOpen }: {
    gap: number;
    maxWidth: number;
    ignoreEscape?: (target: Element) => boolean;
    focusOnOpen?: RefObject<HTMLElement | null>;
  },
) {
  const popup = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const ignoreRef = useRef(ignoreEscape);
  ignoreRef.current = ignoreEscape;

  const dismiss = (how: RightPopoverClose) => {
    if (how !== 'outside' && anchor.isConnected && anchor.getClientRects().length > 0) {
      anchor.focus({ preventScroll: true });
    }
    closeRef.current(how);
  };

  const place = () => {
    const box = popup.current;
    if (!box) return;
    if (!anchor.isConnected) {
      closeRef.current('outside');
      return;
    }
    if (anchor.getClientRects().length > 0) positionPopoverRight(box, anchor, { gap, maxWidth });
    else clampPopover(box, maxWidth);
  };

  useLayoutEffect(() => {
    const box = popup.current;
    if (!box) return;
    const stop = followPopover(box, [anchor, box], place);
    focusOnOpen?.current?.focus({ preventScroll: true });
    return stop;
  }, [anchor]);

  useLayoutEffect(place);

  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (document.querySelector('dialog:modal')) return;
      if (event.target instanceof Element && ignoreRef.current?.(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      dismiss('escape');
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (popup.current?.contains(target) || anchor.contains(target) || target.closest('dialog')) return;
      dismiss('outside');
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [anchor]);

  return { popup, dismiss };
}
