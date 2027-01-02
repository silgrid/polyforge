import { api, decode, trimSpace, type GoType } from '@polyforge/contract/host';
import type { AihubClient } from '../../aihub/index.ts';
type RawJSON = Buffer;
type OpContext = { hub: AihubClient; signal?: AbortSignal };
type Op<I, R> = (ctx: OpContext, input: I) => Promise<R>;

export type Raw = RawJSON | null;

export function decodeStruct<T>(t: GoType<T>, raw: Raw): T {
  const v = decode(t, raw ? raw.toString('utf8') : '');
  return (v ?? {}) as T;
}

export const whoami: Op<void, Raw> = (ctx) => ctx.hub.me();

export const usersCreate: Op<api.UserCreateRequest, Raw> = (ctx, req) => ctx.hub.createUser(req);
export const usersList: Op<void, Raw> = (ctx) => ctx.hub.listUsers();
export const usersSearch: Op<{ text: string }, Raw> = (ctx, i) => ctx.hub.searchUsers(i.text);

export const apiKeysCreate: Op<{ user: string; name?: string; projectScope?: string }, Raw> = (ctx, i) =>
  ctx.hub.createApiKey({ user_id: i.user, name: i.name ?? '', ...(i.projectScope ? { project_id: i.projectScope } : {}) });
export const apiKeysList: Op<void, Raw> = (ctx) => ctx.hub.listApiKeys();
export const apiKeysRevoke: Op<{ id: string }, Raw> = (ctx, i) => ctx.hub.revokeApiKey(i.id);

export const projectsCreate: Op<{ name: string; description?: string }, Raw> = (ctx, i) => ctx.hub.createProject({ name: i.name, description: i.description ?? '' });
export const projectsList: Op<{ showDeactivated?: boolean }, Raw> = (ctx, i) => ctx.hub.listProjects(i.showDeactivated ?? false);
export const projectsListDeleted: Op<void, Raw> = (ctx) => ctx.hub.listDeletedProjects();
export const projectsGet: Op<{ project: string }, Raw> = (ctx, i) => ctx.hub.getProject(i.project);
export const projectsDeactivate: Op<{ project: string }, Raw> = (ctx, i) => ctx.hub.deactivateProject(i.project);
export const projectsRestore: Op<{ project: string }, Raw> = (ctx, i) => ctx.hub.restoreProject(i.project);
export const projectsDelete: Op<{ project: string; dryRun?: boolean }, Raw> = (ctx, i) =>
  ctx.hub.softDeleteProject(i.project, Boolean(i.dryRun));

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
export const machinesPrimary: Op<{ machine: string }, Raw> = (ctx, i) => ctx.hub.setPrimaryMachine(i.machine);

export type { OpContext };