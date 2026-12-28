// The CLI and the station call the same ops, so a check beyond argv's shape (ack's read of the newest sequence) lives
// here and neither can skip it. A server body is answered raw: --json hands it through byte for byte.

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

/**
 * Without seq it reads the newest sequence first (one message below MaxInt64) and refuses an empty conversation. An
 * explicit seq, 0 or negative included, is forwarded unchanged: the server checks the bounds.
 */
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
export const msgGroupDelete: Op<{ conversation: string }, Raw> = (ctx, i) => ctx.hub.deleteGroup(i.conversation);

/** Never retried. */
export const contactsInFlight = 4;
export const contactsTimeoutMs = 15_000;

/**
 * Merged in the order of `projects` and deduplicated by user id: the first display name wins. A project the caller
 * cannot read adds nothing. AIHub drops the caller and machine rows, not this.
 */
export const msgContacts: Op<{ projects: readonly string[] }, api.ProjectMemberContacts> = async (ctx, i) => {
  const answers: (api.ProjectMemberContact[] | null)[] = i.projects.map(() => null);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < i.projects.length) {
      const n = next++;
      const bound = AbortSignal.timeout(contactsTimeoutMs);
      try {
        answers[n] = await ctx.hub.projectContacts(i.projects[n]!, { signal: ctx.signal ? AbortSignal.any([ctx.signal, bound]) : bound });
      } catch {
        // an unreadable project adds nothing
      }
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
