import { useEffect, useId, useRef, useState } from 'react';
import { harnessLabel, reloadable } from '@polyforge/contract';
import type { Session } from '@polyforge/contract';
import { RailMenu, type RailIcon } from '../kit/RailMenu.tsx';
import { activityText } from './session-activity.ts';
import type { SessionActivity } from './session-activity.ts';
import { HarnessIcon } from './HarnessIcon.tsx';
import { isPinned } from './model/session-groups.ts';
import type { StartedGroup } from './model/session-groups.ts';
import { InlineField } from '../kit/settings/inline.tsx';
import { absoluteTime } from '../kit/format.ts';
import { relativeTime, useNow } from '../kit/session-time.ts';

export function ActivityMark({ activity, icon: Icon }: { activity?: SessionActivity; icon?: RailIcon }) {
  if (activity === 'running' || activity === 'background') {
    return <svg className="shell-session-status shell-session-spinner" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="2.8" strokeLinecap="round" data-activity={activity} aria-hidden="true"><path d="M21 12a9 9 0 1 1-3.8-7.4" /></svg>;
  }
  if (activity === 'awaiting') {
    return <svg className="shell-session-status" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="round" data-activity="awaiting" aria-hidden="true">
      <path d="M8 1.8a6.2 6.2 0 1 0 0 12.4A6.2 6.2 0 0 0 8 1.8ZM6.3 6.2a1.8 1.8 0 1 1 2.4 1.7c-.5.2-.7.6-.7 1.1v.4M8 11.4h.01" /></svg>;
  }
  if (activity === 'unread') {
    return <span className="shell-session-status shell-session-unread" data-activity="unread" aria-hidden="true" />;
  }
  return Icon ? <span className="shell-session-status shell-session-idle" aria-hidden="true"><Icon name="session" /></span> : null;
}

export function SessionMark({ harness, activity, icon: Icon }: { harness: Session['harness']; activity?: SessionActivity; icon: RailIcon }) {
  const label = harnessLabel(harness);
  const title = activity ? `${label} · ${activityText[activity]}` : label;
  return <span className="shell-session-mark" title={title}>
    {harness === 'unknown' ? <Icon name="session" /> : <HarnessIcon harness={harness} />}
  </span>;
}

type SessionRowActions =
  | { kind: 'listed'; onRename: (name: string) => Promise<void>; onReload: () => void; onArchive: () => void; onDelete: () => void; onPublish: (shared: boolean) => void;
    onPin: (pinned: boolean) => void }
  | { kind: 'archived'; onRestore: () => void }
  | { kind: 'none' };

const shortHarness = ({ harness }: Session) => harness === 'pi' ? 'pi' : harnessLabel(harness);

function RowFacts({ row }: { row: Session }) {
  const now = useNow();
  const { lastMessageAt: at, messageCount } = row;
  return <>
    {at !== undefined && <time dateTime={new Date(at).toISOString()} title={`最新消息：${absoluteTime(at)}`}>{relativeTime(at, now)}</time>}
    {messageCount !== undefined && `${at === undefined ? '' : ' · '}${messageCount} 条`}
  </>;
}

function formatRowMeta(row: Session, { summary, place, withTime, ago }: { summary?: string; place?: string; withTime: boolean; ago?: string }) {
  if (summary) return summary;
  if (!place) return <RowFacts row={row} />;
  const at = row.lastMessageAt;
  if (!withTime || at === undefined) return place;
  return <>{place} · <time dateTime={new Date(at).toISOString()} title={`最新消息：${absoluteTime(at)}`}>{ago}</time></>;
}

export type SessionRowStarted = {
  group: StartedGroup;
  open: boolean;
  onToggle: (anchor: HTMLElement) => void;
};

function startedBadgeInfo(group: StartedGroup) {
  if (group.awaiting > 0) return { tone: 'amber' as const, detail: `${group.awaiting} 待确认` };
  if (group.running > 0) return { tone: 'blue' as const, detail: `${group.running} 在跑` };
  return { tone: undefined, detail: undefined };
}

export function SessionRow({
  row,
  place,
  summary,
  describedBy,
  icon: Icon,
  current,
  activity,
  showDuty = true,
  withTime = false,
  started,
  onOpen,
  actions,
}: {
  row: Session;
  place?: string;
  summary?: string;
  describedBy?: string;
  icon: RailIcon;
  current: boolean;
  activity?: SessionActivity;
  showDuty?: boolean;
  withTime?: boolean;
  started?: SessionRowStarted;
  onOpen: () => void;
  actions: SessionRowActions;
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
  const listed = actions.kind === 'listed' ? actions : undefined;
  const isLiaison = row.agent?.id === 'liaison';
  const metaContent = formatRowMeta(row, { summary, place, withTime, ago });
  const badge = started && !renaming ? startedBadgeInfo(started.group) : undefined;
  const badgeLabel = started && badge ? `子 agent ${started.group.total}${badge.detail ? ` · ${badge.detail}` : ''}` : undefined;
  return <div className="shell-session-item" data-current={current || undefined} data-renaming={renaming || undefined}>
    {renaming && listed ? <div ref={field} className="shell-session-rename pf-inline-scope">
      <SessionMark harness={row.harness} icon={Icon} />
      <InlineField adding autoFocus layout="bare" label="会话名称" value={row.title} maxLength={200}
        placeholder="留空则用首条消息命名" onCancel={left => stopRenaming(!left)}
        onSave={async name => {
          if (name !== row.title) await listed.onRename(name);
          stopRenaming(true);
        }} />
    </div> : <button ref={button} type="button" className="shell-button shell-session-row" aria-current={current ? 'true' : undefined}
      title={row.title} aria-label={`${row.title} ${harnessLabel(row.harness)}${row.archived ? ' · 已归档' : ''}`}
      aria-describedby={[descriptionId, describedBy].filter(Boolean).join(' ')} onClick={onOpen}>
      <SessionMark harness={row.harness} activity={activity} icon={Icon} />
      {(row.onDuty && showDuty) || row.timed ? <span className="shell-session-on-duty">
        <span className="shell-session-title">{row.title}</span>
        {row.onDuty && showDuty && <span className="pf-tag" data-tone="blue">值守</span>}
        {row.timed && <span className="pf-tag">定时</span>}
      </span> : <span className="shell-session-title">{row.title}</span>}
      <span className="shell-session-state" title={activity ? activityText[activity] : undefined}>
        <ActivityMark activity={activity} icon={Icon} />
      </span>
      <small className="shell-session-meta" title={facts}>{metaContent}</small>
      <span id={descriptionId} className="shell-visually-hidden">{[...summary ? [summary, activity === 'unread' && activityText.unread] : [place, facts, activity && activityText[activity]], row.onDuty && '值守', row.timed && '定时', pinned && '已固定'].filter(Boolean).join(' · ')}</span>
    </button>}
    {started && badge && badgeLabel && <button
      type="button"
      className="pf-tag shell-session-started"
      data-tone={badge.tone}
      data-rail-started={row.id}
      aria-haspopup="dialog"
      aria-expanded={started.open}
      aria-label={badgeLabel}
      title={badgeLabel}
      onClick={event => started.onToggle(event.currentTarget)}
    >
      子 agent {started.group.total}
      {badge.detail && <span className="shell-session-started-state"> · {badge.detail}</span>}
    </button>}
    {pinned && !renaming && <span className="shell-session-pin" title="已固定"><Icon name="pin" /></span>}
    {listed && !renaming && <RailMenu icon={Icon} label={`${row.title} 会话菜单`} items={[
      { label: '重命名', run: () => setRenaming(true) },
      ...(row.onDuty ? [] : [{ label: pinned ? '取消固定' : '固定', run: () => listed.onPin(!pinned) }]),
      ...(reloadable(row.harness) ? [{ label: '重新加载插件和 MCP', run: listed.onReload }] : []),
      ...(isLiaison ? [] : [{ label: '公开给队友', checked: row.public === true, run: () => listed.onPublish(!row.public) }]),
      { label: '归档', run: listed.onArchive },
      ...(isLiaison ? [] : [{ label: '删除', run: listed.onDelete, danger: true }]),
    ]} />}
    {actions.kind === 'archived' && <button type="button" className="shell-button shell-session-restore" aria-label={`恢复会话 ${row.title}`}
      title="取消归档，放回原来的分组" onClick={actions.onRestore}>恢复</button>}
  </div>;
}
