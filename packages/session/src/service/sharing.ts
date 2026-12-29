import type { ButlerSessionKey, Session, SessionStore } from '../store.ts';
import type { SessionOptions } from './turns.ts';

type Ticket = Pick<ButlerSessionKey, 'cell' | 'project' | 'wi'>;

export const mayBePublic = ({ kind, dispatch }: Session) => !dispatch && kind !== 'workflow';

export function createSharing(options: SessionOptions, store: SessionStore) {
  const publicByDefault = () => options.publicByDefault?.() === true;
  function publicSessions(): (session: Session) => boolean {
    const host = publicByDefault();
    return session => {
      if (!mayBePublic(session) || session.handedTo) return false;
      const own = session.public ?? (session.kind === 'butler' ? 'host' : false);
      return own === 'host' ? host : own;
    };
  }
  const lastButler = ({ cell, project, wi }: Ticket) => [...store.sessions.values()]
    .filter(({ butler }) => butler?.cell === cell && butler.project === project && butler.wi === wi)
    .sort((a, b) => b.butler!.generation - a.butler!.generation)[0];
  return { publicByDefault, publicSessions, lastButler,
    butlerPublic(ticket: Ticket) {
      const session = lastButler(ticket);
      return session ? publicSessions()(session) : publicByDefault();
    } };
}
export type Sharing = ReturnType<typeof createSharing>;
