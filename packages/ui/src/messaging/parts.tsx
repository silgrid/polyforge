// What both tabs of the messages panel show alike: a list row, an unread count, a ticket's link, a time.
import type { ComponentType, Ref } from 'react';
import { dateMinute } from '../kit/format.ts';

export type PanelIcon = ComponentType<{ name: 'close' | 'refresh' }>;

export const unreadText = (count: number) => count ? `${count} 条未读` : undefined;

const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const dayFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });
export function timeLabel(value: string, short = false) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toDateString() === new Date().toDateString() ? timeFormat.format(date) : short ? dayFormat.format(date) : dateMinute(date);
}

export function Unread({ count }: { count: number }) {
  return <span className="team-messages-unread" title={unreadText(count)} aria-hidden="true">{count > 99 ? '99+' : count}</span>;
}

export function WorkItemLink({ id, label = id, open, inline = false }: { id: string; label?: string; open: (id: string) => void; inline?: boolean }) {
  return <button type="button" className={inline ? 'team-messages-inline-ref' : 'shell-button team-messages-link team-messages-ref'}
    title={label === id ? `打开工单 ${id}` : '打开工单'} onClick={() => open(id)}>{label}</button>;
}

/** One row of either tab's list: a name and a time, under them one line of text and the unread count. */
export function ListRow({ name, title, at, sub, unread = 0, pressed, onSelect, ref }: {
  name: string; title?: string; at?: string; sub?: string; unread?: number; pressed: boolean; onSelect: () => void; ref?: Ref<HTMLButtonElement>;
}) {
  return <button ref={ref} type="button" className="shell-button team-messages-row" aria-label={name} title={title}
    aria-description={unreadText(unread)} aria-pressed={pressed} onClick={onSelect}>
    <strong title={title ? `${name} · ${title}` : name}>{name}</strong>
    {at && <time dateTime={at} title={at}>{timeLabel(at, true)}</time>}
    {sub && <small>{sub}</small>}
    {unread > 0 && <Unread count={unread} />}
  </button>;
}

export function RefreshButton({ icon: Icon, label, disabled, onRefresh }: { icon: PanelIcon; label: string; disabled?: boolean; onRefresh: () => void }) {
  return <button type="button" className="shell-button shell-icon-button" aria-label={label} title="刷新" disabled={disabled}
    onClick={onRefresh}><Icon name="refresh" /></button>;
}
