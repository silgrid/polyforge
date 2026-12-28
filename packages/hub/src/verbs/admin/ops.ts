// The CLI and the station call the same ops, so a check beyond argv's shape (set-role's membership read, a repo's
// non-blank name and url) lives here and neither can skip it. A server body is answered raw: --json hands it through
// byte for byte.

import { api, decode, trimSpace, type GoType } from '@polyforge/contract/host';
import type { AihubClient } from '../../aihub/index.ts';
type RawJSON = Buffer;
type OpContext = { hub: AihubClient; signal?: AbortSignal };
type Op<I, R> = (ctx: OpContext, input: I) => Promise<R>;

/** null: an empty body. */
export type Raw = RawJSON | null;

/** A "null" body is the zero value; a body that does not decode throws. */
export function decodeStruct<T>(t: GoType<T>, raw: Raw): T {
  const v = decode(t, raw ? raw.toString('utf8') : '');
  return (v ?? {}) as T;
}

export const whoami: Op<void, Raw> = (ctx) => ctx.hub.me();

export const usersCreate: Op<api.UserCreateRequest, Raw> = (ctx, req) => ctx.hub.createUser(req);
export const usersList: Op<void, Raw> = (ctx) => ctx.hub.listUsers();
/** For an admin or a human maintainer of an active project. */
export const usersSearch: Op<{ text: string }, Raw> = (ctx, i) => ctx.hub.searchUsers(i.text);

/** Admin only; projectScope "" = unscoped. The answer carries the plaintext once. */
export const apiKeysCreate: Op<{ user: string; name?: string; projectScope?: string }, Raw> = (ctx, i) =>
  ctx.hub.createApiKey({ user_id: i.user, name: i.name ?? '', ...(i.projectScope ? { project_id: i.projectScope } : {}) });
export const apiKeysList: Op<void, Raw> = (ctx) => ctx.hub.listApiKeys();
export const apiKeysRevoke: Op<{ id: string }, Raw> = (ctx, i) => ctx.hub.revokeApiKey(i.id);

export const projectsCreate: Op<{ name: string; description?: string }, Raw> = (ctx, i) => ctx.hub.createProject({ name: i.name, description: i.description ?? '' });
export const projectsList: Op<{ showDeactivated?: boolean }, Raw> = (ctx, i) => ctx.hub.listProjects(i.showDeactivated ?? false);
export const projectsGet: Op<{ project: string }, Raw> = (ctx, i) => ctx.hub.getProject(i.project);

/**
 * repos undefined leaves the inventory unchanged; a list ([] clears) replaces it as a whole, descriptions included.
 * Nothing is sent when a repo has a blank name or url.
 */
export const projectsPatch: Op<{ project: string; repos?: readonly api.ProjectRepo[]; maxRunning?: number }, Raw> = async (ctx, i) => {
  const req: api.ProjectPatchRequest = {};
  if (i.maxRunning !== undefined) req.max_running = i.maxRunning;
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


/** An upsert; role is viewer, writer or maintainer. */
export const projectsMembersAdd: Op<{ project: string; user: string; role: string }, Raw> = (ctx, i) =>
  ctx.hub.patchProject(i.project, { members: [{ user_id: i.user, role: i.role }] });

/** The PATCH upserts and would add a non-member, so the current rows are read first. */
export const projectsMembersSetRole: Op<{ project: string; user: string; role: string }, Raw> = async (ctx, i) => {
  const p = decodeStruct(api.Project, await ctx.hub.getProject(i.project));
  if (!(p.members ?? []).some((m) => m.user_id === i.user)) {
    throw new Error(`${i.user} is not a member of ${i.project}; add them in Settings → Projects before changing their role`);
  }
  return ctx.hub.patchProject(i.project, { members: [{ user_id: i.user, role: i.role }] });
};

export const projectsMembersRemove: Op<{ project: string; users: readonly string[] }, Raw> = (ctx, i) => ctx.hub.patchProject(i.project, { remove_members: [...i.users] });

export const machinesList: Op<void, Raw> = (ctx) => ctx.hub.listMachinesRaw();
/** The machine that claims the work items they execute. */
export const machinesPrimary: Op<{ machine: string }, Raw> = (ctx, i) => ctx.hub.setPrimaryMachine(i.machine);

export type { OpContext };