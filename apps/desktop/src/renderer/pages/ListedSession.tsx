import type { Session } from '@polyforge/contract';
import { SessionRow } from '@polyforge/ui/session/pane';
import type { useDesktop } from '../useDesktop.tsx';
import { Icon } from './ShellIcon.tsx';

export function ListedSession({ state, row, place, started, summary, describedBy }: { state: ReturnType<typeof useDesktop>; row: Session; place?: string; started?: boolean; summary?: string; describedBy?: string }) {
  const { onConversationPage, session, activity, erasure, openSession, renameSession, askArchive, archiveSession, publishSession, pinSession, reload } = state;
  return <SessionRow row={row} place={place} started={started} summary={summary} describedBy={describedBy} icon={Icon} current={onConversationPage && row.id === session?.id} activity={activity(row.id)}
    onOpen={() => openSession(row)} actions={row.archived ? { kind: 'archived', onRestore: () => void archiveSession(row, false) }
      : row.deletedWorkspace ? { kind: 'none' }
      : { kind: 'listed', onRename: name => renameSession(row, name), onReload: () => reload(row), onArchive: () => askArchive(row),
        onPublish: shared => void publishSession(row, shared), onPin: pinned => void pinSession(row, pinned),
        onDelete: () => erasure.ask(row) }} />;
}
