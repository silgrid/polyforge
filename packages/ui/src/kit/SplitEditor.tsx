import { useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { PageTabs } from './settings/ui.tsx';
import { SidebarResize } from './SidebarResize.tsx';
import './split-editor.css';

const columnMin = 360;
const dividerWidth = 17;

export function SplitEditor({ session, main, share = .4, onShare, tabs, side: controlledSide, onSide, className }: {
  session: ReactNode; main: ReactNode; share?: number; onShare?: (share: number) => void; className?: string;
  side?: 'session' | 'main'; onSide?: (side: 'session' | 'main') => void;
  tabs?: { label: string; session: string; main: string; leaveMain: () => Promise<boolean> };
}) {
  const body = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(0);
  const [ownSide, setOwnSide] = useState<'session' | 'main'>('session');
  const side = controlledSide ?? ownSide;
  const changeSide = (next: 'session' | 'main') => {
    setOwnSide(next);
    onSide?.(next);
  };
  useLayoutEffect(() => {
    const measure = () => { const width = body.current!.clientWidth; if (width > 0) setRoom(width - dividerWidth); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body.current!);
    return () => observer.disconnect();
  }, []);
  const stacked = room < 2 * columnMin, widest = room - columnMin;
  const clampWidth = (width: number) => Math.round(Math.max(columnMin, Math.min(widest, width)));
  const sessionWidth = clampWidth(room * share);
  return <>
    {stacked && tabs && <PageTabs label={tabs.label} tabs={[{ id: 'session', label: tabs.session }, { id: 'main', label: tabs.main }]} value={side}
      onChange={async next => { if (next === 'main' || await tabs.leaveMain()) changeSide(next); }} />}
    <div ref={body} className={className ? `split-editor ${className}` : 'split-editor'} data-stacked={stacked || undefined}
      data-side={stacked && tabs ? side : undefined}
      style={stacked ? undefined : { gridTemplateColumns: `${sessionWidth}px ${dividerWidth}px minmax(0, 1fr)` }}>
      {session}
      {!stacked && <SidebarResize side="left" className="split-editor-divider" label="调整会话宽度" width={sessionWidth} min={columnMin} max={widest}
        onResize={width => onShare?.(clampWidth(width) / room)} />}
      {main}
    </div>
  </>;
}
