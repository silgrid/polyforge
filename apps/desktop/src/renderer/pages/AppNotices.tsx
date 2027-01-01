import { SystemNotices } from '@polyforge/ui/messaging';
import { heirOf } from '@polyforge/ui/session/model';
import type { useDesktop } from '../useDesktop.tsx';
import { Icon } from './ShellIcon.tsx';

export function AppNotices({ state, onFoldPanel }: { state: ReturnType<typeof useDesktop>; onFoldPanel: () => void }) {
  const { connection, dataBlocked, findTicket, showWorkItem, all, openSession, setLetterAt, showAutomations } = state;
  return <SystemNotices
    key={connection?.key}
    icon={Icon}
    blocked={dataBlocked}
    findWorkItem={async place => {
      const found = await findTicket(place);
      return () => showWorkItem(found);
    }}
    findSession={id => {
      const heir = heirOf(all, id);
      return all.find(row => row.id === heir);
    }}
    onOpenSession={(row, letter) => {
      openSession(row);
      setLetterAt(letter === undefined ? undefined : { session: row.id, goTo: { letter } });
      onFoldPanel();
    }}
    onOpenAutomation={showAutomations}
  />;
}
