// 设置 → Polyforge → 项目: the host's /api/settings/projects routes (packages/hub/src/projects.ts); the shapes and the
// repo input rules are @polyforge/contract's (packages/contract/src/projects.ts).
import type {
  ProjectDetail, ProjectMemberRow, ProjectRepoRow, ProjectRole, ProjectRow, ProjectsHub, ProjectsIssue, ProjectsList, ProjectUser, ProjectWrite,
} from '@polyforge/contract';
import { hostJson } from '../../kit/host-login.ts';
import { object } from '@polyforge/contract';

// A refusal is a HostError in the host's words; pf's own text rides along as its `detail` for the 「详情」 fold (ui.tsx
// useSettingsAction), and the host's `field` names the request field it is about (a repo's `name`, `url` or `description`).
const api = '/api/settings/projects';

function projectRow(value: unknown): ProjectRow {
  const row = object(value) ?? {};
  return {
    id: row.id as string, name: row.name as string, status: row.status === 'deactivated' ? 'deactivated' : 'active',
    ...(row.description ? { description: row.description as string } : {}),
    myRole: row.myRole as ProjectRole | null, memberCount: typeof row.memberCount === 'number' ? row.memberCount : 0,
    canManage: row.canManage === true,
  };
}

function issue(value: unknown): ProjectsIssue | undefined {
  const row = object(value);
  if (!row || !row.error) return;
  const reason = row.reason === 'unsupported' || row.reason === 'inactive' || row.reason === 'stopped' ? row.reason : 'unavailable';
  return { reason, error: row.error as string, ...(row.code ? { code: row.code as string } : {}),
    ...(row.detail ? { detail: row.detail as string } : {}) };
}

function detailOf(value: unknown): ProjectDetail {
  const row = object(value) ?? {};
  const members = (Array.isArray(row.members) ? row.members : []).map((raw): ProjectMemberRow => {
    const member = object(raw) ?? {};
    return { id: member.id as string, displayName: (member.displayName as string) || (member.id as string),
      kind: member.kind === 'human' || member.kind === 'machine' ? member.kind : 'unknown',
      role: member.role as ProjectRole, me: member.me === true };
  });
  const repos = (Array.isArray(row.repos) ? row.repos : []).map((raw): ProjectRepoRow => {
    const repo = object(raw) ?? {};
    return { name: repo.name as string, url: repo.url as string, ...(repo.description ? { description: repo.description as string } : {}) };
  });
  const found = issue(row.issue);
  return { profile: row.profile as string, project: projectRow(row.project), members, repos,
    ...(row.reposBlock ? { reposBlock: row.reposBlock as string } : {}), ...(found ? { issue: found } : {}) };
}

export async function readProjects(signal?: AbortSignal): Promise<ProjectsList> {
  const body = await hostJson(api, { signal });
  const cells = (body.cells as ProjectsHub[]).map((raw): ProjectsHub => {
    const cell = object(raw) ?? {};
    const me = object(cell.me);
    const found = issue(cell.issue);
    return {
      profile: cell.profile as string, state: typeof cell.state === 'string' ? cell.state : 'unknown',
      ...(cell.server ? { server: cell.server as string } : {}), ...(cell.builtin === true ? { builtin: true as const } : {}),
      ...(me && me.id ? { me: {
        id: me.id as string, displayName: (me.displayName as string) || (me.id as string), kind: me.kind === 'machine' ? 'machine' : 'human',
        admin: me.admin === true, ...(me.projectScope ? { projectScope: me.projectScope as string } : {}),
      } } : {}),
      canCreate: cell.canCreate === true, ...(cell.createBlock ? { createBlock: cell.createBlock as string } : {}),
      ...(Array.isArray(cell.projects) ? { projects: cell.projects.map(projectRow) } : {}),
      ...(found ? { issue: found } : {}),
    };
  });
  return { cells, ...(body.unavailable ? { unavailable: body.unavailable as string } : {}) };
}

export async function readProject(profile: string, project: string, signal?: AbortSignal): Promise<ProjectDetail> {
  return detailOf(await hostJson(`${api}/detail?${new URLSearchParams({ profile, project })}`, { signal }));
}

export async function searchUsers(profile: string, q: string, signal?: AbortSignal): Promise<{ users: ProjectUser[]; total: number }> {
  const body = await hostJson(`${api}/users?${new URLSearchParams({ profile, q })}`, { signal });
  if (!Array.isArray(body.users)) throw new Error('主机返回了无法识别的用户列表。');
  const users = body.users.flatMap(raw => {
    const user = object(raw);
    return user && typeof user.id === 'string' ? [{ id: user.id, displayName: typeof user.displayName === 'string' ? user.displayName : user.id }] : [];
  });
  return { users, total: typeof body.total === 'number' ? body.total : users.length };
}

/** A project write; the answer's detail is the project after it (absent when the host could not derive it: read again). */
export async function writeProject(input: ProjectWrite): Promise<{ detail?: ProjectDetail }> {
  const body = await hostJson(api, { method: 'POST', body: input });
  return body.detail === undefined ? {} : { detail: detailOf(body.detail) };
}
