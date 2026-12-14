// ops.ts — the business of the messaging verbs (placement P32: from hub's
// verbs/admin/ops.ts; Go: internal/polyforge/cli/verbs_msg.go). Each op is
// `(ctx: OpContext, input) => Promise<result>` (C0 interface.md §1.1): the CLI
// parses argv into the input and renders the result, the station (F1) calls
// the same op with its own OpContext. A server body is answered raw (RawJSON;
// --json hands it through byte for byte); a check the Go CLI makes beyond argv
// shape (ack's newest-sequence read) lives here, so a direct call cannot skip
// it.
//
// cut-list D2: msg analyze and msg prompt are not ported.

import { api } from '@polyforge/contract/host';
import { decodeStruct, query, type OpContext, type Raw } from '@polyforge/hub';

type RawJSON = Buffer;
type Op<I, R> = (ctx: OpContext, input: I) => Promise<R>;

// ---- msg -----------------------------------------------------------------------

export const msgSend: Op<api.SendMessage, Raw> = (ctx, m) => ctx.hub.sendMessage(m);
export const msgConversations: Op<void, Raw> = (ctx) => ctx.hub.listConversations();
export const msgMembers: Op<{ conversation: string }, Raw> = (ctx, i) => ctx.hub.getConversation(i.conversation);
export const msgShow: Op<{ id: string }, Raw> = (ctx, i) => ctx.hub.getMessage(i.id);

/** A URL path segment, escaped as hub's aihub target does (Go net/url): bytes, not runes, with `$&+:=@` kept. */
const segment = (text: string) =>
  Buffer.from(text).toString('latin1').replace(/[^a-zA-Z0-9_.~$&+:=@-]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));

/** Go ListMessages's path: after/before/limit ≤ 0 are left off (int64 cursors kept exact). */
function messagesPath(conv: string, after: number | bigint, before: number | bigint, limit: number | bigint): string {
  const v = new URLSearchParams();
  if (BigInt(after) > 0n) v.set('after', BigInt(after).toString());
  if (BigInt(before) > 0n) v.set('before', BigInt(before).toString());
  const lim = typeof limit === 'bigint' ? limit : BigInt(Math.trunc(limit));
  if (lim > 0n) v.set('limit', lim.toString());
  const enc = query(v);
  return '/api/v1/conversations/' + segment(conv) + '/messages' + (enc ? '?' + enc : '');
}

/** One conversation's history page. */
export const msgMessages: Op<{ conversation: string; after?: number | bigint; before?: number | bigint; limit?: number | bigint }, Raw> = (ctx, i) =>
  ctx.hub.doRaw('GET', messagesPath(i.conversation, i.after ?? 0, i.before ?? 0, i.limit ?? 0), undefined, { signal: ctx.signal });

const MaxInt64 = (1n << 63n) - 1n;

/**
 * Advances the caller's read cursor. Without seq it reads the newest
 * sequence first (one message below MaxInt64) and refuses an empty
 * conversation; an explicit seq — 0 or negative included — is forwarded
 * unchanged, the server staying the one bound enforcer (CORE-400).
 */
export const msgAck: Op<{ conversation: string; seq?: number | bigint }, { payload: RawJSON; seq: number | bigint }> = async (ctx, i) => {
  let seq = i.seq;
  if (seq === undefined) {
    const page = decodeStruct(api.MessagePage, await ctx.hub.doRaw('GET', messagesPath(i.conversation, 0, MaxInt64, 1), undefined, { signal: ctx.signal }));
    const last = page.last_seq ?? 0;
    if (BigInt(last) <= 0n) throw new Error(`msg ack: conversation ${i.conversation} has no messages to acknowledge`);
    seq = last;
  }
  return { payload: await ctx.hub.acknowledge(i.conversation, seq), seq };
};

export const msgGroupCreate: Op<{ name: string; members: readonly string[] }, Raw> = (ctx, i) => ctx.hub.createGroup({ name: i.name, members: [...i.members] });
export const msgGroupAdd: Op<{ conversation: string; members: readonly string[] }, Raw> = (ctx, i) => ctx.hub.addGroupMembers(i.conversation, [...i.members]);
export const msgGroupLeave: Op<{ conversation: string }, Raw> = (ctx, i) => ctx.hub.leaveGroup(i.conversation);
export const msgGroupDelete: Op<{ conversation: string }, Raw> = (ctx, i) => ctx.hub.deleteGroup(i.conversation);

/** Contact-read bounds: at most this many project reads at once, each bounded, never retried. */
export const contactsInFlight = 4;
export const contactsTimeoutMs = 15_000;

/**
 * `msg contacts` for one Cell (Go readContacts): the union of the member
 * faces of projects (the routed Cell's [workspace.*] mapping, declaration
 * order), one read per project, merged in that order and deduplicated by
 * user id — the first display name wins. A project the caller cannot read
 * (or that fails) adds nothing; no project is an empty answer. Self and
 * machine rows are dropped by aihub, not here.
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
        // an unreadable project contributes zero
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

/** The OpContext type, for the station's direct callers. */
export type { OpContext };
