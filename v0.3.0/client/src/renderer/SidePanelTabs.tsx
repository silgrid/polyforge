import { useLayoutEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import './side-panel-tabs.css';

/** One tab of a side panel's header. */
export type SidePanelTab = {
  id: string;
  label: string;
  /** The tooltip, e.g. a file's relative path or a terminal's host and directory. */
  title?: string;
  icon?: ReactNode;
  /** After the label: a count, a status dot. */
  badge?: ReactNode;
  /** Kept at the strip's start while the other tabs scroll (the files panel's tree). */
  pinned?: boolean;
  /** A closable tab's close button label, e.g. 「关闭 a.md」; closing also takes a middle click or Delete. */
  closeLabel?: string;
};

type Props = {
  /** The tab list's accessible name. */
  label: string;
  tabs: readonly SidePanelTab[];
  active: string;
  /** The tab panel's element id; each tab's own id is sidePanelTabId(panelId, index). */
  panelId: string;
  onSelect: (id: string) => void;
  onClose?: (id: string) => void;
  /** Controls between the strip and the collapse button (refresh, 「+」 …); they never scroll away. */
  actions?: ReactNode;
  /** The collapse button's label; it starts with 「关闭」, which the App's panel focus looks for. */
  collapseLabel: string;
  onCollapse: () => void;
  closeIcon: ReactNode;
};

export const sidePanelTabId = (panelId: string, index: number) => `${panelId}-tab-${index}`;

/**
 * A side panel's header: its own row of tabs (role=tablist, roving focus, ←/→/Home/End, Delete closes) that scrolls
 * sideways with the wheel, and on the right the panel's actions and its collapse button.
 */
export function SidePanelTabs({ label, tabs, active, panelId, onSelect, onClose, actions, collapseLabel, onCollapse, closeIcon }: Props) {
  const strip = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);

  useLayoutEffect(() => {
    const bar = strip.current;
    // After a close the owner has picked the next active tab; focus moves there (or to the collapse button).
    if (refocus.current) {
      refocus.current = false;
      const target = bar?.querySelector<HTMLElement>('[data-active="true"] [role="tab"]')
        ?? bar?.parentElement?.querySelector<HTMLElement>('.side-tabs-collapse');
      target?.focus({ preventScroll: true });
    }
    const tab = bar?.querySelector<HTMLElement>('[data-active="true"]');
    if (!bar || !tab || !bar.clientWidth) return;
    // Scroll only the strip; a pinned tab covers the strip's start.
    const pinned = tab.dataset.pinned ? 0 : bar.querySelector<HTMLElement>('[data-pinned="true"]')?.offsetWidth ?? 0;
    const rect = tab.getBoundingClientRect();
    const viewport = bar.getBoundingClientRect();
    if (rect.left < viewport.left + pinned) bar.scrollLeft += rect.left - viewport.left - pinned;
    else if (rect.right > viewport.right) bar.scrollLeft += rect.right - viewport.right;
  }, [active, tabs.length]);

  const focusTab = (index: number) => strip.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index]?.focus({ preventScroll: true });

  function close(index: number) {
    const tab = tabs[index];
    if (!tab.closeLabel || !onClose) return;
    refocus.current = true;
    onClose(tab.id);
  }

  return <header className="side-tabs-head">
    <div ref={strip} className="side-tabs" role="tablist" aria-label={label} onWheel={event => {
      const bar = event.currentTarget;
      if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && bar.scrollWidth > bar.clientWidth) bar.scrollLeft += event.deltaY;
    }}>
      {tabs.map((tab, index) => {
        const selected = tab.id === active;
        return <div key={tab.id} className="side-tab" role="presentation" data-active={selected}
          data-pinned={tab.pinned ? 'true' : undefined} data-closable={tab.closeLabel ? 'true' : undefined}>
          <button type="button" role="tab" id={sidePanelTabId(panelId, index)} className="side-tab-select" title={tab.title ?? tab.label}
            aria-selected={selected} aria-controls={panelId} tabIndex={selected ? 0 : -1}
            aria-keyshortcuts={tab.closeLabel ? 'Delete' : undefined} onClick={() => onSelect(tab.id)}
            onAuxClick={event => { if (event.button === 1) { event.preventDefault(); close(index); } }}
            onMouseDown={event => { if (event.button === 1) event.preventDefault(); }}
            onKeyDown={event => {
              let next: number;
              switch (event.key) {
                case 'ArrowLeft': next = (index - 1 + tabs.length) % tabs.length; break;
                case 'ArrowRight': next = (index + 1) % tabs.length; break;
                case 'Home': next = 0; break;
                case 'End': next = tabs.length - 1; break;
                case 'Delete':
                  if (!tab.closeLabel) return;
                  event.preventDefault();
                  close(index);
                  return;
                default: return;
              }
              event.preventDefault();
              onSelect(tabs[next].id);
              focusTab(next);
            }}>
            {tab.icon}<span className="side-tab-label">{tab.label}</span>{tab.badge}
          </button>
          {tab.closeLabel && <button type="button" className="shell-button shell-icon-button side-tab-close" aria-label={tab.closeLabel}
            title={tab.closeLabel} tabIndex={selected ? 0 : -1} onClick={() => close(index)}>{closeIcon}</button>}
        </div>;
      })}
    </div>
    <div className="side-tabs-actions">
      {actions}
      <button type="button" className="shell-button shell-icon-button side-tabs-collapse" aria-label={collapseLabel} title={collapseLabel}
        onClick={onCollapse}>{closeIcon}</button>
    </div>
  </header>;
}
