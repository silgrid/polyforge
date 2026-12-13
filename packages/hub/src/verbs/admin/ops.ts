// ops.ts — the business of the management and messaging verbs
// (polyforge#286 dev.29 C3; Go: internal/polyforge/cli/verbs_admin.go,
// verbs_msg.go). Each op is `(ctx: OpContext, input) => Promise<result>`
// (C0 interface.md §1.1): the CLI parses argv into the input and renders the
// result, the station (F1) calls the same op with its own OpContext. A
// server body is answered raw (RawJSON; --json hands it through byte for
// byte); a check the Go CLI makes beyond argv shape (set-role's membership
// read, ack's newest-sequence read, the repo list's non-blank name and url)
// lives here, so a direct call cannot skip it.
//
// cut-list D2: msg analyze and msg prompt are not ported.

import { GoValues, pathEscape, trimSpace } from '@polyforge/pf-core/gostd';
import { api, decode, go, marshal, type GoType } from '@polyforge/contract/host';
import type { AihubClient } from '../../aihub/index.ts';

type RawJSON = Buffer;
type OpContext = { hub: AihubClient; signal?: AbortSignal };
type Op<I, R> = (ctx: OpContext, input: I) => Promise<R>;

/** A server body as answered (null: an empty body). */
export type Raw = RawJSON | null;

/** Go json.Unmarshal into a struct: a "null" body is the zero value; a body that does not decode throws. */
export function decodeStruct<T>(t: GoType<T>, raw: Raw): T {
  const v = decode(t, raw ? raw.toString('utf8') : '');
  return (v ?? {}) as T;
}

// ---- whoami, users (M1) ------------------------------------------------------

/** GET /api/v1/me: the calling key's user. */
export const whoami: Op<void, Raw> = (ctx) => ctx.hub.me();

export const usersCreate: Op<api.UserCreateRequest, Raw> = (ctx, req) => ctx.hub.createUser(req);
export const usersList: Op<void, Raw> = (ctx) => ctx.hub.listUsers();
export const usersGet: Op<{ id: string }, Raw> = (ctx, i) => ctx.hub.getUser(i.id);
export const usersPatch: Op<{ id: string } & api.UserPatchRequest, Raw> = (ctx, i) => ctx.hub.patchUser(i.id, { display_name: i.display_name, role: i.role });
/** The member picker's search (an admin, or a human maintainer of an active project). */
export const usersSearch: Op<{ text: string }, Raw> = (ctx, i) => ctx.hub.searchUsers(i.text);

// ---- api-keys (M2) -----------------------------------------------------------

/** Mints a key for user (admin); projectScope "" = unscoped. The answer carries the plaintext once. */
export const apiKeysCreate: Op<{ user: string; name?: string; projectScope?: string }, Raw> = (ctx, i) =>
  ctx.hub.createApiKey({ user_id: i.user, name: i.name ?? '', ...(i.projectScope ? { project_id: i.projectScope } : {}) });
export const apiKeysList: Op<void, Raw> = (ctx) => ctx.hub.listApiKeys();
export const apiKeysRevoke: Op<{ id: string }, Raw> = (ctx, i) => ctx.hub.revokeApiKey(i.id);

// ---- projects (M3) -----------------------------------------------------------

export const projectsCreate: Op<{ name: string; description?: string }, Raw> = (ctx, i) => ctx.hub.createProject({ name: i.name, description: i.description ?? '' });
/** The caller's readable projects; showDeactivated adds the deactivated ones. */
export const projectsList: Op<{ showDeactivated?: boolean }, Raw> = (ctx, i) => ctx.hub.listProjects(i.showDeactivated ?? false);
export const projectsGet: Op<{ project: string }, Raw> = (ctx, i) => ctx.hub.getProject(i.project);

/**
 * The project PATCH for its task-repo inventory (Go `projects patch`):
 * repos undefined leaves it unchanged (an empty PATCH), a list — [] clears —
 * replaces it as a whole, each repo's description included (owner, dev.30:
 * the station's project page writes descriptions through this op). A repo
 * needs a non-blank name and url; nothing is sent otherwise.
 */
export const projectsPatch: Op<{ project: string; repos?: readonly api.ProjectRepo[] }, Raw> = async (ctx, i) => {
  const req: api.ProjectPatchRequest = {};
  if (i.repos !== undefined) {
    req.repos = i.repos.map((r, n) => {
      if (typeof r.name !== 'string' || typeof r.url !== 'string' || trimSpace(r.name) === '' || trimSpace(r.url) === '') {
        throw new Error(`projects patch: repo ${n + 1}: name and url are required`);
      }
      if (r.description !== undefined && typeof r.description !== 'string') throw new Error(`projects patch: repo ${n + 1}: description must be a string`);
      return { name: r.name, url: r.url, ...(r.description ? { description: r.description } : {}) };
    });
  }
  return ctx.hub.patchProject(i.project, req);
};

/** api.ListResponse[api.ProjectMember] (types.go:281). */
const MemberList: GoType<{ items: api.ProjectMember[] | null; total: number; cursor?: string | null }> = go.struct('api.ListResponse[api.ProjectMember]', () => [
  go.field('items', go.slice(api.ProjectMember)),
  go.field('total', go.int),
  go.field('cursor', go.ptr(go.string), 'omitempty'),
]);
export { MemberList };

/** The project's membership rows in the list envelope every list answers ({items, total}), each row as the server sent it. */
export const projectsMembersList: Op<{ project: string }, RawJSON> = async (ctx, i) => {
  const raw = await ctx.hub.getProject(i.project);
  let p: api.Project;
  try {
    p = decodeStruct(api.Project, raw);
  } catch (e) {
    throw new Error(`projects members list: decode the project: ${(e as Error).message}`, { cause: e });
  }
  const members = p.members ?? null;
  return Buffer.from(marshal(MemberList, { items: members, total: members?.length ?? 0 }));
};

/** Upserts one member (viewer|writer|maintainer). */
export const projectsMembersAdd: Op<{ project: string; user: string; role: string }, Raw> = (ctx, i) =>
  ctx.hub.patchProject(i.project, { members: [{ user_id: i.user, role: i.role }] });

/** Changes an existing member's role only: the PATCH upsert would add a non-member, so the current rows are read first. */
export const projectsMembersSetRole: Op<{ project: string; user: string; role: string }, Raw> = async (ctx, i) => {
  const p = decodeStruct(api.Project, await ctx.hub.getProject(i.project));
  if (!(p.members ?? []).some((m) => m.user_id === i.user)) {
    throw new Error(`projects members set-role: ${i.user} is not a member of ${i.project} (add them with \`pf projects members add\`)`);
  }
  return ctx.hub.patchProject(i.project, { members: [{ user_id: i.user, role: i.role }] });
};

export const projectsMembersRemove: Op<{ project: string; users: readonly string[] }, Raw> = (ctx, i) => ctx.hub.patchProject(i.project, { remove_members: [...i.users] });
export const projectsDeactivate: Op<{ project: string }, Raw> = (ctx, i) => ctx.hub.deactivateProject(i.project);
export const projectsRestore: Op<{ project: string }, Raw> = (ctx, i) => ctx.hub.restoreProject(i.project);
/** The hard delete (admin); dryRun runs the server's checks and writes nothing. */
export const projectsDelete: Op<{ project: string; dryRun: boolean }, Raw> = (ctx, i) => ctx.hub.deleteProject(i.project, i.dryRun);

// ---- backup (M4), machines (M3) ----------------------------------------------

export const backup: Op<void, Raw> = (ctx) => ctx.hub.backup();
export const machinesList: Op<void, Raw> = (ctx) => ctx.hub.listMachinesRaw();
/** The admin-only rebind of a machine's public key (base64 Ed25519). */
export const machinesRekey: Op<{ machine: string; publicKey: string }, Raw> = (ctx, i) => ctx.hub.rekeyMachine(i.machine, i.publicKey);
/** Names the caller's primary host: the machine that claims the work items they execute. */
export const machinesPrimary: Op<{ machine: string }, Raw> = (ctx, i) => ctx.hub.setPrimaryMachine(i.machine);

// ---- msg -----------------------------------------------------------------------

export const msgSend: Op<api.SendMessage, Raw> = (ctx, m) => ctx.hub.sendMessage(m);
export const msgConversations: Op<void, Raw> = (ctx) => ctx.hub.listConversations();
export const msgMembers: Op<{ conversation: string }, Raw> = (ctx, i) => ctx.hub.getConversation(i.conversation);
export const msgShow: Op<{ id: string }, Raw> = (ctx, i) => ctx.hub.getMessage(i.id);

/** Go ListMessages's path: after/before/limit ≤ 0 are left off (int64 cursors kept exact). */
function messagesPath(conv: string, after: number | bigint, before: number | bigint, limit: number | bigint): string {
  const v = new GoValues();
  if (BigInt(after) > 0n) v.set('after', BigInt(after).toString());
  if (BigInt(before) > 0n) v.set('before', BigInt(before).toString());
  const lim = typeof limit === 'bigint' ? limit : BigInt(Math.trunc(limit));
  if (lim > 0n) v.set('limit', lim.toString());
  const enc = v.encode();
  return '/api/v1/conversations/' + pathEscape(conv) + '/messages' + (enc ? '?' + enc : '');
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
