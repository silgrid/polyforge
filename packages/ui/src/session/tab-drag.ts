// A tab of the panes' tab bars (SessionPanes.tsx) carried by the pointer to another place, in its pane or in another.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MouseEvent, PointerEvent } from 'react';
import type { TabPlace } from './pane-layout.ts';

/** A mouse moved this far drags; less is a click. */
const dragSlop = 5;
/** A finger held this long, moving at most `holdSlop` px, takes the tab; one that moves sooner scrolls the tab bar. */
const holdMs = 500;
const holdSlop = 8;
/** This near an end of a tab bar, each move scrolls it on. */
const edge = 24;
const edgeStep = 16;

/** Where `tab` let go at the point goes; undefined outside the panes, over its own pane's content and where it is. */
function placeAt(x: number, y: number, tab: Element): TabPlace | undefined {
  const pane = document.elementFromPoint(x, y)?.closest('.conversation-pane');
  if (!pane) return undefined;
  const tabs = [...pane.querySelectorAll('.pane-tab')];
  const from = tabs.indexOf(tab);
  let index = tabs.length;
  if (y < pane.querySelector('.pane-tabbar')!.getBoundingClientRect().bottom) {
    const strip = pane.querySelector('.pane-tabs')!;
    const { left, right } = strip.getBoundingClientRect();
    if (x < left + edge) strip.scrollLeft -= edgeStep;
    else if (x > right - edge) strip.scrollLeft += edgeStep;
    index = tabs.filter(item => {
      const rect = item.getBoundingClientRect();
      return rect.left + rect.width / 2 < x;
    }).length;
  } else if (from >= 0) return undefined;
  if (from >= 0 && (index === from || index === from + 1)) return undefined;
  return { pane: Number(pane.id.slice('session-pane-'.length)), index };
}

type Press = { pointer: number; id: string; x: number; y: number; touch: boolean; dragging: boolean; timer?: ReturnType<typeof setTimeout>; over?: TabPlace };

export function useTabDrag(onDrop: (id: string, to: TabPlace) => void) {
  const [drag, setDrag] = useState<{ id: string; over?: TabPlace }>();
  const press = useRef<Press>(undefined);
  const start = (held: Press) => {
    held.dragging = true;
    setDrag({ id: held.id });
  };
  const end = () => {
    clearTimeout(press.current?.timer);
    press.current = undefined;
    setDrag(undefined);
  };
  // On the document, which hears it for a tab that went while it was dragged too.
  useEffect(() => {
    document.addEventListener('lostpointercapture', end);
    return () => document.removeEventListener('lostpointercapture', end);
  }, []);
  /** For a tab bar's own non-passive `touchmove` listener (React's are passive): else the browser scrolls and cancels the pointer. */
  const keepBar = useCallback((event: TouchEvent) => { if (press.current?.dragging) event.preventDefault(); }, []);
  /** What the tab `id` is taken by. */
  const grip = (id: string) => ({
    onPointerDown(event: PointerEvent<HTMLElement>) {
      if (event.button !== 0) return;
      end();
      const held: Press = { pointer: event.pointerId, id, x: event.clientX, y: event.clientY, touch: event.pointerType === 'touch', dragging: false };
      if (held.touch) held.timer = setTimeout(() => start(held), holdMs);
      // At once: a fast mouse has left the tab by the first move.
      event.currentTarget.setPointerCapture(event.pointerId);
      press.current = held;
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const held = press.current;
      if (held?.pointer !== event.pointerId) return;
      if (!held.dragging) {
        const moved = Math.hypot(event.clientX - held.x, event.clientY - held.y);
        if (held.touch) {
          if (moved > holdSlop) end();
          return;
        }
        if (moved < dragSlop) return;
        start(held);
      }
      const over = placeAt(event.clientX, event.clientY, event.currentTarget.closest('.pane-tab')!);
      if (over?.pane === held.over?.pane && over?.index === held.over?.index) return;
      held.over = over;
      setDrag({ id, over });
    },
    onPointerUp() {
      const over = press.current?.over;
      end();
      if (over) onDrop(id, over);
    },
    onContextMenu(event: MouseEvent) {
      // A phone's long press menu may come before the hold is up.
      if (press.current?.touch) event.preventDefault();
    },
  });
  return { drag, grip, keepBar };
}
