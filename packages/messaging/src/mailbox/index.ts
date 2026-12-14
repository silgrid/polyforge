import { PfError } from '@polyforge/kernel';
import type { protocol } from '@polyforge/contract/host';
import { butlerAddress, localAddress, sameProject } from './model.ts';
import type { Address, Content, LocalAddress, Mailbox, MailPrincipal, Message, Project } from './model.ts';
import { mailboxStore } from './store.ts';
import { split, transport, type MailNetwork } from './network.ts';

export type { MailNetwork } from './network.ts';
export * from './model.ts';

type AnswerTarget = {
  wi: string; lane: { project: string }; status: string; step: string; round: number; session?: string;
};

export interface MailboxPorts {
  state: string;
  bus: {
    publish(topic: string, kind: string, data: unknown): void;
    snapshotOf(prefix: string, read: (topic: string) => Promise<unknown>): void;
  };
  network?(scope: Project): MailNetwork | undefined;
  projectOf(session: string, machine?: string): Project | undefined;
  deliver(input: { id: string; text: string; sendId: string }): Promise<'queued' | void>;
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

  function sessionRow(id: string, event: Record<string, unknown>) {
    const message = event.message as { role?: string; requestId?: string } | undefined;
    if (event.type === 'message_end' && message?.role === 'user' && message.requestId) {
      mark(`session:${id}`, message.requestId);
    }
  }

  // Admission is not a receipt. Only a new session generation replays unconfirmed mail.
  const active = new Map<string, Promise<unknown>>();
  function forward(id: string, incoming?: Message) {
    const address = `session:${id}` as const;
    const turn = Promise.resolve(active.get(id)).catch(() => {}).then(async () => {
      const messages = incoming ? [incoming] : store.inbox(address, { unread: true });
      for (const m of messages) {
        const admitted = await deliver({ id, text: m.text, sendId: m.id });
        if (incoming) return admitted;
      }
    }).finally(() => { if (active.get(id) === turn) active.delete(id); });
    active.set(id, turn);
    return turn;
  }
  async function resume(id: string) { await forward(id); }

  async function receive(msg: Message) {
    const { to, text } = msg;
    if (!to.startsWith('session:')) { save(msg); return; }
    const session = to.slice('session:'.length);
    const target = projectOf(session);
    if (target && !sameProject(target, msg)) return;
    if (!save(msg)) return;
    try { return await forward(session, msg); }
    catch {
      // The offline notice is not the owner's original statement.
      save({ ...msg, by: undefined, id: crypto.randomUUID(), from: to, to: butlerAddress(msg), text: `${to} offline (${msg.id}): ${text}` });
      return 'resume' as const;
    }
  }

  async function send(scope: Project, from: LocalAddress, address: Address, body: Content,
    id: string = crypto.randomUUID(), by?: string, at = new Date().toISOString(), route?: Project) {
    const { dest: to, machine } = split(address);
    const { text, ref, options } = body;
    if (typeof text !== 'string' || !text.trim() || text.includes('\0')) throw new PfError('CORE-400', 'Invalid message text.');
    let { hub, project } = scope;
    if (to.startsWith('session:')) {
      ({ hub, project } = route ?? projectOf(to.slice('session:'.length), machine) ?? scope);
    } else if (to.startsWith('butler:')) {
      const slash = to.indexOf('/');
      hub = to.slice('butler:'.length, slash);
      project = to.slice(slash + 1);
    }
    const msg: Message = { hub, project, from, to, text, id, at, read: false,
      ...(by && { by }), ...(ref && { ref }), ...(options && { options }) };
    if (machine && await remote.post({ hub, project }, from, to, machine, msg)) return { id };
    return { id, admission: await receive(msg) };
  }

  async function acknowledge(msg: Message, reply?: string, by?: string, at?: string) {
    // Retries after a disconnect must address the very same reply.
    const id = `reply:${msg.id}`;
    if (!msg.read) {
      if (reply !== undefined) await send(msg, msg.to, msg.from, { text: reply, ref: msg.ref }, id, by, at);
      mark(msg.to, msg.id);
    }
    return id;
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
        const { id } = await send(scope, from, to, content);
        return { id };
      },
      async inbox(address, query) {
        readable(address);
        return store.inbox(address, query);
      },
      async ack(address, id, reply) {
        readable(address);
        const msg = store.get(address, id);
        if (!msg) throw new PfError('CORE-404', 'Message not found.');
        await acknowledge(msg, reply);
      },
    };
  }
  async function message(scope: Project, id: string) {
    return store.find(id, scope.hub, scope.project);
  }

  async function ownerMessage(hub: string, id: string, project?: string) {
    const msg = store.find(id, hub, project);
    if (msg?.ref?.wi && split(msg.from).dest === 'owner') return { from: 'owner', wi: msg.ref.wi };
  }

  async function questions(scope: Project, wi: string) {
    return store.inbox('owner', { unread: true }).filter(m => sameProject(scope, m) && m.ref?.wi === wi);
  }

  async function answer(scope: Project, run: AnswerTarget, text: string, by?: string): Promise<protocol.OwnerMessageAck & { id: string }> {
    if (run.lane.project !== scope.project) deny();
    if (run.status === 'done' || run.status === 'fail') throw new PfError('CORE-409', 'Run has ended.');
    const at = new Date().toISOString();
    const ref = { wi: run.wi, step: run.step };
    let id: string;
    let disposition = 'wake';
    if (run.session) {
      const target = projectOf(run.session);
      if (target && !sameProject(scope, target)) deny();
      const address = `session:${run.session}` as const;
      const sent = await send(scope, 'owner', address, { text, ref }, undefined, by, at, target);
      id = sent.id;
      disposition = sent.admission || (store.get(address, id)?.read ? 'delivered' : 'pending');
    } else {
      const question = (await questions(scope, run.wi)).at(-1);
      if (question) id = await acknowledge(question, text, by, at);
      else ({ id } = await send(scope, 'owner', butlerAddress(scope), { text, ref }, undefined, by, at));
    }
    return { id, status: 'recorded', at, kind: 'message', step: run.step, spawn_n: run.round,
      delivered: disposition === 'delivered', disposition };
  }

  return { for: bind, resume, sessionRow, message, ownerMessage, questions, answer,
    poll: (scope: Project) => remote.poll(scope, async msg => { await receive(msg); }) };
}
