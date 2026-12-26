import { useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import type { Session } from '@polyforge/contract';
import { pickerRows, readableTitle } from './pane-picker.ts';
import type { MenuWorkspace } from './PanePicker.tsx';

/** So many sessions are found by looking; more get a search. */
const searchedFrom = 9;
const edge = 8, gap = 6;
/** On a screen where seven tenths are less than this the popover takes all there is, and scrolls as a whole. */
const lowScreen = 320;

/**
 * Picks a session for some messages, or a new one, at the button pressed: a top-layer popover as SessionPopover's, which
 * the message's own button opens. It closes with Esc, a press outside or `onClose`, and the focus goes back to `anchor`.
 */
export function SessionPickPopover({ anchor, title, count, more, rows, empty, describe, workspaces, disabled, notes, onOpen, onCreate, onAddWorkspace, onClose }: {
  anchor: HTMLElement; title: string;
  /** How many messages go along; `more`: goes back to pick more of them. */
  count: number; more?: () => void;
  rows: Session[];
  /** Why `rows` is empty. */
  empty: string;
  describe: (row: Session) => string;
  /** Where a new session may start; undefined while they are not read. */
  workspaces: MenuWorkspace[] | undefined;
  /** No session starts now. */
  disabled: boolean;
  /** Under the choices: what is under way, what went wrong. */
  notes?: ReactNode;
  /** `wish`: what the owner wants done with the messages. */
  onOpen: (row: Session, wish: string) => void; onCreate: (path: string, wish: string) => void;
  onAddWorkspace: () => void; onClose: () => void;
}) {
  const [wish, setWish] = useState('');
  const [term, setTerm] = useState('');
  const [starting, setStarting] = useState(false);
  const popup = useRef<HTMLDivElement>(null);
  const latestClose = useRef(onClose);
  latestClose.current = onClose;

  useLayoutEffect(() => {
    const box = popup.current!;
    // The side it opened on stays its side while a search makes it shorter.
    let above: boolean | undefined;
    const place = () => {
      // What a phone's keyboard leaves of the screen: the Android app's shrinks no viewport, the page has its height.
      const seen = window.visualViewport, keyboard = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--pf-keyboard-inset')) || 0;
      const top = (seen?.offsetTop ?? 0) + edge, bottom = Math.min((seen?.offsetTop ?? 0) + (seen?.height ?? innerHeight), innerHeight - keyboard) - edge;
      box.style.maxHeight = `${Math.min(Math.max(innerHeight * .7, lowScreen), bottom - top)}px`;
      const button = anchor.getBoundingClientRect(), { width, height } = box.getBoundingClientRect();
      above ??= button.bottom + gap + height > bottom && button.top - gap - height >= top;
      const wanted = above ? button.top - gap - height : button.bottom + gap;
      box.style.top = `${Math.max(top, Math.min(wanted, bottom - height))}px`;
      box.style.left = `${Math.max(edge, Math.min(button.left, innerWidth - width - edge))}px`;
    };
    box.showPopover();
    place();
    // A finger's keyboard comes only when a field is touched.
    if (matchMedia('(pointer: coarse)').matches) box.focus({ preventScroll: true });
    else box.querySelector('input')?.focus({ preventScroll: true });
    const resize = new ResizeObserver(place);
    resize.observe(box);
    const scrolled = (event: Event) => { if (!box.contains(event.target as Node)) place(); };
    addEventListener('scroll', scrolled, true);
    addEventListener('resize', place);
    visualViewport?.addEventListener('resize', place);
    visualViewport?.addEventListener('scroll', place);
    return () => {
      resize.disconnect();
      removeEventListener('scroll', scrolled, true);
      removeEventListener('resize', place);
      visualViewport?.removeEventListener('resize', place);
      visualViewport?.removeEventListener('scroll', place);
      const held = box.contains(document.activeElement) || document.activeElement === document.body;
      if (box.matches(':popover-open')) box.hidePopover();
      // A press on another field keeps the focus it took.
      if (held && anchor.isConnected) anchor.focus({ preventScroll: true });
    };
  }, [anchor]);
  useLayoutEffect(() => {
    if (starting) popup.current?.querySelector<HTMLElement>('.session-pick-rows button')?.focus({ preventScroll: true });
  }, [starting]);

  function onKeyDown(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const choices = [...popup.current!.querySelectorAll<HTMLElement>('[data-choice]:not(:disabled)')];
      const at = choices.indexOf(document.activeElement as HTMLElement), down = event.key === 'ArrowDown';
      choices[at < 0 ? (down ? 0 : choices.length - 1) : (at + (down ? 1 : -1) + choices.length) % choices.length]?.focus();
    }
  }

  const choice = (key: string, name: string, note: string, run: () => void, tip = name) => <button key={key} type="button" data-choice className="shell-button" title={tip}
    onClick={run}><strong>{name}</strong><small>{note}</small></button>;
  const { live } = pickerRows(rows, term, describe);
  const start = () => { if (workspaces?.length === 1) onCreate(workspaces[0]!.path, wish); else setStarting(true); };
  return <div ref={popup} popover="auto" role="dialog" aria-label={title} tabIndex={-1} className="session-pick" onKeyDown={onKeyDown}
    onToggle={event => { if (event.currentTarget === event.target && event.newState === 'closed') latestClose.current(); }}>
    {starting ? <>
      <div className="session-pick-head"><span>在哪个工作空间新建？</span><button type="button" className="shell-button" onClick={() => setStarting(false)}>返回</button></div>
      <div className="session-pick-rows">{workspaces?.length ? workspaces.map(item => choice(item.path, item.name, item.projects, () => onCreate(item.path, wish), item.path))
        : <><p>这台主机还没有工作空间，添加后才能在工作空间里新建会话。</p>{choice('add', '去设置添加工作空间', '', onAddWorkspace)}</>}</div>
    </> : <>
      <div className="session-pick-head"><span>带上 {count} 条消息</span>{more && <button type="button" className="shell-button" onClick={more}>再选几条</button>}</div>
      <input aria-label="想怎么处理" placeholder="想怎么处理（可以不填）" value={wish} onChange={event => setWish(event.target.value)} />
      <h3>{title}</h3>
      {rows.length >= searchedFrom && <input type="search" aria-label="搜索会话" placeholder="搜索会话" value={term} onChange={event => setTerm(event.target.value)} />}
      <div className="session-pick-rows" data-many={live.length > 2 || undefined}>
        {live.map(row => choice(row.id, readableTitle(row.title), describe(row), () => onOpen(row, wish), row.title))}
        {!live.length && <p>{rows.length ? '没有匹配的会话' : empty}</p>}
      </div>
      <button type="button" data-choice className="shell-button session-pick-new" disabled={disabled || !workspaces} onClick={start}><span aria-hidden="true">＋</span>新建会话</button>
    </>}
    {notes}
  </div>;
}
