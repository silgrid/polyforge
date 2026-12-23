import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { ComponentType, KeyboardEvent, PointerEvent } from 'react';
import type { Session } from '@polyforge/contract';
import { pickerRows, readableTitle } from './pane-picker.ts';
import { Button } from '../kit/ui/Button.tsx';

// A split pane's empty state (App.tsx): 「选择会话」's dialog and the 「新建会话」 menu beside it.

type PickerIcon = ComponentType<{ name: 'session' | 'arrow' | 'search' | 'plus' | 'chevron' | 'workspace' }>;

/**
 * 「在当前窗格打开会话」's body: a search over the sessions, each row a title of at most two lines over one line of
 * workspace · Harness · status, so a long title grows its own row and never covers the next.
 */
export function SessionPicker({ rows, empty = '暂无会话', removedWorkspaceTitle, describe, status, onOpen, icon: Icon }: {
  rows: Session[];
  /** Why `rows` is empty. */
  empty?: string;
  removedWorkspaceTitle: string;
  /** Workspace · Harness. */
  describe: (row: Session) => string;
  /** Where else it is open (「已在窗格 2 打开」), if anywhere. */
  status: (row: Session) => string | undefined;
  onOpen: (row: Session) => void;
  icon: PickerIcon;
}) {
  const [term, setTerm] = useState('');
  const { live, deleted } = pickerRows(rows, term, describe);
  const row = (item: Session) => {
    const note = status(item);
    return <button type="button" className="shell-button" key={item.id} title={item.title} onClick={() => onOpen(item)}>
      <Icon name="session" /><span><strong>{readableTitle(item.title)}</strong>
        <small>{describe(item)}{note && ` · ${note}`}</small></span><Icon name="arrow" />
    </button>;
  };
  return <div className="pane-session-picker">
    <label className="pane-session-search"><Icon name="search" />
      <input type="search" aria-label="搜索会话" placeholder="搜索会话" value={term} onChange={event => setTerm(event.target.value)} /></label>
    <div className="pane-session-rows">
      {live.map(row)}
      {deleted.length > 0 && <section aria-label={removedWorkspaceTitle}>
        <h3>{removedWorkspaceTitle}</h3>
        {deleted.map(row)}
      </section>}
      {!live.length && !deleted.length && <p className="muted">{rows.length ? '没有匹配的会话' : empty}</p>}
    </div>
  </div>;
}

/** A workspace the menu offers: its projects already read as one line (「未配置项目」 when none). */
export type MenuWorkspace = { path: string; name: string; projects: string };

/**
 * 「新建会话」 beside 「选择会话」: one workspace starts the session at once; more open a menu of them (on hover, a click,
 * or ↓ / Enter / Space from the keyboard), and none open a menu that sends the owner to 设置 to add one. `workspaces`
 * undefined: not read yet, so the button waits rather than guess.
 */
export function NewSessionMenu({ workspaces, disabled, onCreate, onAddWorkspace, icon: Icon }: {
  workspaces: MenuWorkspace[] | undefined;
  disabled: boolean;
  onCreate: (path: string) => void;
  onAddWorkspace: () => void;
  icon: PickerIcon;
}) {
  const [open, setOpen] = useState<'hover' | 'click' | 'keys'>();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const leave = useRef<ReturnType<typeof setTimeout>>(undefined);
  const menuId = useId();
  const items = () => [...menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []];
  const off = disabled || !workspaces;

  // The menu sits in the top layer, so a pane's scrolling or clipping never cuts it; it opens under the button, or over
  // it when the window has no room below.
  useLayoutEffect(() => {
    const popup = menu.current;
    if (!open || !popup || !button.current) return;
    if (!popup.matches(':popover-open')) popup.showPopover();
    const place = () => {
      const anchor = button.current!.getBoundingClientRect();
      const { width, height } = popup.getBoundingClientRect();
      const below = anchor.bottom + 4 + height <= innerHeight - 8 || anchor.top - 4 - height < 8;
      popup.style.left = `${Math.max(8, Math.min(anchor.left, innerWidth - width - 8))}px`;
      popup.style.top = `${below ? anchor.bottom + 4 : anchor.top - 4 - height}px`;
    };
    place();
    if (open === 'keys') items()[0]?.focus({ preventScroll: true });
    addEventListener('resize', place);
    addEventListener('scroll', place, true);
    return () => {
      removeEventListener('resize', place);
      removeEventListener('scroll', place, true);
      if (popup.matches(':popover-open')) popup.hidePopover();
    };
  }, [open]);
  // A press outside closes it.
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => { if (!root.current?.contains(event.target as Node)) setOpen(undefined); };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [open]);
  useEffect(() => () => clearTimeout(leave.current), []);
  useEffect(() => { if (off) setOpen(undefined); }, [off]);

  const single = workspaces?.length === 1 ? workspaces[0] : undefined;
  if (single) {
    return <Button kind="secondary" size="small" className="pane-empty-new" icon={<Icon name="plus" />} disabled={off}
      title={`在 ${single.name} 新建会话`} onClick={() => onCreate(single.path)}>新建会话</Button>;
  }
  const close = (refocus: boolean) => {
    setOpen(undefined);
    if (refocus) button.current?.focus({ preventScroll: true });
  };
  const hover = (event: PointerEvent, entering: boolean) => {
    if (event.pointerType !== 'mouse' || off) return;
    clearTimeout(leave.current);
    if (entering) setOpen(current => current ?? 'hover');
    // The pointer crosses the gap to the menu: a moment's grace.
    else leave.current = setTimeout(() => setOpen(current => current === 'hover' ? undefined : current), 250);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLElement);
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      if (!open) { setOpen('keys'); return; }
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? list.length - 1
        : at < 0 ? (event.key === 'ArrowDown' ? 0 : list.length - 1) : (at + (event.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length;
      list[next]?.focus({ preventScroll: true });
    } else if (event.key === 'Tab' && open) setOpen(undefined);
  };
  const choose = (run: () => void) => {
    close(false);
    run();
  };
  return <div ref={root} className="pane-new-session" onPointerEnter={event => hover(event, true)} onPointerLeave={event => hover(event, false)}
    onKeyDown={onKeyDown}>
    <Button ref={button} kind="secondary" size="small" className="pane-empty-new" icon={<Icon name="plus" />} disabled={off}
      aria-haspopup="menu" aria-expanded={Boolean(open)} aria-controls={menuId}
      // A click pins a menu the pointer opened, and closes one it pinned.
      onClick={event => setOpen(current => current === 'hover' ? 'click' : current ? undefined : event.detail === 0 ? 'keys' : 'click')}>
      新建会话<Icon name="chevron" /></Button>
    <div ref={menu} id={menuId} popover="manual" className="pane-new-session-menu" role="menu"
      aria-label={workspaces?.length ? '选择工作空间新建会话' : '还没有工作空间'}>
      {workspaces?.length ? workspaces.map(item => <button key={item.path} type="button" role="menuitem" tabIndex={-1} className="shell-button"
        title={item.path} onClick={() => choose(() => onCreate(item.path))}>
        <Icon name="workspace" /><span><strong>{item.name}</strong><small>{item.projects}</small></span>
      </button>) : <>
        <p className="pane-new-session-note">这台主机还没有工作空间，添加后才能在工作空间里新建会话。</p>
        <button type="button" role="menuitem" tabIndex={-1} className="shell-button" onClick={() => choose(onAddWorkspace)}>
          <Icon name="plus" /><span><strong>去设置添加工作空间</strong></span></button>
      </>}
    </div>
  </div>;
}
