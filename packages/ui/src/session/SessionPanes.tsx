import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentType, Dispatch, ReactNode, RefObject } from 'react';
import type { Session } from '@polyforge/contract';
import { menuClosing } from '../kit/details-menu.ts';
import { placePopover } from '../kit/menu.ts';
import { Button } from '../kit/ui/Button.tsx';
import { PaneFoldIcon } from '../kit/ui/icons.tsx';
import { CollapsedPane } from './CollapsedPane.tsx';
import {
  collapsiblePanes, isFileTab, isSessionTab, isWebTab, listPanes, maxPanes, minSize, placePanes, reducePanes, rightmostPaneId, tabStep,
} from './pane-layout.ts';
import type { DividerPlacement, FileTab, Pane, PaneAction, PaneLayout, Tab, TabPlace } from './pane-layout.ts';
import { activityText } from './session-activity.ts';
import type { SessionActivity } from './session-activity.ts';
import { ActivityMark } from './SessionRows.tsx';
import { useTabDrag } from './tab-drag.ts';
import { WebTabView } from './WebTab.tsx';
import './session-panes.css';

type PaneIcon = ComponentType<{ name: 'plus' | 'grid' | 'close' | 'arrow' | 'check' }>;
type Props = {
  layout: PaneLayout;
  dispatch: Dispatch<PaneAction>;
  connected: boolean;
  view: 'split' | 'single' | 'phone';
  minPaneWidth: number;
  panelCover?: number;
  icon: PaneIcon;
  activity: (id: string) => SessionActivity | undefined;
  renderContent: (pane: Pane, session?: Session) => ReactNode;
  renderFile?: (pane: Pane, tab: FileTab) => ReactNode;
  renderTabMark?: (tab: Tab) => ReactNode;
  onSaveFile?: (path: string) => void;
  onOpen: (session: Session, pane: number) => void;
  onAdd?: (pane: number) => void;
};

function PaneMenu({ button, children, switcher = false }: { button: ReactNode; children: ReactNode; switcher?: boolean }) {
  const label = switcher ? '切换会话窗格' : '窗格布局';
  const summaryRef = useRef<HTMLElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const stopRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => {
    stopRef.current?.();
    stopRef.current = undefined;
  }, []);
  return <details className={switcher ? 'pane-menu pane-switcher' : 'pane-menu pane-layout-menu'} {...menuClosing}
    onToggle={event => {
      if (event.target !== event.currentTarget) return;
      stopRef.current?.();
      stopRef.current = undefined;
      if (event.currentTarget.open && popoverRef.current && summaryRef.current) {
        stopRef.current = placePopover(popoverRef.current, summaryRef.current, {
          gap: 4, maxWidth: switcher ? 230 : 220, prefer: 'below', align: switcher ? undefined : 'end',
        });
      }
    }}>
    <summary ref={summaryRef} className="shell-button shell-icon-button" aria-label={label} title={label}>{button}</summary>
    <div ref={popoverRef} popover="manual" className="pane-menu-popover" onClick={event => {
      const detail = event.currentTarget.closest('details');
      if (!detail || !(event.target instanceof Element) || !event.target.closest('button:enabled')) return;
      detail.open = false;
    }}>{children}</div>
  </details>;
}

function paneLabel(pane: Pane, index: number) {
  return pane.tabs.find(row => row.id === pane.active)?.title ?? `窗格 ${index + 1}`;
}

type ConversationPaneProps = Props & {
  pane: Pane;
  panes: Pane[];
  focusAfter: RefObject<{ pane: number; target: string } | undefined>;
  onRevealElement: (element: HTMLElement) => void;
  move: (id: string, to: TabPlace) => void;
  tabDrag: ReturnType<typeof useTabDrag>;
  collapseEdge?: 'left' | 'right';
  collapsed: boolean;
  canvasWidth: number;
};

type PaneTabProps = {
  pane: Pane;
  panes: Pane[];
  row: Tab;
  index: number;
  view: Props['view'];
  content: string;
  tabId: string;
  icon: PaneIcon;
  mark?: SessionActivity;
  tabMark?: ReactNode;
  dragging: boolean;
  grip: ReturnType<typeof useTabDrag>['grip'];
  show: (row: Tab) => void;
  move: (id: string, to: TabPlace) => void;
  focusTab: (index: number) => void;
  closeTab: (index: number) => void;
};

function PaneTab({
  pane, panes, row, index, view, content, tabId, icon: Icon, mark, tabMark, dragging, grip, show, move, focusTab, closeTab,
}: PaneTabProps) {
  const status = `${tabId}-status`;
  const kind = isWebTab(row) ? 'web' : isFileTab(row) ? 'file' : undefined;
  const title = isFileTab(row) ? row.path : mark ? `${row.title} · ${activityText[mark]}` : row.title;
  return <div className="pane-tab" data-active={row.id === pane.active} data-kind={kind}
    data-dragging={dragging || undefined} role="presentation">
    <button type="button" id={tabId} className="pane-tab-select" role="tab" title={title}
      aria-describedby={mark ? status : undefined} aria-controls={content}
      aria-selected={row.id === pane.active}
      tabIndex={row.id === pane.active ? 0 : -1}
      aria-keyshortcuts="Delete Shift+ArrowLeft Shift+ArrowRight"
      {...grip(row.id)} onClick={() => show(row)}
      onMouseDown={isFileTab(row) ? event => {
        if (event.button === 1) event.preventDefault();
      } : undefined}
      onAuxClick={isFileTab(row) ? event => {
        if (event.button !== 1) return;
        event.preventDefault();
        closeTab(index);
      } : undefined}
      onKeyDown={event => {
        if (event.shiftKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
          event.preventDefault();
          const to = tabStep(view === 'split' ? panes : [pane], pane.id, index, event.key === 'ArrowLeft' ? -1 : 1);
          if (to) move(row.id, to);
          return;
        }
        let next: number;
        switch (event.key) {
          case 'ArrowLeft':
            next = (index - 1 + pane.tabs.length) % pane.tabs.length;
            break;
          case 'ArrowRight':
            next = (index + 1) % pane.tabs.length;
            break;
          case 'Home':
            next = 0;
            break;
          case 'End':
            next = pane.tabs.length - 1;
            break;
          case 'Delete':
            event.preventDefault();
            closeTab(index);
            return;
          default:
            return;
        }
        event.preventDefault();
        show(pane.tabs[next]);
        focusTab(next);
      }}>{mark && <ActivityMark activity={mark} />}<span className="pane-tab-title">{row.title}</span>{tabMark}</button>
    {mark && <span id={status} hidden>{activityText[mark]}</span>}
    <button type="button" className="shell-button shell-icon-button pane-tab-close" aria-label={`关闭 ${row.title}`}
      title={`关闭 ${row.title}`} tabIndex={row.id === pane.active ? 0 : -1} onClick={() => closeTab(index)}><Icon name="close" /></button>
  </div>;
}

function ConversationPane({
  pane, panes, layout, dispatch, connected, view, minPaneWidth, icon: Icon, activity, renderContent, renderFile, renderTabMark, onSaveFile,
  onOpen, onAdd, focusAfter, onRevealElement, move, tabDrag, collapseEdge, collapsed, canvasWidth,
}: ConversationPaneProps) {
  const strip = useRef<HTMLDivElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const active = pane.tabs.find(row => row.id === pane.active);
  const activeSession = isSessionTab(active) ? active : undefined;
  const selected = pane.id === layout.selected;
  const visible = !collapsed && (view === 'split' || selected);
  const canMerge = pane.id !== panes[0].id;
  const canSplit = panes.length < maxPanes;
  const content = `session-content-${pane.id}`;
  const tabId = (index: number) => `session-tab-${pane.id}-${index}`;
  const select = () => dispatch({ type: 'select', pane: pane.id });
  const show = (row: Tab) => isSessionTab(row) ? onOpen(row, pane.id) : dispatch({ type: 'open', row, pane: pane.id });

  useLayoutEffect(() => {
    const bar = strip.current;
    const tab = bar?.querySelector<HTMLElement>('[data-active="true"]');
    if (!bar || !tab || !bar.clientWidth) return;
    // The strip alone: scrollIntoView would move the workspace and the transcript too.
    const rect = tab.getBoundingClientRect();
    const viewport = bar.getBoundingClientRect();
    if (rect.left < viewport.left) bar.scrollLeft += rect.left - viewport.left;
    else if (rect.right > viewport.right) bar.scrollLeft += rect.right - viewport.right;
    if (document.activeElement instanceof HTMLElement && tab.contains(document.activeElement)) {
      onRevealElement(document.activeElement);
    }
  }, [active, pane.tabs, visible]);

  const { drag, grip, keepBar } = tabDrag;
  const over = drag?.over?.pane === pane.id ? drag.over : undefined;
  useEffect(() => {
    const bar = strip.current!;
    bar.addEventListener('touchmove', keepBar, { passive: false });
    return () => bar.removeEventListener('touchmove', keepBar);
  }, [keepBar]);

  const focusTab = (index: number) => {
    const tab = strip.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index];
    if (!tab) return;
    tab.focus({ preventScroll: true });
    onRevealElement(tab);
  };
  function closeTab(index: number) {
    const row = pane.tabs[index];
    const next = row.id === pane.active
      ? (index + 1 < pane.tabs.length ? index + 1 : index - 1)
      : pane.tabs.findIndex(tab => tab.id === pane.active);
    if (next >= 0) focusTab(next);
    else if (add.current) {
      add.current.focus({ preventScroll: true });
      onRevealElement(add.current);
    }
    dispatch({ type: 'close-tab', pane: pane.id, id: row.id });
  }

  function merge() {
    const index = panes.indexOf(pane);
    focusAfter.current = { pane: (panes[index + 1] ?? panes[index - 1]).id, target: '[aria-selected="true"], .pane-tab-add' };
    dispatch({ type: 'merge', pane: pane.id });
  }

  function collapse() {
    focusAfter.current = { pane: pane.id, target: '.pane-collapsed-trigger' };
    dispatch({ type: 'collapse', pane: pane.id, width: canvasWidth, minPaneWidth });
  }

  const collapseButton = collapseEdge && <Button kind="icon" size="small" className="pane-collapse" data-edge={collapseEdge}
    aria-label="收起窗格" title="收起窗格" icon={<PaneFoldIcon side={collapseEdge} collapsed={false} />} onClick={collapse} />;

  return <section className="conversation-pane" id={collapsed ? undefined : `session-pane-${pane.id}`} aria-label="会话窗格"
    hidden={collapsed} data-phone={view === 'phone' || undefined}
    data-selected={selected} data-session={activeSession?.id ?? ''}
    onFocusCapture={select}
    onPointerDownCapture={event => {
      if (event.button === 0) select();
    }}
    onKeyDown={event => {
      if (!isFileTab(active) || !onSaveFile || event.defaultPrevented) return;
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 's') return;
      event.preventDefault();
      onSaveFile(active.path);
    }}>
    <div className="pane-tabbar">
      {collapseEdge === 'left' && collapseButton}
      {view === 'single' && panes.length > 1 && <PaneMenu switcher button={<Icon name="grid" />}>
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
        {pane.tabs.map((row, index): ReactNode => (
          <PaneTab key={row.id} pane={pane} panes={panes} row={row} index={index} view={view} content={content}
            tabId={tabId(index)} icon={Icon} mark={isSessionTab(row) ? activity(row.id) : undefined}
            tabMark={renderTabMark?.(row)} dragging={row.id === drag?.id} grip={grip} show={show} move={move}
            focusTab={focusTab} closeTab={closeTab} />
        )).toSpliced(over?.index ?? 0, 0, over && <span className="pane-drop" key="drop" aria-hidden="true" />)}
      </div>
      <button ref={add} type="button" className="shell-button shell-icon-button pane-tab-add" aria-label={panes.length === 1 ? '新建标签' : '打开会话标签页'}
        title={panes.length === 1 ? '新建标签' : '打开会话标签页'} disabled={!connected || !onAdd} onClick={() => onAdd?.(pane.id)}><Icon name="plus" /></button>
      {connected && view !== 'phone' && (view === 'split' || canMerge) && <PaneMenu button={<Icon name="grid" />}>
        {view === 'split' && (['columns', 'rows'] as const).map(axis => <button key={axis} type="button" className="shell-button" disabled={!canSplit}
          title={!canSplit ? `最多 ${maxPanes} 个窗格` : undefined} onClick={() => {
            focusAfter.current = { pane: layout.nextId, target: '.pane-empty-choose, .pane-tab-add' };
            dispatch({ type: 'split', pane: pane.id, axis });
          }}>{axis === 'columns' ? '左右分屏' : '上下分屏'}</button>)}
        {canMerge && <button type="button" className="shell-button" onClick={merge}><Icon name="close" />关闭当前窗格</button>}
      </PaneMenu>}
      {canMerge && view !== 'phone' && <button type="button" className="shell-button shell-icon-button pane-close" aria-label="关闭窗格" title="关闭窗格" onClick={merge}>
        <Icon name="close" />
      </button>}
      {collapseEdge === 'right' && collapseButton}
    </div>
    <div id={content} className="pane-content" role={active ? 'tabpanel' : undefined}
      aria-labelledby={active ? tabId(pane.tabs.indexOf(active)) : undefined}>
      {!collapsed && (!active || isSessionTab(active)) && renderContent(pane, activeSession)}
      {!collapsed && isFileTab(active) && renderFile?.(pane, active)}
      {/* By id: an iframe loads anew when the tabs' order moves it in the page. */}
      {pane.tabs.filter(isWebTab).sort((a, b) => a.id < b.id ? -1 : 1).map(row => (
        <WebTabView key={row.id} tab={row} active={!collapsed && row.id === pane.active} dispatch={dispatch} />
      ))}
    </div>
  </section>;
}

function PaneDivider({ item, dispatch, canvasWidth, minPaneWidth }: {
  item: DividerPlacement; dispatch: Dispatch<PaneAction>; canvasWidth: number; minPaneWidth: number;
}) {
  const { node } = item;
  const drag = useRef<{ pointer: number; offset: number }>(undefined);
  const marked = useRef<HTMLElement | null>(null);
  const unmark = () => {
    marked.current?.removeAttribute('data-resizing');
    marked.current = null;
  };
  useEffect(() => unmark, []);
  const columns = node.axis === 'columns';
  const resize = (ratio: number) => dispatch({ type: 'resize', split: node.id, ratio, width: canvasWidth, minPaneWidth });
  return <div className="pane-divider" data-axis={node.axis} data-hit={item.hitSide} role="separator" aria-label="调整窗格大小"
    aria-orientation={columns ? 'vertical' : 'horizontal'} aria-valuemin={20} aria-valuemax={80}
    aria-valuenow={Math.round(item.share)} tabIndex={0}
    onPointerDown={event => {
      if (event.button !== 0 || drag.current) return;
      const rect = event.currentTarget.getBoundingClientRect();
      const start = columns ? rect.left : rect.top;
      drag.current = { pointer: event.pointerId, offset: (columns ? event.clientX : event.clientY) - start };
      event.currentTarget.focus({ preventScroll: true });
      event.currentTarget.setPointerCapture(event.pointerId);
      // Marked here, not found by :has(), which would re-style every pane at each streamed change.
      marked.current = event.currentTarget.closest<HTMLElement>('.pane-workspace');
      marked.current?.setAttribute('data-resizing', node.axis);
      event.preventDefault();
    }} onPointerMove={event => {
      const active = drag.current;
      if (active?.pointer !== event.pointerId) return;
      const frame = event.currentTarget.closest('.pane-canvas')!.getBoundingClientRect();
      const point = columns ? event.clientX - frame.left : event.clientY - frame.top;
      const share = item.flex > 0 ? 100 * (point - item.origin - active.offset - item.fixedFirst) / item.flex : item.share;
      resize(share);
    }} onLostPointerCapture={() => {
      drag.current = undefined;
      unmark();
    }}
    onKeyDown={event => {
      const [less, more] = columns ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
      if (![less, more, 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      if (event.key === 'Home') {
        resize(20);
        return;
      }
      if (event.key === 'End') {
        resize(80);
        return;
      }
      resize(item.share + (event.key === less ? -5 : 5));
    }} />;
}

export function SessionPanes(props: Props) {
  const { layout, view, dispatch, minPaneWidth, panelCover = 0 } = props;
  const viewport = useRef<HTMLDivElement>(null);
  const focusAfter = useRef<{ pane: number; target: string }>(undefined);
  const revealed = useRef({ revision: layout.reveal, view });
  const prevCover = useRef(panelCover);
  const savedScrollLeft = useRef<number | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const panes = listPanes(layout.tree);
  const single = view !== 'split' || panes.length === 1;
  const minimumWidth = minSize(layout.tree, 'columns', minPaneWidth);
  const width = !single && minimumWidth > minPaneWidth ? Math.max(size.width, minimumWidth) : size.width;
  const height = single ? size.height : Math.max(size.height, minSize(layout.tree, 'rows', minPaneWidth));
  const overflowX = !single && width > size.width + 1;
  const overflowY = !single && height > size.height + 1;
  const [moved, setMoved] = useState('');
  const move = (id: string, to: TabPlace) => {
    const action = { type: 'move', id, ...to } as const;
    const { tabs } = listPanes(reducePanes(layout, action).tree).find(pane => pane.id === to.pane)!;
    const at = tabs.findIndex(tab => tab.id === id);
    focusAfter.current = { pane: to.pane, target: '[aria-selected="true"]' };
    dispatch(action);
    setMoved(`“${tabs[at].title}”已移到${single ? '' : `窗格 ${panes.findIndex(pane => pane.id === to.pane) + 1} `}第 ${at + 1} 个，共 ${tabs.length} 个`);
  };
  const tabDrag = useTabDrag(move);
  const items = single ? panes.map(node => ({ node, rect: undefined })) : placePanes(layout.tree, width, height, minPaneWidth);
  const collapsible = single ? new Set<number>() : collapsiblePanes(layout.tree);
  const openCount = panes.filter(pane => !pane.collapsed).length;
  const rightmost = rightmostPaneId(layout.tree);

  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el || single) return;
    const measure = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      setSize(previous => previous.width === width && previous.height === height ? previous : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [single]);

  useLayoutEffect(() => {
    const el = viewport.current;
    if (el) {
      if (prevCover.current === 0 && panelCover > 0) savedScrollLeft.current = el.scrollLeft;
      else if (prevCover.current > 0 && panelCover === 0 && savedScrollLeft.current !== null) {
        el.scrollLeft = savedScrollLeft.current;
        savedScrollLeft.current = null;
      }
    }
    prevCover.current = panelCover;
  }, [panelCover]);

  const revealPane = (id: number) => {
    const el = viewport.current;
    const pane = el?.querySelector<HTMLElement>(`#session-pane-${id}`);
    if (!el || !pane || single) return;
    const target = pane.getBoundingClientRect();
    const visible = el.getBoundingClientRect();
    const visibleRight = visible.left + el.clientWidth - panelCover;
    if (target.left < visible.left || target.right > visibleRight) el.scrollLeft += target.left - visible.left;
    if (target.top < visible.top || target.bottom > visible.top + el.clientHeight) el.scrollTop += target.top - visible.top;
  };

  const revealElement = (element: HTMLElement) => {
    const el = viewport.current;
    if (!el || (view !== 'split' && panelCover === 0)) return;
    const target = element.getBoundingClientRect();
    const visible = el.getBoundingClientRect();
    const visibleRight = visible.left + el.clientWidth - panelCover;
    if (target.left < visible.left) el.scrollLeft += target.left - visible.left;
    else if (target.right > visibleRight) el.scrollLeft += target.right - visibleRight;
    if (target.top < visible.top) el.scrollTop += target.top - visible.top;
    else if (target.bottom > visible.top + el.clientHeight) el.scrollTop += target.bottom - (visible.top + el.clientHeight);
  };

  useLayoutEffect(() => {
    if (revealed.current.revision !== layout.reveal || revealed.current.view !== view) {
      revealed.current = { revision: layout.reveal, view };
      revealPane(layout.selected);
      const activeEl = document.activeElement;
      if (activeEl instanceof HTMLElement && viewport.current?.querySelector(`#session-pane-${layout.selected} .pane-tabbar`)?.contains(activeEl)) {
        revealElement(activeEl);
      }
    }
    const pending = focusAfter.current;
    if (!pending || (view !== 'split' && pending.pane !== layout.selected)) return;
    const pane = viewport.current?.querySelector(`#session-pane-${pending.pane}`);
    const target = pane && pending.target.split(', ').map(selector => pane.querySelector<HTMLElement>(selector)).find(Boolean);
    if (!target) return;
    focusAfter.current = undefined;
    target.focus({ preventScroll: true });
    revealElement(target);
  }, [layout.selected, layout.reveal, layout.tree, view]);

  return <div className="pane-workspace" data-single={single} data-split={panes.length > 1} data-tab-drag={tabDrag.drag ? true : undefined}>
    <div ref={viewport} className="pane-viewport" tabIndex={overflowX ? 0 : undefined}
      data-pane-overflow-x={overflowX || undefined} data-pane-overflow-y={overflowY || undefined}
      role="region" aria-label="会话分屏区域">
      <span className="session-sr-only" aria-live="polite">{moved}</span>
      <div className="pane-canvas" style={single ? undefined : { width: overflowX ? width : '100%', height: overflowY ? height : '100%' }}>
        {items.map(item => <div key={item.node.id} className="pane-placement" style={item.rect}
          hidden={view !== 'split' && item.node.id !== layout.selected}>
          {'resizable' in item ? (
            item.resizable ? <PaneDivider item={item} dispatch={dispatch} canvasWidth={width} minPaneWidth={minPaneWidth} />
              : <div className="pane-divider" data-axis={item.node.axis} data-static="true" aria-hidden="true" />
          ) : (() => {
            const collapsed = !single && Boolean(item.node.collapsed);
            const edge = item.node.id === rightmost ? 'right' : 'left';
            return <>
              {collapsed && <CollapsedPane pane={item.node} index={panes.findIndex(pane => pane.id === item.node.id)}
                edge={edge} activity={props.activity} drop={tabDrag.drag?.over?.pane === item.node.id}
                onExpand={() => {
                  focusAfter.current = { pane: item.node.id, target: '.pane-collapse, [aria-selected="true"], .pane-tab-add' };
                  dispatch({ type: 'expand', pane: item.node.id });
                }} />}
              <ConversationPane {...props} pane={item.node} panes={panes} focusAfter={focusAfter} onRevealElement={revealElement}
                move={move} tabDrag={tabDrag} collapsed={collapsed} canvasWidth={width}
                collapseEdge={!single && openCount > 1 && collapsible.has(item.node.id) ? edge : undefined} />
            </>;
          })()}
        </div>)}
      </div>
    </div>
  </div>;
}
