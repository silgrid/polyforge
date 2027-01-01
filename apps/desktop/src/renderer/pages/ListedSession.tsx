import type { Session } from '@polyforge/contract';
import type { SessionActivity } from '@polyforge/ui/session/model';
import { SessionRow } from '@polyforge/ui/session/pane';
import type { SessionRowStarted } from '@polyforge/ui/session/pane';
import type { useDesktop } from '../useDesktop.tsx';
import { Icon } from './ShellIcon.tsx';

export function ListedSession({ state, row, place, summary, describedBy, activity = state.activity(row.id), showDuty, withTime, started, onOpened }: {
  state: ReturnType<typeof useDesktop>; row: Session; place?: string; summary?: string; describedBy?: string; activity?: SessionActivity; showDuty?: boolean; withTime?: boolean; started?: SessionRowStarted; onOpened?: () => void;
}) {
  const { onConversationPage, session, erasure, openSession, renameSession, askArchive, archiveSession, publishSession, pinSession, reload } = state;
  return <SessionRow row={row} place={place} summary={summary} describedBy={describedBy} icon={Icon} current={onConversationPage && row.id === session?.id} activity={activity}
    showDuty={showDuty} withTime={withTime} started={started}
    onOpen={() => { openSession(row); onOpened?.(); }} actions={row.archived ? { kind: 'archived', onRestore: () => void archiveSession(row, false) }
      : row.deletedWorkspace ? { kind: 'none' }
      : { kind: 'listed', onRename: name => renameSession(row, name), onReload: () => reload(row), onArchive: () => askArchive(row),
        onPublish: shared => void publishSession(row, shared), onPin: pinned => void pinSession(row, pinned),
        onDelete: () => erasure.ask(row) }} />;
}
