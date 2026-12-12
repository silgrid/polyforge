import { PfError } from '@polyforge/kernel';
import { butlerAddress, localAddress, sameProject } from './model.ts';
import type { Address, Content, LocalAddress, Mailbox, MailPrincipal, Message, Project } from './model.ts';
import { mailboxStore } from './store.ts';
import { split, transport, type MailNetwork } from './network.ts';

export type { MailNetwork } from './network.ts';
export * from './model.ts';

export interface MailboxPorts {
  state: string;
  bus: {
    publish(topic: string, kind: string, data: unknown): void;
    snapshotOf(prefix: string, read: (topic: string) => Promise<unknown>): void;
  };
  network?(scope: Project): MailNetwork | undefined;
  projectOf(session: string, machine?: string): Project | undefined;
  deliver(input: { id: string; text: string; sendId: string }): Promise<unknown>;
}

function deny(): never { throw new PfError('AUTH-403', 'Mailbox out of scope.'); }
function check(address: string): asserts address is LocalAddress {
  if (!localAddress(address)) throw new PfError('CORE-400', 'Invalid mailbox address.');
}

export function createMailbox({ state, bus, projectOf, deliver, network }: MailboxPorts) {
  const remote = transport(network ?? (() => undefined));
  const store = mailboxStore(state);
  bus.snapshotOf('mailbox', async topic => {
    const address = topic.slice('mailbox/'.length);
    check(address);
    return store.inbox(address, { unread: true });
  });

  function save(message: Message) {
    if (!store.put(message)) return false;
    const kind = message.to.startsWith('butler:') ? 'msg.to.butler' : 'msg.received';
    bus.publish(`mailbox/${message.to}`, kind, message);
    return true;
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

  async function receive(msg: Message) {
    const { to, text } = msg;
    if (!to.startsWith('session:')) { save(msg); return; }
    const session = to.slice('session:'.length);
    const target = projectOf(session);
    if (target && !sameProject(target, msg)) return;
    if (!save(msg)) return;
    try { await resume(session); }
    catch {
      save({ ...msg, id: crypto.randomUUID(), to: butlerAddress(msg), text: `${to} offline: ${text}` });
    }
  }

  async function send(scope: Project, from: LocalAddress, address: Address, body: Content, id: string = crypto.randomUUID()) {
    const { dest: to, machine } = split(address);
    const { text, ref, options } = body;
    if (typeof text !== 'string' || !text.trim() || text.includes('\0')) throw new PfError('CORE-400', 'Invalid message text.');
    let { hub, project } = scope;
    if (to.startsWith('session:')) {
      ({ hub, project } = projectOf(to.slice('session:'.length), machine) ?? scope);
    } else if (to.startsWith('butler:')) {
      const slash = to.indexOf('/');
      hub = to.slice('butler:'.length, slash);
      project = to.slice(slash + 1);
    }
    const msg: Message = { hub, project, from, to, text, id, at: new Date().toISOString(), read: false,
      ...(ref && { ref }), ...(options && { options }) };
    if (!machine || !await remote.post({ hub, project }, from, to, machine, msg)) await receive(msg);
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
            const { dest, machine } = split(to);
            const target = projectOf(dest.slice('session:'.length), machine);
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
        // Retries after a disconnect must address the very same reply.
        if (reply !== undefined) await send(msg, address, msg.from, { text: reply, ref: msg.ref }, `reply:${id}`);
        mark(address, id);
      },
    };
  }
  return { for: bind, resume, poll: (scope: Project) => remote.poll(scope, receive) };
}
