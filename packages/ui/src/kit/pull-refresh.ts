import { useLayoutEffect, useRef, useState } from 'react';
import type { TouchEvent, WheelEvent } from 'react';

/** How far a list is pulled past its top before it refreshes (pi-web SessionSidebar's pull-to-refresh: 64px). */
export const PULL_THRESHOLD = 64;
/** A wheel gesture ends when its events stop for this long (a trackpad's momentum keeps sending them). */
const WHEEL_IDLE_MS = 300;
const wheelPixels = (event: WheelEvent<HTMLElement>) =>
  event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? event.currentTarget.clientHeight : 1);

type Gesture = { amount: number; fired: boolean; atTop: boolean; touchY?: number; idle?: number };

/**
 * Pull-to-refresh for a scrolling list: a touch dragged down, or a wheel / trackpad scrolled further up, while the list
 * is already at its top. A wheel gesture counts only when it starts at the top, so scrolling up from below and
 * overshooting does not refresh. One refresh per gesture. `pull` (0–1) drives the indicator.
 * Spread `handlers` on the scroll container.
 */
export function usePullRefresh(enabled: boolean, onRefresh: () => void) {
  const [pull, setPull] = useState(0);
  const gesture = useRef<Gesture>({ amount: 0, fired: false, atTop: false });
  const refresh = useRef(onRefresh);
  useLayoutEffect(() => { refresh.current = onRefresh; });
  useLayoutEffect(() => () => window.clearTimeout(gesture.current.idle), []);

  function end() {
    const g = gesture.current;
    window.clearTimeout(g.idle);
    gesture.current = { amount: 0, fired: false, atTop: false };
    setPull(0);
  }
  function pullTo(amount: number) {
    const g = gesture.current;
    if (g.fired) return;
    g.amount = Math.max(0, amount);
    setPull(Math.min(1, g.amount / PULL_THRESHOLD));
    if (g.amount < PULL_THRESHOLD) return;
    g.fired = true;
    refresh.current();
  }

  const handlers = {
    onWheel(event: WheelEvent<HTMLElement>) {
      if (!enabled) return;
      const g = gesture.current;
      const atTop = event.currentTarget.scrollTop <= 0;
      if (g.idle === undefined) g.atTop = atTop;
      window.clearTimeout(g.idle);
      g.idle = window.setTimeout(end, WHEEL_IDLE_MS);
      const delta = wheelPixels(event);
      if (!g.atTop || !atTop || delta > 0) {
        if (g.amount) { g.amount = 0; setPull(0); }
        if (delta > 0) g.atTop = false;
        return;
      }
      pullTo(g.amount - delta);
    },
    onTouchStart(event: TouchEvent<HTMLElement>) {
      end();
      if (enabled && event.currentTarget.scrollTop <= 0) gesture.current.touchY = event.touches[0]?.clientY;
    },
    onTouchMove(event: TouchEvent<HTMLElement>) {
      const { touchY } = gesture.current;
      if (touchY === undefined || event.currentTarget.scrollTop > 0) return;
      pullTo((event.touches[0]?.clientY ?? touchY) - touchY);
    },
    onTouchEnd: end,
    onTouchCancel: end,
  };
  return { pull, handlers };
}

const atBottom = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight <= 1;

/**
 * Pull-up-to-refresh for a list whose newest end is its bottom (a session's history on a phone; its top loads older
 * rows): a finger dragging up while the list is already at its bottom. It refreshes when the finger lifts past
 * PULL_THRESHOLD, so a pull taken back does nothing. `pull` (0–1) drives the indicator, 1 once a release would refresh.
 * Spread `handlers` on the scroll container.
 */
export function usePullUpRefresh(enabled: boolean, onRefresh: () => void) {
  const [pull, setPull] = useState(0);
  const gesture = useRef<{ touchY?: number; amount: number }>({ amount: 0 });
  const refresh = useRef(onRefresh);
  useLayoutEffect(() => { refresh.current = onRefresh; });

  function reset() {
    gesture.current = { amount: 0 };
    setPull(0);
  }
  const handlers = {
    onTouchStart(event: TouchEvent<HTMLElement>) {
      reset();
      if (enabled && atBottom(event.currentTarget)) gesture.current.touchY = event.touches[0]?.clientY;
    },
    onTouchMove(event: TouchEvent<HTMLElement>) {
      const g = gesture.current;
      if (g.touchY === undefined) return;
      if (!atBottom(event.currentTarget)) return reset();
      g.amount = Math.max(0, g.touchY - (event.touches[0]?.clientY ?? g.touchY));
      setPull(Math.min(1, g.amount / PULL_THRESHOLD));
    },
    onTouchEnd() {
      const fire = gesture.current.touchY !== undefined && gesture.current.amount >= PULL_THRESHOLD;
      reset();
      if (fire && enabled) refresh.current();
    },
    onTouchCancel: reset,
  };
  return { pull, handlers };
}
