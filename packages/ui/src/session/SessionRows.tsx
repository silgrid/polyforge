import { useEffect, useId, useRef, useState } from 'react';
import { harnessLabel, reloadable } from '@polyforge/contract';
import type { Session } from '@polyforge/contract';
import { RailMenu, type RailIcon } from '../kit/RailMenu.tsx';
import { activityText } from './session-activity.ts';
import type { SessionActivity } from './session-activity.ts';
import { isPinned } from './model/session-groups.ts';
import { InlineField } from '../kit/settings/inline.tsx';
import { absoluteTime } from '../kit/format.ts';
import { relativeTime, useNow } from '../kit/session-time.ts';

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

function SessionStatus({ activity, icon: Icon }: { activity?: SessionActivity; icon: RailIcon }) {
  return activity ? <ActivityMark activity={activity} /> : <span className="shell-session-status"><Icon name="session" /></span>;
}

type SessionRowActions =
  | { kind: 'listed'; onRename: (name: string) => Promise<void>; onReload: () => void; onArchive: () => void; onDelete: () => void; onPublish: (shared: boolean) => void;
    onPin: (pinned: boolean) => void }
  | { kind: 'archived'; onRestore: () => void }
  | { kind: 'none' };

const shortHarness = ({ harness }: Session) => harness === 'pi' ? 'pi' : harnessLabel(harness);

/** The Harness keeps the right edge. `started`: the tag says whether an agent does it. */
export function RowFacts({ row, started }: { row: Session; started?: boolean }) {
  const now = useNow(), { lastMessageAt: at, messageCount } = row;
  return <span className="session-facts" data-started={started || undefined}>
    {started && <span className="pf-tag" data-tone={row.agent && 'blue'}>{row.agent?.name ?? '普通会话'}</span>}
    <span>{at !== undefined && <time dateTime={new Date(at).toISOString()} title={`最新消息：${absoluteTime(at)}`}>{relativeTime(at, now)}</time>}
      {!started && messageCount !== undefined && `${at === undefined ? '' : ' · '}${messageCount} 条`}</span>
    <span>{shortHarness(row)}</span></span>;
}

export function SessionRow({ row, place, started, summary, describedBy, icon: Icon, current, activity, onOpen, actions }: {
  row: Session; place?: string; started?: boolean; summary?: string; describedBy?: string; icon: RailIcon; current: boolean; activity?: SessionActivity; onOpen: () => void; actions: SessionRowActions;
}) {
  const [renaming, setRenaming] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLDivElement>(null);
  const refocus = useRef(false);
  const descriptionId = useId();
  const now = useNow();
  const at = row.lastMessageAt;
  const ago = at === undefined ? undefined : relativeTime(at, now);
  const facts = [ago, row.messageCount !== undefined && `${row.messageCount} 条消息`, shortHarness(row)].filter(Boolean).join(' · ');

  useEffect(() => {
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

  const pinned = isPinned(row);
  const status = <SessionStatus activity={activity} icon={Icon} />;
  const listed = actions.kind === 'listed' ? actions : undefined;
  return <div className="shell-session-item" data-current={current || undefined} data-renaming={renaming || undefined}>
    {renaming && listed ? <div ref={field} className="shell-session-rename pf-inline-scope">
      {status}
      <InlineField adding autoFocus layout="bare" label="会话名称" value={row.title} maxLength={200}
        placeholder="留空则用首条消息命名" onCancel={left => stopRenaming(!left)}
        onSave={async name => {
          if (name !== row.title) await listed.onRename(name);
          stopRenaming(true);
        }} />
    </div> : <button ref={button} type="button" className="shell-button shell-session-row" aria-current={current ? 'true' : undefined}
      title={row.title} aria-label={`${row.title} ${harnessLabel(row.harness)}${row.archived ? ' · 已归档' : ''}`}
      aria-describedby={[descriptionId, describedBy].filter(Boolean).join(' ')} onClick={onOpen}>
      {status}
      <span className="shell-session-text">
        {row.onDuty ? <span className="shell-session-on-duty"><span className="shell-session-title">{row.title}</span><span className="pf-tag" data-tone="blue">值守</span></span>
          : <span className="shell-session-title">{row.title}</span>}
        <small className="shell-session-meta" title={facts}>{started ? undefined : summary ?? place}{(started || (!summary && !place)) && <RowFacts row={row} started={started} />}</small>
      </span>
      <span id={descriptionId} className="shell-visually-hidden">{[...summary ? [summary, activity === 'unread' && activityText.unread] : [started ? row.agent ? `智能体 ${row.agent.name}` : '普通会话' : place, facts, activity && activityText[activity]], row.onDuty && '值守', pinned && '已固定'].filter(Boolean).join(' · ')}</span>
    </button>}
    {pinned && !renaming && <span className="shell-session-pin" title="已固定"><Icon name="pin" /></span>}
    {listed && !renaming && <RailMenu icon={Icon} label={`${row.title} 会话菜单`} items={[
      { label: '重命名', run: () => setRenaming(true) },
      ...(row.onDuty ? [] : [{ label: pinned ? '取消固定' : '固定', run: () => listed.onPin(!pinned) }]),
      ...(reloadable(row.harness) ? [{ label: '重新加载插件和 MCP', run: listed.onReload }] : []),
      { label: '公开给队友', checked: row.public === true, run: () => listed.onPublish(!row.public) },
      { label: '归档', run: listed.onArchive },
      { label: '删除', run: listed.onDelete, danger: true },
    ]} />}
    {actions.kind === 'archived' && <button type="button" className="shell-button shell-session-restore" aria-label={`恢复会话 ${row.title}`}
      title="取消归档，放回原来的分组" onClick={actions.onRestore}>恢复</button>}
  </div>;
}
