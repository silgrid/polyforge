import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentType, Dispatch, ReactNode, RefObject } from 'react';
import type { Session } from '../shared/contract.ts';
import { menuClosing } from './details-menu.ts';
import { isPageTab, isSessionTab, isWebTab, listPanes, maxPanes, minSize, placePanes } from './pane-layout.ts';
import type { Pane, PaneAction, PaneLayout, PageTab, Split, Tab } from './pane-layout.ts';
import { activityText } from './session-activity.ts';
import type { SessionActivity } from './session-activity.ts';
import { ActivityMark } from './SessionRows.tsx';
import { WebTabView } from './WebTab.tsx';
import './session-panes.css';

type PaneIcon = ComponentType<{ name: 'plus' | 'grid' | 'close' | 'arrow' | 'chevron' | 'check' }>;
type Props = {
  layout: PaneLayout;
  dispatch: Dispatch<PaneAction>;
  connected: boolean;
  narrow: boolean;
  /**
   * A phone (mobile-shell.ts usePhone): the tab bar without the panes' controls — one pane, the selected one, and no
   * switcher, split or close; a split the host saved stays as it is for the desktop.
   */
  phone?: boolean;
  /** Desktop splits that cannot keep every pane this wide scroll sideways. */
  minPaneWidth: number;
  icon: PaneIcon;
  /** A session's status mark by id, the sidebar row's own (App.tsx, session-activity.ts). */
  activity: (id: string) => SessionActivity | undefined;
  renderContent: (pane: Pane, session?: Session) => ReactNode;
  /**
   * A page tab's page (数据迁移, 重建环境), rendered for every page tab of the pane, so it stays mounted behind another
   * tab; `shown`: it is the pane's active tab and the pane is on screen.
   */
  renderPage: (pane: Pane, tab: PageTab, shown: boolean) => ReactNode;
  onOpen: (session: Session, pane: number) => void;
  onAdd: (pane: number) => void;
};

function PaneMenu({ button, children, switcher = false }: { button: ReactNode; children: ReactNode; switcher?: boolean }) {
  const label = switcher ? '切换会话窗格' : '窗格布局';
  return <details className={switcher ? 'pane-menu pane-switcher' : 'pane-menu pane-layout-menu'} {...menuClosing}>
    <summary className="shell-button shell-icon-button" aria-label={label} title={label}>{button}</summary>
    <div className="pane-menu-popover" onClick={event => {
      const detail = event.currentTarget.closest('details');
      if (!detail || !(event.target instanceof Element) || !event.target.closest('button:enabled')) return;
      detail.open = false;
    }}>{children}</div>
  </details>;
}

function paneLabel(pane: Pane, index: number) {
  return pane.tabs.find(row => row.id === pane.active)?.title ?? `窗格 ${index + 1}`;
}

function ConversationPane({ pane, panes, layout, dispatch, connected, narrow, phone, icon: Icon, activity, renderContent, renderPage, onOpen, onAdd, focusAfter }: Props & {
  pane: Pane; panes: Pane[]; focusAfter: RefObject<{ pane: number; target: string } | undefined>;
}) {
  const strip = useRef<HTMLDivElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const active = pane.tabs.find(row => row.id === pane.active);
  const activeSession = isSessionTab(active) ? active : undefined;
  const selected = pane.id === layout.selected;
  const visible = !narrow || selected;
  const canMerge = pane.id !== panes[0].id;
  const canSplit = panes.length < maxPanes;
  const content = `session-content-${pane.id}`;
  const tabId = (index: number) => `session-tab-${pane.id}-${index}`;
  const select = () => dispatch({ type: 'select', pane: pane.id });
  // A 网页 tab (WebTab.tsx) or a page tab is shown by the pane itself; a session's by the page (onOpen).
  const show = (row: Tab) => isSessionTab(row) ? onOpen(row, pane.id) : dispatch({ type: 'open', row, pane: pane.id });

  useLayoutEffect(() => {
    const bar = strip.current;
    const tab = bar?.querySelector<HTMLElement>('[data-active="true"]');
    if (!bar || !tab || !bar.clientWidth) return;
    // Scroll only the tab strip, never the workspace or the transcript.
    const rect = tab.getBoundingClientRect();
    const viewport = bar.getBoundingClientRect();
    if (rect.left < viewport.left) bar.scrollLeft += rect.left - viewport.left;
    else if (rect.right > viewport.right) bar.scrollLeft += rect.right - viewport.right;
  }, [active, pane.tabs, visible]);

  const focusTab = (index: number) => strip.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index]?.focus({ preventScroll: true });
  function closeTab(index: number) {
    const row = pane.tabs[index];
    const next = row.id === pane.active
      ? (index + 1 < pane.tabs.length ? index + 1 : index - 1)
      : pane.tabs.findIndex(tab => tab.id === pane.active);
    if (next >= 0) focusTab(next);
    else add.current?.focus({ preventScroll: true });
    dispatch({ type: 'close-tab', pane: pane.id, id: row.id });
  }

  function merge() {
    const index = panes.indexOf(pane);
    focusAfter.current = { pane: (panes[index + 1] ?? panes[index - 1]).id, target: '[aria-selected="true"], .pane-tab-add' };
    dispatch({ type: 'merge', pane: pane.id });
  }

  return <section className="conversation-pane" id={`session-pane-${pane.id}`} aria-label="会话窗格" data-phone={phone || undefined}
    data-selected={selected} data-session={activeSession?.id ?? ''}
    onFocusCapture={select} onPointerDownCapture={event => { if (event.button === 0) select(); }}>
    <div className="pane-tabbar">
      {narrow && !phone && panes.length > 1 && <PaneMenu switcher button={<><Icon name="grid" /><Icon name="chevron" /></>}>
        {panes.map((item, index) => <button key={item.id} type="button" className="shell-button"
          aria-current={item.id === pane.id ? 'true' : undefined} onClick={event => {
            if (item.id === pane.id) {
              event.currentTarget.closest('details')?.querySelector('summary')?.focus({ preventScroll: true });
              return;
            }
            focusAfter.current = { pane: item.id, target: '.pane-switcher summary' };
            dispatch({ type: 'select', pane: item.id });
          }}><span>{paneLabel(item, index)}</span>{item.id === pane.id && <Icon name="check" />}</button>)}
      </PaneMenu>}
      <div ref={strip} className="pane-tabs" role="tablist" aria-label="会话标签">
        {pane.tabs.map((row, index) => {
          // The sidebar row's mark before the title (owner 2026-12-05), its words the tab's description and in its tooltip.
          const mark = isSessionTab(row) ? activity(row.id) : undefined;
          const status = `${tabId(index)}-status`;
          return <div className="pane-tab" data-active={row.id === pane.active} data-kind={isWebTab(row) ? 'web' : isPageTab(row) ? 'page' : undefined} role="presentation" key={row.id}>
            <button type="button" id={tabId(index)} className="pane-tab-select" role="tab" title={mark ? `${row.title} · ${activityText[mark]}` : row.title}
              aria-describedby={mark ? status : undefined} aria-controls={content}
              aria-selected={row.id === pane.active} tabIndex={row.id === pane.active ? 0 : -1} aria-keyshortcuts="Delete" onClick={() => show(row)}
              onKeyDown={event => {
                let next: number;
                switch (event.key) {
                  case 'ArrowLeft': next = (index - 1 + pane.tabs.length) % pane.tabs.length; break;
                  case 'ArrowRight': next = (index + 1) % pane.tabs.length; break;
                  case 'Home': next = 0; break;
                  case 'End': next = pane.tabs.length - 1; break;
                  case 'Delete': event.preventDefault(); closeTab(index); return;
                  default: return;
                }
                event.preventDefault();
                show(pane.tabs[next]);
                focusTab(next);
              }}>{mark && <ActivityMark activity={mark} />}<span className="pane-tab-title">{row.title}</span></button>
            {mark && <span id={status} hidden>{activityText[mark]}</span>}
            <button type="button" className="shell-button shell-icon-button pane-tab-close" aria-label={`关闭 ${row.title}`}
              title={`关闭 ${row.title}`} tabIndex={row.id === pane.active ? 0 : -1} onClick={() => closeTab(index)}><Icon name="close" /></button>
          </div>;
        })}
      </div>
      <button ref={add} type="button" className="shell-button shell-icon-button pane-tab-add" aria-label={panes.length === 1 ? '新建标签' : '打开会话标签页'}
        title={panes.length === 1 ? '新建标签' : '打开会话标签页'} disabled={!connected} onClick={() => onAdd(pane.id)}><Icon name="plus" /></button>
      {connected && !phone && (!narrow || canMerge) && <PaneMenu button={<Icon name="grid" />}>
        {!narrow && (['columns', 'rows'] as const).map(axis => <button key={axis} type="button" className="shell-button" disabled={!canSplit}
          title={!canSplit ? `最多 ${maxPanes} 个窗格` : undefined} onClick={() => {
            focusAfter.current = { pane: layout.nextId, target: '.pane-empty-choose, .pane-tab-add' };
            dispatch({ type: 'split', pane: pane.id, axis });
          }}>{axis === 'columns' ? '左右分屏' : '上下分屏'}</button>)}
        {canMerge && <button type="button" className="shell-button" onClick={merge}><Icon name="close" />关闭当前窗格</button>}
      </PaneMenu>}
      {canMerge && !phone && <button type="button" className="shell-button shell-icon-button pane-close" aria-label="关闭窗格" title="关闭窗格" onClick={merge}>
        <Icon name="close" />
      </button>}
    </div>
    <div id={content} className="pane-content" role={active ? 'tabpanel' : undefined}
      aria-labelledby={active ? tabId(pane.tabs.indexOf(active)) : undefined}>
      {(!active || isSessionTab(active)) && renderContent(pane, activeSession)}
      {/* Every 网页 tab of the pane stays mounted, hidden behind another tab, so its page is not reloaded. */}
      {pane.tabs.map(row => isWebTab(row) && <WebTabView key={row.id} tab={row} active={row.id === pane.active} dispatch={dispatch} />)}
      {pane.tabs.map(row => isPageTab(row) && <Fragment key={row.id}>{renderPage(pane, row, row.id === pane.active && visible)}</Fragment>)}
    </div>
  </section>;
}

function PaneDivider({ node, length, origin, dispatch }: { node: Split; length: number; origin: number; dispatch: Dispatch<PaneAction> }) {
  const drag = useRef<{ pointer: number; offset: number }>(undefined);
  // The workspace a drag marks (session-panes.css): unmarked when the drag ends, or when the divider goes mid-drag (the
  // window narrowed to one pane), whose lost capture this element no longer hears.
  const marked = useRef<HTMLElement | null>(null);
  const unmark = () => {
    marked.current?.removeAttribute('data-resizing');
    marked.current = null;
  };
  useEffect(() => unmark, []);
  const columns = node.axis === 'columns';
  const resize = (ratio: number) => dispatch({ type: 'resize', split: node.id, ratio });
  return <div className="pane-divider" data-axis={node.axis} role="separator" aria-label="调整窗格大小"
    aria-orientation={columns ? 'vertical' : 'horizontal'} aria-valuemin={20} aria-valuemax={80}
    aria-valuenow={Math.round(node.ratio)} tabIndex={0}
    onPointerDown={event => {
      if (event.button !== 0 || drag.current) return;
      const rect = event.currentTarget.getBoundingClientRect();
      const start = columns ? rect.left : rect.top;
      drag.current = { pointer: event.pointerId, offset: (columns ? event.clientX : event.clientY) - start };
      event.currentTarget.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      // The whole workspace takes the drag's cursor (session-panes.css): marked here, not found by :has(), whose check would
      // re-style every element of the panes at each change of a streaming reply.
      marked.current = event.currentTarget.closest<HTMLElement>('.pane-workspace');
      marked.current?.setAttribute('data-resizing', node.axis);
      event.preventDefault();
    }} onPointerMove={event => {
      const active = drag.current;
      if (active?.pointer !== event.pointerId) return;
      const frame = event.currentTarget.closest('.pane-canvas')!.getBoundingClientRect();
      const point = columns ? event.clientX - frame.left : event.clientY - frame.top;
      resize(100 * (point - origin - active.offset) / length);
    }} onLostPointerCapture={() => {
      drag.current = undefined;
      unmark();
    }}
    onKeyDown={event => {
      const [less, more] = columns ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
      if (![less, more, 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      resize(event.key === 'Home' ? 20 : event.key === 'End' ? 80 : node.ratio + (event.key === less ? -5 : 5));
    }} />;
}

export function SessionPanes(props: Props) {
  const { layout, narrow, dispatch, minPaneWidth, icon: Icon } = props;
  const viewport = useRef<HTMLDivElement>(null);
  const focusAfter = useRef<{ pane: number; target: string }>(undefined);
  const revealed = useRef({ revision: layout.reveal, narrow });
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [left, setLeft] = useState(0);
  const panes = listPanes(layout.tree);
  const single = narrow || panes.length === 1;
  const minimumWidth = minSize(layout.tree, 'columns', minPaneWidth);
  const width = !single && minimumWidth > minPaneWidth ? Math.max(size.width, minimumWidth) : size.width;
  const height = single ? size.height : Math.max(size.height, minSize(layout.tree, 'rows', minPaneWidth));
  const overflow = width > size.width + 1;
  const items = single ? panes.map(node => ({ node, rect: undefined })) : placePanes(layout.tree, width, height, minPaneWidth);

  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      setSize(previous => previous.width === width && previous.height === height ? previous : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const revealPane = (id: number) => {
    const el = viewport.current;
    const pane = el?.querySelector<HTMLElement>(`#session-pane-${id}`);
    if (!el || !pane || narrow) return;
    const target = pane.getBoundingClientRect();
    const visible = el.getBoundingClientRect();
    if (target.left < visible.left || target.right > visible.left + el.clientWidth) el.scrollLeft += target.left - visible.left;
    if (target.top < visible.top || target.bottom > visible.top + el.clientHeight) el.scrollTop += target.top - visible.top;
  };

  useLayoutEffect(() => {
    // Pointer and keyboard focus may land on a partially visible pane. Keep its
    // controls under the pointer until the click finishes.
    if (revealed.current.revision !== layout.reveal || revealed.current.narrow !== narrow) {
      revealed.current = { revision: layout.reveal, narrow };
      revealPane(layout.selected);
    }
    const pending = focusAfter.current;
    if (pending?.pane === layout.selected) {
      focusAfter.current = undefined;
      const pane = viewport.current?.querySelector(`#session-pane-${pending.pane}`);
      const selectors = pending.target.split(', ');
      selectors.map(selector => pane?.querySelector<HTMLElement>(selector)).find(Boolean)?.focus({ preventScroll: true });
    }
  }, [layout.selected, layout.reveal, narrow]);

  return <div className="pane-workspace" data-single={single} data-split={panes.length > 1}>
    <div ref={viewport} className="pane-viewport" tabIndex={overflow ? 0 : undefined} role="region" aria-label="会话分屏区域"
      onScroll={event => setLeft(event.currentTarget.scrollLeft)}>
      <div className="pane-canvas" style={single ? undefined : { width: overflow ? width : '100%', height: height > size.height ? height : '100%' }}>
        {items.map(item => <div key={item.node.id} className="pane-placement" style={item.rect}
          hidden={narrow && item.node.id !== layout.selected}>
          {'length' in item ? <PaneDivider node={item.node} length={item.length} origin={item.origin} dispatch={dispatch} />
            : <ConversationPane {...props} pane={item.node} panes={panes} focusAfter={focusAfter} />}
        </div>)}
      </div>
    </div>
    {overflow && <div className="pane-overflow-nav">
      <button type="button" className="shell-button shell-icon-button pane-prev" aria-label="向左滚动窗格" disabled={left < 1}
        onClick={() => viewport.current?.scrollBy({ left: -size.width })}><Icon name="arrow" /></button>
      <select aria-label="跳到会话窗格" value={layout.selected} onChange={event => {
        const pane = Number(event.target.value);
        revealPane(pane);
        dispatch({ type: 'select', pane });
      }}>{panes.map((pane, index) => <option key={pane.id} value={pane.id}>{paneLabel(pane, index)}</option>)}</select>
      <button type="button" className="shell-button shell-icon-button" aria-label="向右滚动窗格" disabled={left >= width - size.width - 1}
        onClick={() => viewport.current?.scrollBy({ left: size.width })}><Icon name="arrow" /></button>
    </div>}
  </div>;
}
