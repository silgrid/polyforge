import { useRef } from 'react';

export type SidebarSide = 'left' | 'right';

/**
 * A vertical handle that drags (or with ←/→/Home/End steps) the width of the column on its `side`: the left rail, the
 * right panel, or a column inside a panel (the files panel's tree: `label` and `className` name it).
 */
export function SidebarResize({ side, width, min, max, onResize, label, className }: {
  side: SidebarSide; width: number; min: number; max: number; onResize: (width: number) => void;
  label?: string; className?: string;
}) {
  const drag = useRef<{ id: number; x: number; width: number }>(undefined);
  const direction = side === 'left' ? 1 : -1;
  return <div className={`shell-resize ${className ?? `shell-resize-${side}`}`} role="separator" tabIndex={0}
    aria-label={label ?? (side === 'left' ? '调整会话导航宽度' : '调整右栏宽度')} aria-orientation="vertical"
    aria-valuemin={min} aria-valuemax={Math.max(width, max)} aria-valuenow={width}
    onPointerDown={event => {
      if (event.button !== 0 || drag.current) return;
      drag.current = { id: event.pointerId, x: event.clientX, width };
      event.currentTarget.setPointerCapture(event.pointerId);
      event.currentTarget.focus({ preventScroll: true });
      event.preventDefault();
    }}
    onPointerMove={event => {
      const start = drag.current;
      if (start?.id === event.pointerId && event.clientX !== start.x) {
        onResize(start.width + (event.clientX - start.x) * direction);
      }
    }}
    onLostPointerCapture={event => {
      if (drag.current?.id === event.pointerId) drag.current = undefined;
    }}
    onKeyDown={event => {
      let next: number;
      switch (event.key) {
        case 'Home': next = min; break;
        case 'End': next = max; break;
        case 'ArrowLeft': next = width - 16 * direction; break;
        case 'ArrowRight': next = width + 16 * direction; break;
        default: return;
      }
      event.preventDefault();
      onResize(next);
    }} />;
}
