import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import './session-running-detail.css';

export type SessionPopoverProps = {
  /** The trigger button's accessible name. */
  label: string;
  /** The trigger button's classes; the caller keeps its own look. */
  buttonClassName?: string;
  /** The trigger button's content. */
  buttonContent: ReactNode;
  /** The popover's classes; defaults to the shared popover surface. */
  popoverClassName?: string;
  /** Widest the popover grows inside the session pane; 420 by default. */
  maxWidth?: number;
  /** Tallest the popover grows above the trigger; 360 by default. */
  maxHeight?: number;
  /** Places the popover itself instead of above the trigger; the caller sets its position and size. */
  place?: (box: HTMLElement) => void;
  /** As wide as the row the trigger stands in, at the row's edges, instead of as its content up to maxWidth. */
  wide?: boolean;
  /** A selector of what it must not cover, over the trigger in the pane: it ends above that. */
  above?: string;
  /** A selector of the panel its rows open over it: a press or the focus there leaves it open, elsewhere closes it. */
  under?: string;
  /** Rendered only while open; close closes it, focusToggle puts focus back on the trigger. */
  children: (api: { close: () => void; focusToggle: () => void }) => ReactNode;
  /** Takes the focus the trigger or popover held when both unmount. */
  onGone?: () => void;
};

/** Cuts a placed top-layer `box` where the scrolled panes end, which would clip it were it not in the top layer. */
export function clipToPanes(box: HTMLElement) {
  const seen = box.closest('.pane-viewport')?.getBoundingClientRect();
  if (!seen) return;
  const { top, right, bottom, left } = box.getBoundingClientRect();
  // An edge inside the panes keeps up to 40 px beyond it, for the shadow.
  const cuts = [seen.top - top, right - seen.right, bottom - seen.bottom, seen.left - left].map(cut => `${Math.max(-40, cut)}px`);
  box.style.clipPath = `inset(${cuts.join(' ')})`;
}

/** A trigger and its top-layer popover over the button, bounded by the session pane and the screen. */
export function SessionPopover({ label, buttonClassName, buttonContent, popoverClassName = 'session-popover',
  maxWidth = 420, maxHeight = 360, place: placeCustom, wide, above, under, children, onGone }: SessionPopoverProps) {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const popupId = useId();
  const gone = useRef(onGone);
  useLayoutEffect(() => { gone.current = onGone; });
  // Unmounted with the last item: a layout cleanup runs while the nodes are still in the page, so it sees where the
  // focus is.
  useLayoutEffect(() => () => {
    const focused = document.activeElement;
    if (focused && (toggle.current?.contains(focused) || popup.current?.contains(focused))) gone.current?.();
  }, []);
  useLayoutEffect(() => {
    const box = popup.current;
    const anchor = toggle.current;
    if (!open || !box || !anchor) return;
    const pane = anchor.closest('.session-view');
    const kept = () => above ? pane?.querySelector(above) : undefined;
    // In the top layer, out of the dock's scrolling: over the button, as wide as the pane allows, inside the screen.
    const place = () => {
      if (placeCustom) { placeCustom(box); return; }
      const bounds = pane?.getBoundingClientRect() ?? { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
      const button = anchor.getBoundingClientRect();
      const row = wide && anchor.parentElement!.getBoundingClientRect();
      const { top } = kept()?.getBoundingClientRect() ?? button;
      const left = Math.max(0, bounds.left) + 8;
      const right = Math.min(window.innerWidth, bounds.right) - 8;
      box.style.maxWidth = row ? 'none' : `${Math.max(0, Math.min(maxWidth, right - left))}px`;
      box.style.bottom = `${window.innerHeight - top + 6}px`;
      box.style.maxHeight = `${Math.max(0, Math.min(maxHeight, top - Math.max(0, bounds.top) - 12))}px`;
      if (row) box.style.width = `${row.width}px`;
      box.style.left = `${row ? row.left : Math.max(left, Math.min(button.right - box.offsetWidth, right - box.offsetWidth))}px`;
      if (row) clipToPanes(box);
    };
    box.showPopover();
    place();
    const resize = new ResizeObserver(place);
    if (pane) resize.observe(pane);
    resize.observe(anchor);
    const over = kept();
    if (over) resize.observe(over); // Gone, the box comes back down.
    resize.observe(box);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    return () => {
      resize.disconnect();
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      if (box.matches(':popover-open')) box.hidePopover();
    };
  }, [open, maxWidth, maxHeight, placeCustom, wide, above]);
  useEffect(() => {
    if (!open || !under) return;
    const leave = ({ target }: Event) => {
      if (target instanceof Element && !popup.current?.contains(target) && !toggle.current?.contains(target) && !target.closest(under)) setOpen(false);
    };
    // On neither the trigger nor a row (a press beside the rows, a row that went with its work), Esc comes from the page.
    const escape = (event: globalThis.KeyboardEvent) => { if (event.target === document.body) closeOnEscape(event); };
    const closed = new AbortController();
    document.addEventListener('pointerdown', leave, { capture: true, signal: closed.signal });
    document.addEventListener('focusin', leave, { signal: closed.signal });
    document.addEventListener('keydown', escape, { signal: closed.signal });
    return () => closed.abort();
  }, [open, under]);
  const close = () => setOpen(false);
  const focusToggle = () => toggle.current?.focus();
  // Esc closes this layer while it is open: it must not reach an enclosing flyout. A closed trigger lets Esc
  // continue to the page, as an ordinary button does.
  const closeOnEscape = (event: KeyboardEvent<HTMLElement> | globalThis.KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close();
    focusToggle();
  };
  return <>
    <button ref={toggle} type="button" className={buttonClassName} aria-label={label}
      aria-expanded={open} aria-controls={popupId} popoverTarget={popupId}
      onKeyDown={event => { if (open) closeOnEscape(event); }}
      onClick={event => { event.preventDefault(); setOpen(!open); }}>
      {buttonContent}
    </button>
    <div ref={popup} id={popupId} className={popoverClassName} popover={under ? 'manual' : 'auto'}
      onToggle={event => { if (event.currentTarget === event.target && event.newState === 'closed') close(); }}
      onKeyDown={closeOnEscape}>
      {open && children({ close, focusToggle })}
    </div>
  </>;
}
