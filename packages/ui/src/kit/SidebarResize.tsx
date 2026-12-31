import { useRef } from 'react';

export type SidebarSide = 'left' | 'right' | 'bottom';

const defaultLabels: Record<SidebarSide, string> = {
  left: '调整会话导航宽度',
  right: '调整右栏宽度',
  bottom: '调整终端高度',
};

export function SidebarResize({ side, width, min, max, onResize, label, className }: {
  side: SidebarSide; width: number; min: number; max: number; onResize: (width: number) => void;
  label?: string; className?: string;
}) {
  const drag = useRef<{ id: number; pos: number; size: number }>(undefined);
  const vertical = side === 'bottom';
  const direction = side === 'left' ? 1 : -1;
  return <div className={`shell-resize ${className ?? `shell-resize-${side}`}`} role="separator" tabIndex={0}
    aria-label={label ?? defaultLabels[side]} aria-orientation={vertical ? 'horizontal' : 'vertical'}
    aria-valuemin={min} aria-valuemax={Math.max(width, max)} aria-valuenow={width}
    onPointerDown={event => {
      if (event.button !== 0 || drag.current) return;
      const pos = vertical ? event.clientY : event.clientX;
      drag.current = { id: event.pointerId, pos, size: width };
      event.currentTarget.setPointerCapture(event.pointerId);
      if (!vertical) event.currentTarget.focus({ preventScroll: true });
      event.preventDefault();
    }}
    onPointerMove={event => {
      const start = drag.current;
      const pos = vertical ? event.clientY : event.clientX;
      if (start?.id === event.pointerId && pos !== start.pos) {
        onResize(start.size + (pos - start.pos) * direction);
      }
    }}
    onLostPointerCapture={event => {
      if (drag.current?.id === event.pointerId) drag.current = undefined;
    }}
    onKeyDown={event => {
      let next: number;
      if (vertical) {
        switch (event.key) {
          case 'Home': next = min; break;
          case 'End': next = max; break;
          case 'ArrowUp': next = width + 16; break;
          case 'ArrowDown': next = width - 16; break;
          default: return;
        }
      } else {
        switch (event.key) {
          case 'Home': next = min; break;
          case 'End': next = max; break;
          case 'ArrowLeft': next = width - 16 * direction; break;
          case 'ArrowRight': next = width + 16 * direction; break;
          default: return;
        }
      }
      event.preventDefault();
      onResize(next);
    }} />;
}
