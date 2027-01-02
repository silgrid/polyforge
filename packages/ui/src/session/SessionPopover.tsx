import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentProps, KeyboardEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import './session-running-detail.css';

export type SessionPopoverProps = {
  label: string;
  buttonClassName?: string;
  buttonTap?: boolean;
  buttonProps?: ComponentProps<'button'> & Record<`data-${string}`, string | undefined>;
  buttonContent: ReactNode;
  popoverClassName?: string;
  maxWidth?: number;
  maxHeight?: number;
  place?: (box: HTMLElement) => void;
  wide?: boolean;
  above?: string;
  under?: string;
  children: (api: { close: () => void; focusToggle: () => void }) => ReactNode;
  slot?: HTMLElement | null;
  onGone?: () => void;
};

export function coveredSingleViewport(anchor: Element) {
  const vp = anchor.closest<HTMLElement>('.pane-workspace[data-single="true"] .pane-viewport');
  const cover = vp ? parseFloat(getComputedStyle(vp).getPropertyValue('--shell-panel-cover')) || 0 : 0;
  return vp && cover > 0 ? { viewport: vp, cover } : undefined;
}

export function visibleBand(anchor: Element, band: { left: number; right: number }, inset = 0) {
  const active = coveredSingleViewport(anchor);
  if (!active) return { left: band.left, width: band.right - band.left };
  const seen = active.viewport.getBoundingClientRect();
  const left = Math.max(band.left, seen.left + inset);
  const right = Math.min(band.right, seen.right - active.cover - inset);
  return right > left ? { left, width: right - left } : { left: band.left, width: band.right - band.left };
}

export function clipToPanes(box: HTMLElement) {
  const seen = box.closest('.pane-viewport')?.getBoundingClientRect();
  if (!seen) return;
  const { top, right, bottom, left } = box.getBoundingClientRect();
  const cuts = [seen.top - top, right - seen.right, bottom - seen.bottom, seen.left - left].map(cut => `${Math.max(-40, cut)}px`);
  box.style.clipPath = `inset(${cuts.join(' ')})`;
}

export function SessionPopover({ label, buttonClassName, buttonTap, buttonProps, buttonContent, popoverClassName = 'session-popover',
  maxWidth = 420, maxHeight = 360, place: placeCustom, wide, above, under, children, slot, onGone }: SessionPopoverProps) {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const popupId = useId();
  const gone = useRef(onGone);
  useLayoutEffect(() => { gone.current = onGone; });
  // A layout cleanup runs while the nodes are still in the page, so it sees where the focus is.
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
      const band = row ? visibleBand(anchor, row, 8) : undefined;
      if (band) box.style.width = `${band.width}px`;
      const popoverLeft = band ? band.left : Math.max(left, Math.min(button.right - box.offsetWidth, right - box.offsetWidth));
      box.style.left = `${popoverLeft}px`;
      if (row) clipToPanes(box);
    };
    box.showPopover();
    place();
    const resize = new ResizeObserver(place);
    if (pane) resize.observe(pane);
    resize.observe(anchor);
    const over = kept();
    if (over) resize.observe(over);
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
    const escape = (event: globalThis.KeyboardEvent) => { if (event.target === document.body) closeOnEscape(event); };
    const closed = new AbortController();
    document.addEventListener('pointerdown', leave, { capture: true, signal: closed.signal });
    document.addEventListener('focusin', leave, { signal: closed.signal });
    document.addEventListener('keydown', escape, { signal: closed.signal });
    return () => closed.abort();
  }, [open, under]);
  const close = () => setOpen(false);
  const focusToggle = () => toggle.current?.focus();
  const closeOnEscape = (event: KeyboardEvent<HTMLElement> | globalThis.KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    close();
    focusToggle();
  };
  const trigger = <button {...buttonProps} ref={toggle} type="button" className={buttonClassName} data-tap={buttonTap} aria-label={label}
    aria-expanded={open} aria-controls={popupId} popoverTarget={popupId}
    onKeyDown={event => { if (open) closeOnEscape(event); }}
    onClick={event => { event.preventDefault(); setOpen(!open); }}>
    {buttonContent}
  </button>;
  return <>
    {slot === undefined ? trigger : slot && createPortal(trigger, slot)}
    <div ref={popup} id={popupId} className={popoverClassName} popover={under ? 'manual' : 'auto'}
      onToggle={event => { if (event.currentTarget === event.target && event.newState === 'closed') close(); }}
      onKeyDown={closeOnEscape}>
      {open && children({ close, focusToggle })}
    </div>
  </>;
}
