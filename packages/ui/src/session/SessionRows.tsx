import { useEffect, useId, useRef, useState } from 'react';
import { harnessLabel } from '@polyforge/contract';
import type { Session } from '@polyforge/contract';
import { RailMenu, type RailIcon } from '../kit/RailMenu.tsx';
import { activityText } from './session-activity.ts';
import type { SessionActivity } from './session-activity.ts';
import { InlineField } from '../kit/settings/inline.tsx';
import { absoluteTime, relativeTime, useNow } from '../kit/session-time.ts';

// The sidebar's session rows, after pi-web's session list (components/SessionSidebar.tsx SessionItem): the title over
// the time of its latest message, its message count and its Harness, a status before the title — a spinner while it runs
// (muted while only background work runs), amber while it waits for an answer, a green dot for messages the owner has not
// seen (ActivityMark, the session's tab shows the same) — and, on hover, a 「⋯」 menu to rename it in place, make it public to
// teammates, archive it or delete it. An archived row (the 已归档 list) offers 恢复 instead.

/**
 * A session's status mark (session-activity.ts): a spinner while it runs, amber while it waits for an answer, a green
 * dot for messages not seen yet. Hidden from a screen reader: the row or tab it sits in describes it (activityText).
 */
export function ActivityMark({ activity }: { activity: SessionActivity }) {
  if (activity === 'running' || activity === 'background') {
    return <svg className="shell-session-status shell-session-spinner" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2.8" strokeLinecap="round" data-activity={activity} aria-hidden="true"><path d="M21 12a9 9 0 1 1-3.8-7.4" /></svg>;
  }
  if (activity === 'awaiting') {
    return <svg className="shell-session-status" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="round" data-activity="awaiting" aria-hidden="true">
      <path d="M8 1.8a6.2 6.2 0 1 0 0 12.4A6.2 6.2 0 0 0 8 1.8ZM6.3 6.2a1.8 1.8 0 1 1 2.4 1.7c-.5.2-.7.6-.7 1.1v.4M8 11.4h.01" /></svg>;
  }
  return <span className="shell-session-status shell-session-unread" data-activity="unread" aria-hidden="true" />;
}

/** The row's status slot before the title: its mark, or for a plain session its icon. */
function SessionStatus({ activity, icon: Icon }: { activity?: SessionActivity; icon: RailIcon }) {
  return activity ? <ActivityMark activity={activity} /> : <span className="shell-session-status"><Icon name="session" /></span>;
}

type SessionRowActions =
  /** `busy`: why it cannot be archived now (it runs); a running one can be renamed, and deleted after it is stopped. */
  | { kind: 'listed'; onRename: (name: string) => Promise<void>; onArchive: () => void; onDelete: () => void; onPublish: (shared: boolean) => void; busy?: string }
  | { kind: 'archived'; onRestore: () => void }
  | { kind: 'none' };

export function SessionRow({ row, icon, current, activity, onOpen, actions }: {
  row: Session; icon: RailIcon; current: boolean; activity?: SessionActivity; onOpen: () => void; actions: SessionRowActions;
}) {
  const [renaming, setRenaming] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);
  const descriptionId = useId();
  const now = useNow();
  const harness = row.harness === 'pi' ? 'pi' : harnessLabel(row.harness);
  const at = row.lastMessageAt;
  // The line under the title is cut in a narrow sidebar: its tooltip and the row's description have it whole.
  const ago = at === undefined ? undefined : relativeTime(at, now);
  const facts = [ago, row.messageCount !== undefined && `${row.messageCount} 条消息`, harness].filter(Boolean).join(' · ');

  useEffect(() => {
    // The name starts selected, as pi-web's rename does (the field took the focus as it opened).
    if (renaming) field.current?.querySelector('input')?.select();
    else if (refocus.current) {
      refocus.current = false;
      button.current?.focus();
    }
  }, [renaming]);

  function stopRenaming(focusRow: boolean) {
    refocus.current = focusRow;
    setRenaming(false);
  }

  const status = <SessionStatus activity={activity} icon={icon} />;
  const listed = actions.kind === 'listed' ? actions : undefined;
  return <div className="shell-session-item" data-current={current || undefined} data-renaming={renaming || undefined}>
    {renaming && listed ? <div ref={field} className="shell-session-rename pf-inline-scope">
      {status}
      {/* In place, as 设置's fields: Enter saves, Esc or focus leaving cancels; an empty name goes back to the first message. */}
      <InlineField adding autoFocus layout="bare" label="会话名称" value={row.title} maxLength={200}
        placeholder="留空则用首条消息命名" onCancel={left => stopRenaming(!left)}
        onSave={async name => {
          if (name !== row.title) await listed.onRename(name);
          stopRenaming(true);
        }} />
    </div> : <button ref={button} type="button" className="shell-button shell-session-row" aria-current={current ? 'true' : undefined}
      title={row.title} aria-label={`${row.title} ${harnessLabel(row.harness)}${row.archived ? ' · 已归档' : ''}`}
      aria-describedby={descriptionId} onClick={onOpen}>
      {status}
      <span className="shell-session-text">
        <span className="shell-session-title">{row.title}</span>
        <small className="shell-session-meta" title={facts}>
          {at !== undefined && <><time dateTime={new Date(at).toISOString()} title={`最新消息：${absoluteTime(at)}`}>{ago}</time> · </>}
          {row.messageCount !== undefined && <>{row.messageCount} 条 · </>}{harness}</small>
      </span>
      <span id={descriptionId} className="shell-visually-hidden">{activity ? `${facts} · ${activityText[activity]}` : facts}</span>
    </button>}
    {listed && !renaming && <RailMenu icon={icon} label={`${row.title} 会话菜单`} note={listed.busy} items={[
      { label: '重命名', run: () => setRenaming(true) },
      { label: '公开给队友', checked: row.public === true, run: () => listed.onPublish(!row.public) },
      { label: '归档', run: listed.onArchive, disabled: Boolean(listed.busy) },
      { label: '删除', run: listed.onDelete, danger: true },
    ]} />}
    {actions.kind === 'archived' && <button type="button" className="shell-button shell-session-restore" aria-label={`恢复会话 ${row.title}`}
      title="取消归档，放回原来的分组" onClick={actions.onRestore}>恢复</button>}
  </div>;
}
