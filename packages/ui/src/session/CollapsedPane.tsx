import { useId } from 'react';
import { Button } from '../kit/ui/Button.tsx';
import { BackIcon, NextIcon } from '../kit/ui/icons.tsx';
import { isSessionTab } from './pane-layout.ts';
import type { Pane } from './pane-layout.ts';
import { activityText } from './session-activity.ts';
import type { SessionActivity } from './session-activity.ts';
import { ActivityMark } from './SessionRows.tsx';

type CollapsedPaneProps = {
  pane: Pane;
  index: number;
  edge: 'left' | 'right';
  activity: (id: string) => SessionActivity | undefined;
  drop: boolean;
  onExpand: () => void;
};

export function CollapsedPane({ pane, index, edge, activity, drop, onExpand }: CollapsedPaneProps) {
  const descId = useId();
  const active = pane.tabs.find(row => row.id === pane.active);
  const activeSession = isSessionTab(active) ? active : undefined;
  const mark = activeSession ? activity(activeSession.id) : undefined;
  const label = active?.title ?? `窗格 ${index + 1}`;
  const tooltip = mark ? `${label} · ${activityText[mark]}` : label;

  return <section className="pane-collapsed" id={`session-pane-${pane.id}`} aria-label="已收起的会话窗格"
    data-edge={edge} data-tabs={pane.tabs.length} data-drop={drop || undefined} data-session={activeSession?.id ?? ''}>
    <Button kind="plain" className="pane-collapsed-trigger" aria-label="展开窗格" aria-describedby={descId} title={tooltip} onClick={onExpand}>
      <span className="pane-collapsed-icon" aria-hidden="true">{edge === 'right' ? <BackIcon /> : <NextIcon />}</span>
      {mark && <ActivityMark activity={mark} />}
      <span id={descId} className="pane-collapsed-meta">
        <span className="pane-collapsed-title">{label}</span>
        {mark && <span className="session-sr-only"> · {activityText[mark]}</span>}
      </span>
    </Button>
  </section>;
}
