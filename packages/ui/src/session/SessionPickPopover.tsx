import { useLayoutEffect, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { flushSync } from 'react-dom';
import type { Session } from '@polyforge/contract';
import { pickerGroups, pickerRows, readableTitle } from './pane-picker.ts';
import type { PickerPlace } from './pane-picker.ts';
import type { MenuWorkspace } from './PanePicker.tsx';

const listed = 10;
const edge = 8, gap = 6;
const lowScreen = 320;

export function SessionPickPopover({ anchor, title, head, asks = '想说什么', count, more, rows, last, empty, describe, place, workspaces, disabled, notes, onOpen, onCreate, onAddWorkspace, onClose }: {
  anchor: HTMLElement; title: string;
  head?: string; asks?: string;
  count?: number; more?: () => void;
  rows: Session[];
  last?: string;
  empty: string;
  describe: (row: Session) => string;
  place: (row: Session) => PickerPlace;
  workspaces: MenuWorkspace[] | undefined;
  disabled: boolean;
  notes?: ReactNode;
  onOpen: (row: Session, wish: string) => void; onCreate: (path: string, wish: string) => void;
  onAddWorkspace: () => void; onClose: () => void;
}) {
  const [wish, setWish] = useState('');
  const [term, setTerm] = useState('');
  const [shown, setShown] = useState<Record<string, number>>({});
  const [starting, setStarting] = useState(false);
  const popup = useRef<HTMLDivElement>(null);
  const latestClose = useRef(onClose);
  latestClose.current = onClose;

  useLayoutEffect(() => {
    const box = popup.current!;
    let above: boolean | undefined, button = anchor.getBoundingClientRect();
    const place = () => {
      const seen = window.visualViewport, keyboard = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--pf-keyboard-inset')) || 0;
      const top = (seen?.offsetTop ?? 0) + edge, bottom = Math.min((seen?.offsetTop ?? 0) + (seen?.height ?? innerHeight), innerHeight - keyboard) - edge;
      box.style.maxHeight = `${Math.min(Math.max(innerHeight * .7, lowScreen), bottom - top)}px`;
      if (anchor.isConnected) button = anchor.getBoundingClientRect();
      const { width, height } = box.getBoundingClientRect();
      above ??= button.bottom + gap + height > bottom && button.top - gap - height >= top;
      const wanted = above ? button.top - gap - height : button.bottom + gap;
      box.style.top = `${Math.max(top, Math.min(wanted, bottom - height))}px`;
      box.style.left = `${Math.max(edge, Math.min(button.left, innerWidth - width - edge))}px`;
    };
    box.showPopover();
    place();
    // A focused field would bring up a touch screen's keyboard.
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
  const live = pickerRows(rows, term, describe).live, before = live.find(row => row.id === last);
  const groups = pickerGroups(live, place).map(group => ({ ...group, rows: group.rows.filter(row => row !== before) })).filter(group => group.rows.length);
  const start = () => { if (workspaces?.length === 1) onCreate(workspaces[0]!.path, wish); else setStarting(true); };
  return <div ref={popup} popover="auto" role="dialog" aria-label={title} tabIndex={-1} className="session-pick" onKeyDown={onKeyDown}
    onToggle={event => { if (event.currentTarget === event.target && event.newState === 'closed') latestClose.current(); }}>
    {starting ? <>
      <div className="session-pick-head"><span>在哪个工作空间新建？</span><button type="button" className="shell-button" onClick={() => setStarting(false)}>返回</button></div>
      <div className="session-pick-rows">{workspaces?.length ? workspaces.map(item => choice(item.path, item.name, item.projects, () => onCreate(item.path, wish), item.path))
        : <><p>这台主机还没有工作空间，添加后才能在工作空间里新建会话。</p>{choice('add', '去设置添加工作空间', '', onAddWorkspace)}</>}</div>
    </> : <>
      {count !== undefined && <div className="session-pick-head"><span>带上 {count} 条消息</span>{more && <button type="button" className="shell-button" onClick={more}>再选几条</button>}</div>}
      {head && <div className="session-pick-head"><span>{head}</span></div>}
      <input aria-label={asks} placeholder={`${asks}（可以不填）`} value={wish} onChange={event => setWish(event.target.value)} />
      <h3>{title}</h3>
      {rows.length > 0 && <input type="search" aria-label="搜索会话" placeholder="搜索会话" value={term} onChange={event => { setTerm(event.target.value); setShown({}); }} />}
      <div className="session-pick-rows" data-many={live.length > 2 || undefined}>
        {before && choice(before.id, readableTitle(before.title), `上次 · ${describe(before)}`, () => onOpen(before, wish), before.title)}
        {groups.map(({ key, name, rows: all }) => {
          const most = shown[key] ?? listed;
          return <section key={key} aria-label={name}>
            <h4><span>{name}</span><small>{all.length}</small></h4>
            {all.slice(0, most).map(row => choice(row.id, readableTitle(row.title), place(row).note, () => onOpen(row, wish), row.title))}
            {all.length > most && <button type="button" data-choice className="shell-button session-pick-more" onClick={event => {
              const above = event.currentTarget.previousElementSibling!;
              flushSync(() => setShown({ ...shown, [key]: most + listed }));
              (above.nextElementSibling as HTMLElement).focus();
            }}><span aria-hidden="true">…</span><small>还有 {all.length - most} 个</small></button>}
          </section>;
        })}
        {!live.length && <p>{rows.length ? '没有匹配的会话' : empty}</p>}
      </div>
      <button type="button" data-choice className="shell-button session-pick-new" disabled={disabled || !workspaces} onClick={start}><span aria-hidden="true">＋</span>新建会话</button>
    </>}
    {notes}
  </div>;
}
