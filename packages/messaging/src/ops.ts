import { api } from '@polyforge/contract/host';
import { decodeStruct, type OpContext, type Raw } from '@polyforge/hub';

type RawJSON = Buffer;
type Op<I, R> = (ctx: OpContext, input: I) => Promise<R>;

export const msgSend: Op<api.SendMessage, Raw> = (ctx, m) => ctx.hub.sendMessage(m);
export const msgConversations: Op<void, Raw> = (ctx) => ctx.hub.listConversations();
export const msgMembers: Op<{ conversation: string }, Raw> = (ctx, i) => ctx.hub.getConversation(i.conversation);
export const msgShow: Op<{ id: string }, Raw> = (ctx, i) => ctx.hub.getMessage(i.id);

export const msgMessages: Op<{ conversation: string; after?: number | bigint; before?: number | bigint; limit?: number | bigint }, Raw> = (ctx, i) =>
  ctx.hub.listMessages(i.conversation, i.after ?? 0, i.before ?? 0, i.limit ?? 0, { signal: ctx.signal });

const MaxInt64 = (1n << 63n) - 1n;

/** One message below MaxInt64 reads the newest. */
export const msgAck: Op<{ conversation: string; seq?: number | bigint }, { payload: RawJSON; seq: number | bigint }> = async (ctx, i) => {
  let seq = i.seq;
  if (seq === undefined) {
    const page = decodeStruct(api.MessagePage, await ctx.hub.listMessages(i.conversation, 0, MaxInt64, 1, { signal: ctx.signal }));
    const last = page.last_seq ?? 0;
    if (BigInt(last) <= 0n) throw new Error(`msg ack: conversation ${i.conversation} has no messages to acknowledge`);
    seq = last;
  }
  return { payload: await ctx.hub.acknowledge(i.conversation, seq), seq };
};

export const msgGroupCreate: Op<{ name: string; members: readonly string[] }, Raw> = (ctx, i) => ctx.hub.createGroup({ name: i.name, members: [...i.members] });
export const msgGroupAdd: Op<{ conversation: string; members: readonly string[] }, Raw> = (ctx, i) => ctx.hub.addGroupMembers(i.conversation, [...i.members]);
export const msgGroupRemove: Op<{ conversation: string; user: string }, Raw> = (ctx, i) => ctx.hub.removeGroupMember(i.conversation, i.user);
export const msgGroupLeave: Op<{ conversation: string }, Raw> = (ctx, i) => ctx.hub.leaveGroup(i.conversation);
export const msgGroupSlack: Op<{ conversation: string; on: boolean }, Raw> = (ctx, i) => ctx.hub.setGroupSlack(i.conversation, i.on);
export const msgGroupDelete: Op<{ conversation: string }, Raw> = (ctx, i) => ctx.hub.deleteGroup(i.conversation);

export const contactsInFlight = 4;
export const contactsTimeoutMs = 15_000;

export const msgContacts: Op<{ projects: readonly string[] }, api.ProjectMemberContacts> = async (ctx, i) => {
  const answers: (api.ProjectMemberContact[] | null)[] = i.projects.map(() => null);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < i.projects.length) {
      const n = next++;
      const bound = AbortSignal.timeout(contactsTimeoutMs);
      try {
        answers[n] = await ctx.hub.projectContacts(i.projects[n]!, { signal: ctx.signal ? AbortSignal.any([ctx.signal, bound]) : bound });
      } catch {}
    }
  };
  await Promise.all(Array.from({ length: Math.min(contactsInFlight, i.projects.length) }, worker));
  const contacts: api.ProjectMemberContact[] = [];
  const seen = new Set<string>();
  for (const rows of answers) {
    for (const c of rows ?? []) {
      const id = c.id ?? '';
      if (id === '' || seen.has(id)) continue;
      seen.add(id);
      contacts.push({ id, display_name: c.display_name ?? '' });
    }
  }
  return { contacts };
};

export type { OpContext };
