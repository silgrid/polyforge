import { useEffect, useRef, useState } from 'react';

const DEFAULT_PLOT_WIDTH = 520;

export function usePlotWidth(fixedWidth?: number, fallback: number = DEFAULT_PLOT_WIDTH) {
  const ref = useRef<HTMLDivElement>(null);
  const [measured, setMeasured] = useState(fixedWidth ?? fallback);

  useEffect(() => {
    if (fixedWidth !== undefined) return;
    const node = ref.current;
    if (!node) return;
    const update = () => {
      const next = Math.floor(node.clientWidth);
      if (next > 0) setMeasured(next);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [fixedWidth]);

  return { ref, width: fixedWidth ?? measured };
}
