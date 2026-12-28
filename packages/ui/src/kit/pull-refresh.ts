import { useLayoutEffect, useRef, useState } from 'react';
import type { TouchEvent, WheelEvent } from 'react';

export const PULL_THRESHOLD = 64;
const WHEEL_IDLE_MS = 300;
const wheelPixels = (event: WheelEvent<HTMLElement>) =>
  event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? event.currentTarget.clientHeight : 1);

type Gesture = { amount: number; fired: boolean; atTop: boolean; touchY?: number; idle?: number };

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
