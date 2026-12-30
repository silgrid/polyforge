import type { ComponentType, Ref } from 'react';
import { dateMinute } from '../kit/format.ts';
import { useBackLayer, usePhone } from '../kit/mobile-shell.ts';
import { BackIcon } from '../kit/ui/icons.tsx';

export type PanelIcon = ComponentType<{ name: 'close' | 'refresh' }>;

export const unreadText = (count: number) => count ? `${count} 条未读` : undefined;

const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const dayFormat = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });
export function timeLabel(value: string, short = false) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toDateString() === new Date().toDateString() ? timeFormat.format(date) : short ? dayFormat.format(date) : dateMinute(date);
}

export function Unread({ count, note = unreadText(count) }: { count: number; note?: string }) {
  return <span className="team-messages-unread" title={note} aria-hidden="true">{count > 99 ? '99+' : count}</span>;
}

export function WorkItemLink({ id, open }: { id: string; open: (id: string) => void }) {
  return <button type="button" className="shell-button team-messages-link team-messages-ref" title={`打开工单 ${id}`} onClick={() => open(id)}>{id}</button>;
}

export function ListRow({ name, title, at, sub, unread = 0, note = unreadText(unread), pressed, onSelect, ref }: {
  name: string; title?: string; at?: string; sub?: string; unread?: number; note?: string; pressed: boolean; onSelect: () => void; ref?: Ref<HTMLButtonElement>;
}) {
  return <button ref={ref} type="button" className="pf-list-row team-messages-row" aria-label={name} title={title}
    aria-description={note} aria-pressed={pressed} onClick={onSelect}>
    <strong title={title ? `${name} · ${title}` : name}>{name}</strong>
    {at && <time dateTime={at} title={at}>{timeLabel(at, true)}</time>}
    {sub && <small>{sub}</small>}
    {unread > 0 && <Unread count={unread} note={note} />}
  </button>;
}

export function RefreshButton({ icon: Icon, label, disabled, onRefresh }: { icon: PanelIcon; label: string; disabled?: boolean; onRefresh: () => void }) {
  return <button type="button" className="shell-button shell-icon-button" aria-label={label} title="刷新" disabled={disabled}
    onClick={onRefresh}><Icon name="refresh" /></button>;
}

export function BackToList({ open, onBack, ref }: { open: boolean; onBack: () => void; ref: Ref<HTMLButtonElement> }) {
  const phone = usePhone();
  useBackLayer('panel-level', open, () => {
    if (!matchMedia('(max-width: 700px)').matches) return false;
    onBack();
  });
  return <button ref={ref} className={phone ? 'shell-button shell-icon-button team-messages-back' : 'shell-button team-messages-link'} type="button"
    aria-label="返回列表" title="返回列表" onClick={onBack}><BackIcon />{!phone && '返回列表'}</button>;
}
