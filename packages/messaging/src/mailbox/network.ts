import type { AihubClient } from '@polyforge/hub';
import { PfError } from '@polyforge/kernel';
import { butlerAddress, isRemoteAgentAddress, localAddress, sameProject } from './model.ts';
import type { Address, Content, LocalAddress, Message, Project } from './model.ts';

export type MailNetwork = {
  machine: string;
  machines: readonly string[];
  client: Pick<AihubClient, 'listConversations' | 'listMessages' | 'projectContacts' | 'createGroup' | 'sendMessage'>;
};

type Group = { id: string; kind: string; name: string; last_seq: number };
type Page = { messages: { seq: number; text: string }[] };
type Envelope = Project & Content & { from: Address; by?: string; to: Address; id: string; at: string } &
  Partial<Pick<Message, 'source' | 'workItem' | 'step' | 'dispatch' | 'generation' | 'toDispatch' | 'toGeneration' | 'replyTo'>>;

export function split(address: Address) {
  if (isRemoteAgentAddress(address)) throw new PfError('CORE-409', 'Remote agent addresses are not supported for local mail.');
  if (address === 'user:owner@localhost') return { dest: address, machine: '' };
  const at = address.lastIndexOf('@');
  if (at <= 0) {
    if (localAddress(address)) return { dest: address, machine: '' };
    throw new PfError('CORE-400', 'Invalid mailbox address.');
  }
  const dest = address.slice(0, at);
  const machine = address.slice(at + 1);
  if (!localAddress(dest) || machine === '') throw new PfError('CORE-400', 'Invalid mailbox address.');
  return { dest, machine };
}

function decode<T>(body: Buffer | null): T {
  if (!body) throw new PfError('', 'Missing AIHub response.');
  return JSON.parse(body.toString());
}

async function findGroup({ project }: Project, { client }: MailNetwork) {
  const { conversations } = decode<{ conversations: Group[] }>(await client.listConversations());
  return conversations?.find(c => c.kind === 'group' && c.name === `agents:${project}`);
}

async function groupForSend(scope: Project, network: MailNetwork) {
  const found = await findGroup(scope, network);
  if (found) return found;
  const { client } = network;
  const members = (await client.projectContacts(scope.project) ?? []).map(c => c.id);
  return decode<Group>(await client.createGroup({ name: `agents:${scope.project}`, members }));
}

function addressed(text: string, scope: Project, { machines, machine }: MailNetwork): Message | undefined {
  let m: Envelope;
  try { m = JSON.parse(text); } catch { return; }
  if (!m || !sameProject(m, scope) || typeof m.to !== 'string' || typeof m.from !== 'string'
    || typeof m.id !== 'string' || !m.id || typeof m.at !== 'string' || typeof m.text !== 'string' || !m.text.trim()) return;
  if (isRemoteAgentAddress(m.to) || isRemoteAgentAddress(m.from)) return;
  const toAt = m.to.lastIndexOf('@');
  const fromAt = m.from.lastIndexOf('@');
  if (toAt <= 0 || fromAt <= 0) return;
  const to = m.to.slice(0, toAt);
  const target = m.to.slice(toAt + 1);
  const from = m.from.slice(0, fromAt);
  const source = m.from.slice(fromAt + 1);
  if (!localAddress(to) || target !== machine || !localAddress(from) || !machines.includes(source)) return;
  if (to.startsWith('butler:') && to !== butlerAddress(scope)) return;
  return { ...m, to, read: false };
}

export function transport(resolve: (scope: Project) => MailNetwork | undefined) {
  const opening = new Map<string, Promise<Group>>();
  const cursors = new Map<string, number>();
  async function post(scope: Project, from: LocalAddress, dest: LocalAddress, target: string, message: Message) {
    const network = resolve(scope);
    if (!network || !network.machines.includes(network.machine) || !network.machines.includes(target)) {
      throw new PfError('CORE-404', 'Machine not registered for project.');
    }
    const { machine, client } = network;
    if (target === machine) return false;
    const { id, at, text, ref, options, by, source, workItem, step, dispatch, generation, toDispatch, toGeneration, replyTo } = message;
    const envelope: Envelope = { hub: scope.hub, project: scope.project, id, at, text, ref, options, by,
      from: `${from}@${machine}`, to: `${dest}@${target}`,
      ...(replyTo && { replyTo }), ...(source && { source }), ...(workItem && { workItem }), ...(step && { step }),
      ...(dispatch && { dispatch }), ...(generation !== undefined && { generation }),
      ...(toDispatch && { toDispatch }), ...(toGeneration !== undefined && { toGeneration }) };
    const wire = JSON.stringify(envelope);
    if (Buffer.byteLength(wire) > 4096) throw new PfError('CORE-413', 'Message exceeds AIHub text limit.');
    const key = butlerAddress(scope);
    const group = opening.get(key) ?? groupForSend(scope, network).finally(() => opening.delete(key));
    opening.set(key, group);
    await client.sendMessage({ conversation_id: (await group).id, text: wire });
    return true;
  }

  async function poll(scope: Project, receive: (message: Message) => Promise<void>) {
    const network = resolve(scope);
    if (!network || !network.machines.includes(network.machine) || !network.machines.some(m => m !== network.machine)) return;
    const group = await findGroup(scope, network);
    if (!group) return;
    const key = JSON.stringify([scope.hub, scope.project, network.machine, group.id]);
    let after = cursors.get(key) ?? 0;
    do {
      const page = decode<Page>(await network.client.listMessages(group.id, after, 0, 50));
      if (!page.messages?.length) break;
      for (const row of page.messages) {
        const message = addressed(row.text, scope, network);
        if (message) await receive(message);
        after = row.seq;
        cursors.set(key, after);
      }
      // AIHub's page last_seq is the last returned row, not the group's high water mark.
    } while (after < group.last_seq);
  }
  return { post, poll };
}
