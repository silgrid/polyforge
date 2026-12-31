import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FocusEvent, PointerEvent, ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { toneVar } from './colors.ts';
import type { ChartTone } from './colors.ts';
import './charts.css';

export interface ChartTipRow {
  tone?: ChartTone;
  label: string;
  value: string;
}

export interface ChartTip {
  title: string;
  rows?: ChartTipRow[];
  foot?: string;
}

export interface TipState {
  tip: ChartTip;
  x: number;
  y: number;
}

export type BindTip = (tip?: ChartTip) => Record<string, unknown>;

const TipContext = createContext<BindTip>(() => ({}));

export function useChartTip() {
  const [state, setState] = useState<TipState | null>(null);
  const hide = useCallback(() => setState(null), []);

  const move = useCallback((tip: ChartTip) => (event: PointerEvent) => {
    if (event.pointerType === 'touch') {
      setState(null);
      return;
    }
    setState({ tip, x: event.clientX, y: event.clientY });
  }, []);

  const focus = useCallback((tip: ChartTip) => (event: FocusEvent<Element>) => {
    if (!event.currentTarget.matches(':focus-visible')) return;
    const rect = event.currentTarget.getBoundingClientRect();
    setState({ tip, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
  }, []);

  useEffect(() => {
    if (!state) return;
    const clear = () => setState(null);
    window.addEventListener('scroll', clear, true);
    return () => window.removeEventListener('scroll', clear, true);
  }, [state]);

  const bind = useCallback<BindTip>(
    tip => (tip ? { onPointerMove: move(tip), onPointerLeave: hide, onFocus: focus(tip), onBlur: hide } : {}),
    [focus, hide, move],
  );

  return { state, bind };
}

export function ChartTipProvider({ children }: { children: ReactNode }) {
  const { state, bind } = useChartTip();
  return (
    <TipContext.Provider value={bind}>
      {children}
      <ChartBubble state={state} />
    </TipContext.Provider>
  );
}

export function useChartTipBind(): BindTip {
  return useContext(TipContext);
}

export function ChartBubble({ state }: { state: TipState | null }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: -9999, top: -9999 });

  useLayoutEffect(() => {
    if (!state || !ref.current) return;
    const rect = ref.current.getBoundingClientRect();
    const fitsRight = state.x + 14 + rect.width <= window.innerWidth - 8;
    const left = Math.max(8, fitsRight ? state.x + 14 : state.x - rect.width - 14);
    const top = Math.max(8, Math.min(state.y + 14, window.innerHeight - rect.height - 8));
    setPos({ left, top });
  }, [state]);

  if (!state) return null;

  return createPortal(
    <div ref={ref} className="dash-bubble" role="tooltip" style={{ left: pos.left, top: pos.top }}>
      <strong>{state.tip.title}</strong>
      {state.tip.rows?.map((row, index) => (
        <div key={index} className="dash-bubble-row">
          {row.tone && <i style={{ background: toneVar(row.tone) }} />}
          <b>{row.value}</b>
          <span>{row.label}</span>
        </div>
      ))}
      {state.tip.foot && <small>{state.tip.foot}</small>}
    </div>,
    document.body,
  );
}
