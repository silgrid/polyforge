import type { Agent } from '@polyforge/contract';
import type { Harness, Session, SessionStore } from './store.ts';

export function createDraftChats<Principal>({ store, home, dir, authoring, start, archive, restore, erase }: {
  store: SessionStore;
  home: (id: string) => string;
  dir: (id: unknown) => string;
  authoring: Agent;
  start(agent: Agent): Promise<{ harness: Harness; start: Parameters<SessionStore['create']>[2] }>;
  archive(principal: Principal, id: string): Promise<unknown>;
  restore(principal: Principal, id: string): Promise<unknown>;
  erase(principal: Principal, id: string): Promise<unknown>;
}) {
  const chats = (id: string) => [...store.sessions.values()].filter(session => session.cwd === home(id) && session.agent?.id === authoring.id);
  const sessionOf = (id: string) => chats(id).find(session => !session.archived);

  async function putAway(principal: Principal, id: string): Promise<void> {
    for (let session; (session = sessionOf(id));) await archive(principal, session.id);
  }

  async function eraseChats(principal: Principal, id: string): Promise<void> {
    for (let session; (session = sessionOf(id) ?? chats(id)[0]);) await erase(principal, session.id);
  }

  async function resumeLastChat(principal: Principal, id: string): Promise<Session | undefined> {
    const last = chats(id).filter(session => store.turns(session.id).length > 0).sort((a, b) => store.lastMessageAt(b) - store.lastMessageAt(a))[0];
    if (!last) return undefined;
    try {
      await restore(principal, last.id);
      return last;
    } catch {
      await archive(principal, last.id).catch(() => undefined);
      return undefined;
    }
  }

  const opening = new Map<string, ReturnType<typeof openChat>>();
  function ensure(principal: Principal, id: unknown) {
    const draft = dir(id);
    const pending = opening.get(draft) ?? openChat(principal, id).finally(() => opening.delete(draft));
    opening.set(draft, pending);
    return pending;
  }

  /** While it waits for the harness the draft may go. */
  async function openChat(principal: Principal, id: unknown) {
    dir(id);
    let session = sessionOf(id as string) ?? await resumeLastChat(principal, id as string);
    if (!session) {
      const picked = await start(authoring), cwd = dir(id);
      session = store.create(picked.harness, cwd, picked.start);
    }
    return { success: true, sessionId: session.id, harness: session.harness, cwd: session.cwd };
  }

  return { ensure, putAway, eraseChats };
}
