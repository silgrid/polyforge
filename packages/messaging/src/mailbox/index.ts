import { PfError } from '@polyforge/kernel';
import { butlerAddress, localAddress, sameProject } from './model.ts';
import type { Address, Content, LocalAddress, Mailbox, MailPrincipal, Message, Project } from './model.ts';
import { mailboxStore } from './store.ts';

export * from './model.ts';

export interface MailboxPorts {
  state: string;
  bus: {
    publish(topic: string, kind: string, data: unknown): void;
    snapshotOf(prefix: string, read: (topic: string) => Promise<unknown>): void;
  };
  projectOf(session: string): Project | undefined;
  deliver(input: { id: string; text: string; sendId: string }): Promise<unknown>;
}

function deny(): never { throw new PfError('AUTH-403', 'Mailbox out of scope.'); }
function check(address: string): asserts address is LocalAddress {
  if (!localAddress(address)) throw new PfError('CORE-400', 'Invalid mailbox address.');
}

export function createMailbox({ state, bus, projectOf, deliver }: MailboxPorts) {
  const store = mailboxStore(state);
  bus.snapshotOf('mailbox', async topic => {
    const address = topic.slice('mailbox/'.length);
    check(address);
    return store.inbox(address, { unread: true });
  });

  function save(message: Message) {
    if (!store.put(message)) return;
    const kind = message.to.startsWith('butler:') ? 'msg.to.butler' : 'msg.received';
    bus.publish(`mailbox/${message.to}`, kind, message);
  }
  function mark(address: LocalAddress, id: string) {
    if (store.ack(address, id)) bus.publish(`mailbox/${address}`, 'msg.ack', { id });
  }

  const active = new Map<string, Promise<void>>();
  function resume(id: string) {
    const previous = active.get(id);
    const address = `session:${id}` as const;
    const turn = Promise.resolve(previous).catch(() => {}).then(async () => {
      for (const m of store.inbox(address, { unread: true })) {
        await deliver({ id, text: m.text, sendId: m.id });
        mark(address, m.id);
      }
    }).finally(() => { if (active.get(id) === turn) active.delete(id); });
    active.set(id, turn);
    return turn;
  }

  async function send(scope: Project, from: LocalAddress, to: Address, body: Content) {
    check(to);
    if (typeof body.text !== 'string' || !body.text.trim()) throw new PfError('CORE-400', 'Message text required.');
    const { text, ref, options } = body;
    const id = crypto.randomUUID();
    const session = to.startsWith('session:') ? to.slice('session:'.length) : undefined;
    const { hub, project } = (session && projectOf(session)) || scope;
    const msg: Message = { hub, project, from, to, text, id, at: new Date().toISOString(), read: false,
      ...(ref && { ref }), ...(options && { options }) };
    save(msg);
    if (session) {
      try { await resume(session); }
      catch {
        save({ ...msg, id: crypto.randomUUID(), to: butlerAddress(msg), text: `${to} offline: ${text}` });
      }
    }
    return { id };
  }

  function bind(principal: MailPrincipal, scope: Project): Mailbox {
    const own = butlerAddress(scope);
    function readable(address: LocalAddress) {
      check(address);
      if (principal.kind !== 'user' && !(principal.kind === 'butler' && address === own)) deny();
    }
    return {
      async send(from, to, content) {
        check(from);
        if (principal.kind === 'step') {
          if (from !== `session:${principal.session}` || to !== own) deny();
        } else if (principal.kind === 'butler') {
          if (from !== own) deny();
          if (to.startsWith('session:')) {
            const target = projectOf(to.slice('session:'.length));
            if (!target || !sameProject(target, scope)) deny();
          }
        } else if (principal.kind !== 'user' || from !== 'owner') deny();
        return send(scope, from, to, content);
      },
      async inbox(address, query) {
        readable(address);
        return store.inbox(address, query);
      },
      async ack(address, id, reply) {
        readable(address);
        const msg = store.get(address, id);
        if (!msg) throw new PfError('CORE-404', 'Message not found.');
        if (msg.read) return;
        if (reply !== undefined) await send(msg, address, msg.from, { text: reply, ref: msg.ref });
        mark(address, id);
      },
    };
  }
  return { for: bind, resume };
}
