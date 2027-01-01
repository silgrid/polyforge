import { useLayoutEffect, useRef, useState } from 'react';
import type { ComponentType, ReactNode, RefObject } from 'react';
import { errorText } from '@polyforge/contract';
import type { Session, SystemNotice, SystemNotices as Listing } from '@polyforge/contract';
import { useReadAgain } from '../kit/after-outage.ts';
import { connectionLost, hostJson } from '../kit/host-login.ts';
import { placePopover, useMenu } from '../kit/menu.ts';
import { usePhone } from '../kit/mobile-shell.ts';
import { usePoll } from '../kit/poll.ts';
import { ListNote } from '../kit/ReadFailure.tsx';
import { SafeSessionMarkdown } from '../kit/SafeSessionMarkdown.tsx';
import type { WorkItemPlace } from '../kit/work-ref.ts';
import { BackIcon } from '../kit/ui/icons.tsx';
import { Button, useClosed } from '../kit/ui/index.ts';
import { timeLabel } from './parts.tsx';
import './system-notices.css';

const endpoint = '/api/notices';

type Opening = {
  findWorkItem: (place: { wi: string } & WorkItemPlace) => Promise<() => void>;
  findSession: (id: string) => Session | undefined;
  onOpenSession: (row: Session, letter?: string) => void;
  onOpenAutomation: (id: string) => void;
};

export function SystemNotices({ icon: Icon, blocked, ...opening }: Opening & { icon: ComponentType<{ name: 'bell' }>; blocked?: string }) {
  const [notices, setNotices] = useState<SystemNotice[]>();
  const [error, setError] = useState<string>();
  const [asked, setAsked] = useState(0);
  const again = () => setAsked(count => count + 1);
  const lost = useReadAgain(again);
  const { id, open, setOpen, root, popup, triggerProps } = useMenu('.system-notice', (rows, byKey) => { if (byKey) rows[0]?.focus(); });
  const enabled = blocked === undefined;
  usePoll(async signal => {
    try {
      setNotices((await hostJson(endpoint, { signal }) as Listing).notices);
      setError(undefined);
    } catch (caught) {
      if (signal.aborted) return;
      if (connectionLost(caught)) lost();
      setError(errorText(caught));
    }
  }, enabled ? 15_000 : undefined, [enabled, asked], enabled);
  const unread = enabled ? notices?.filter(notice => !notice.read).length ?? 0 : 0;

  function read({ id, read }: SystemNotice) {
    if (read) return;
    const mark = (read: boolean) => setNotices(rows => rows?.map(row => row.id === id ? { ...row, read } : row));
    mark(true);
    hostJson(`${endpoint}/${encodeURIComponent(id)}/read`, { method: 'POST' }).catch(() => mark(false));
  }

  return <div ref={root} className="system-notices-menu">
    <button {...triggerProps} className="shell-button shell-icon-button shell-side-tool" title="系统通知"
      aria-label={unread ? `系统通知，${unread} 条没读` : '系统通知'}><Icon name="bell" />
      {unread > 0 && <span className="shell-tool-attention-count" aria-hidden="true">{unread > 99 ? '99+' : unread}</span>}</button>
    {open && <NoticesPopover id={id} popup={popup} anchor={root} onClose={() => setOpen(false)} onRead={read} {...opening}
      notices={enabled ? notices : undefined} note={blocked !== undefined ? <p className="system-notices-empty">{blocked}</p>
        : error !== undefined ? <ListNote className="system-notices-empty" kind="error" failure={{ reason: error }} retry={() => { setError(undefined); again(); }}>无法读取系统通知。</ListNote>
        : !notices ? <ListNote className="system-notices-empty" kind="loading">正在读取…</ListNote>
        : !notices.length && <p className="system-notices-empty">没有通知</p>} />}
  </div>;
}

function NoticesPopover({
  id, popup, anchor, notices, note, onClose, onRead, findWorkItem, findSession, onOpenSession, onOpenAutomation,
}: Opening & {
  id: string; popup: RefObject<HTMLDivElement | null>; anchor: RefObject<HTMLDivElement | null>;
  notices?: SystemNotice[]; note: ReactNode; onClose: () => void; onRead: (notice: SystemNotice) => void;
}) {
  const [shown, setShown] = useState<{ notice: SystemNotice; why?: string }>();
  const [opening, setOpening] = useState(false);
  const left = useRef<string>(undefined);
  const closed = useClosed();
  const phone = usePhone();
  useLayoutEffect(() => placePopover(popup.current!, anchor.current!, { gap: 6, maxWidth: phone ? Infinity : 380 }), []);

  async function visit(notice: SystemNotice) {
    const { place } = notice;
    onRead(notice);
    left.current = notice.id;
    if (!place) return setShown({ notice });
    if ('session' in place) {
      const row = findSession(place.session);
      if (!row) return setShown({ notice, why: '写信的会话已经不在了，打不开。' });
      onClose();
      return onOpenSession(row, place.letter);
    }
    if ('automation' in place) {
      onClose();
      return onOpenAutomation(place.automation);
    }
    setOpening(true);
    try {
      const show = await findWorkItem(place);
      if (closed.current) return;
      onClose();
      show();
    } catch (caught) { setShown({ notice, why: errorText(caught) }); } finally { setOpening(false); }
  }

  const { title, reason, at, letter, why = shown?.why } = shown?.notice ?? {};
  const reader = letter?.reader ? findSession(letter.reader) : undefined;
  return <div ref={popup} id={id} popover="manual" role="region" className="system-notices" aria-label="系统通知" data-phone={phone || undefined}
    onToggle={event => { if (event.newState === 'closed') onClose(); }}>
    {shown ? <>
      <header><button type="button" className="shell-button" data-back-action="" autoFocus onClick={() => setShown(undefined)}><BackIcon />回到列表</button></header>
      <div className="system-notice-detail">
        <h3>{title}</h3>
        <p>{reason}</p>
        {why && <p>{why}</p>}
        <p className="system-notice-who">{[letter && `${letter.from ?? ''}${letter.to ? `写给${letter.to}` : ''}`, timeLabel(letter?.at ?? at!)].filter(Boolean).join(' · ')}</p>
        {letter && <div className="system-notice-letter">{letter.text === undefined ? '正文在电脑上看' : <SafeSessionMarkdown text={letter.text} asWritten />}</div>}
        {reader && <Button size="small" onClick={() => { onClose(); onOpenSession(reader); }}>打开收信的会话</Button>}
      </div>
    </> : <>
      <header><h2>系统通知</h2></header>
      {note}
      {Boolean(notices?.length) && <ul>{notices!.map(notice => <li key={notice.id}>
        <button type="button" className="system-notice" data-read={notice.read} disabled={opening} autoFocus={notice.id === left.current} onClick={() => void visit(notice)}>
          <i>{!notice.read && <span className="shell-visually-hidden">没读</span>}</i>
          <strong>{notice.title}</strong><time dateTime={notice.at} title={notice.at}>{timeLabel(notice.at, true)}</time>
          <span>{notice.reason}</span></button></li>)}</ul>}
    </>}
  </div>;
}
