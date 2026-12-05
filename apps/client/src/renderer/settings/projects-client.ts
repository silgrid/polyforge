// 设置 → Polyforge → 项目: the host's /api/settings/projects routes (workstation/service/projects.ts). The shapes are
// that file's; the Bundle ships the service alone, so the two are kept in step by hand and by the tests on each side.
import { fetchWithLogin } from '../host-login.ts';

export type ProjectRole = 'viewer' | 'writer' | 'maintainer';
/** The AIHub user a Cell's key belongs to; `projectScope`: the one project id a scoped key is limited to. */
export type ProjectsMe = { id: string; displayName: string; kind: 'human' | 'machine'; admin: boolean; projectScope?: string };
/**
 * `unsupported`: an AIHub without project management; `unavailable`: pf or AIHub failed; `inactive`: the Cell is not
 * running; `stopped`: the host's built-in AIHub is not running.
 */
export type ProjectsIssue = { reason: 'unsupported' | 'unavailable' | 'inactive' | 'stopped'; error: string; code?: string; detail?: string };
export type ProjectRow = {
  id: string; name: string; status: 'active' | 'deactivated'; description?: string;
  /** null: not a member (an admin sees every project). */
  myRole: ProjectRole | null; memberCount: number; canManage: boolean;
};
export type ProjectMemberRow = { id: string; displayName: string; kind: 'human' | 'machine' | 'unknown'; role: ProjectRole; me: boolean };
export type ProjectsCell = {
  profile: string; state: string; server?: string; me?: ProjectsMe;
  /** The default Cell is the host's built-in AIHub (listed first, named 「内置 AIHub」). */
  builtin?: true;
  canCreate: boolean; createBlock?: string; projects?: ProjectRow[]; issue?: ProjectsIssue;
};
export type ProjectsList = { cells: ProjectsCell[]; unavailable?: string };
/** One repo of the project's task-repo inventory: a claim clones `url` into the work item's capsule as repos/<name>. */
export type ProjectRepoRow = { name: string; url: string; description?: string };
export type ProjectDetail = {
  profile: string; project: ProjectRow; members: ProjectMemberRow[]; repos: ProjectRepoRow[];
  /** Why a manager cannot change the repos here (pf would not write the list back as it is). */
  reposBlock?: string;
  issue?: ProjectsIssue;
};
export type ProjectUser = { id: string; displayName: string };
export type ProjectWrite =
  | { action: 'create'; profile: string; name: string; description?: string }
  | { action: 'member-add' | 'member-role'; profile: string; project: string; user: string; role: ProjectRole }
  | { action: 'member-remove'; profile: string; project: string; user: string }
  | { action: 'repo-add'; profile: string; project: string; name: string; url: string; description?: string }
  // `was`: the address the page showed; the host refuses the change when another client re-pointed the repo since. A
  // description change names the description the page showed too ('' for none): `description: ''` clears it.
  | { action: 'repo-edit'; profile: string; project: string; name: string; was: string; url: string }
  | { action: 'repo-edit'; profile: string; project: string; name: string; was: string; description: string; wasDescription: string }
  | { action: 'repo-remove'; profile: string; project: string; name: string; was: string };

// The host's input rules for a repo (projects.ts), checked here first so the page says what is wrong before sending.
const repoNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function repoNameProblem(name: string): string | undefined {
  if (!repoNamePattern.test(name) || name.includes('..') || name.endsWith('.lock')) {
    return '仓库名只能用字母、数字、.、- 和 _，以字母或数字开头，最多 64 个字符，不能含「..」或以 .lock 结尾。';
  }
}

export function repoUrlProblem(url: string): string | undefined {
  const text = url.trim();
  if (!text) return '请填写仓库地址。';
  if (text.length > 2048 || /[\s\x00-\x1f\x7f-\x9f]/.test(text) || text.startsWith('-')) {
    return '仓库地址不能含空白或控制字符，不能以 - 开头，最多 2048 个字符。';
  }
  if (/^https?:\/\/[^/]*@/i.test(text) || /^[a-z][a-z0-9+.-]*:\/\/[^/@]*:[^/@]*@/i.test(text)) {
    return '地址里不要写账号、密码或令牌：认领工单的主机用自己的 git 凭据克隆。';
  }
}

export function repoDescriptionProblem(description: string): string | undefined {
  if (description.trim().length > 500 || /[\x00-\x1f\x7f-\x9f]/.test(description)) return '仓库说明最多 500 个字符，不能换行或含控制字符。';
}

/**
 * A refusal in the host's words; pf's own text rides along as `detail` for the 「详情」 fold (ui.tsx useSettingsAction),
 * and `field` names the request field it is about (a repo's `name`, `url` or `description`).
 */
export class ProjectsError extends Error {
  readonly detail?: string;
  readonly field?: string;

  constructor(message: string, detail?: string, field?: string) {
    super(message);
    this.detail = detail;
    this.field = field;
  }
}

const api = '/api/settings/projects';

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

async function request(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetchWithLogin(path, { credentials: 'same-origin', redirect: 'error', cache: 'no-store', ...init });
  } catch (failure) {
    if (failure instanceof DOMException && failure.name === 'AbortError') throw failure;
    throw new ProjectsError('无法连接主机，请重试。');
  }
  const body = object(await response.json().catch(() => undefined));
  if (!response.ok || !body) {
    const text = (key: string) => typeof body?.[key] === 'string' ? body[key] as string : undefined;
    throw new ProjectsError(text('error') ?? `主机请求失败（HTTP ${response.status}）。`, text('detail'), text('field'));
  }
  return body;
}

const isRole = (value: unknown): value is ProjectRole => value === 'viewer' || value === 'writer' || value === 'maintainer';

function projectRow(value: unknown): ProjectRow | undefined {
  const row = object(value);
  if (!row || typeof row.id !== 'string' || typeof row.name !== 'string' || (row.myRole !== null && !isRole(row.myRole))) return;
  return {
    id: row.id, name: row.name, status: row.status === 'deactivated' ? 'deactivated' : 'active',
    ...(typeof row.description === 'string' && row.description ? { description: row.description } : {}),
    myRole: row.myRole as ProjectRole | null, memberCount: typeof row.memberCount === 'number' ? row.memberCount : 0,
    canManage: row.canManage === true,
  };
}

function issue(value: unknown): ProjectsIssue | undefined {
  const row = object(value);
  if (!row || typeof row.error !== 'string') return;
  const reason = row.reason === 'unsupported' || row.reason === 'inactive' || row.reason === 'stopped' ? row.reason : 'unavailable';
  return { reason, error: row.error, ...(typeof row.code === 'string' ? { code: row.code } : {}),
    ...(typeof row.detail === 'string' ? { detail: row.detail } : {}) };
}

function detailOf(value: unknown): ProjectDetail {
  const row = object(value);
  const project = projectRow(row?.project);
  if (!row || typeof row.profile !== 'string' || !project || !Array.isArray(row.members)) throw new Error('主机返回了无法识别的项目详情。');
  const members = row.members.flatMap((raw): ProjectMemberRow[] => {
    const member = object(raw);
    if (!member || typeof member.id !== 'string' || !isRole(member.role)) return [];
    const kind = member.kind === 'human' || member.kind === 'machine' ? member.kind : 'unknown';
    return [{ id: member.id, displayName: typeof member.displayName === 'string' ? member.displayName : member.id, kind,
      role: member.role, me: member.me === true }];
  });
  const repos = (Array.isArray(row.repos) ? row.repos : []).flatMap((raw): ProjectRepoRow[] => {
    const repo = object(raw);
    if (!repo || typeof repo.name !== 'string' || typeof repo.url !== 'string') return [];
    return [{ name: repo.name, url: repo.url, ...(typeof repo.description === 'string' && repo.description ? { description: repo.description } : {}) }];
  });
  const found = issue(row.issue);
  return { profile: row.profile, project, members, repos, ...(typeof row.reposBlock === 'string' ? { reposBlock: row.reposBlock } : {}),
    ...(found ? { issue: found } : {}) };
}

export async function readProjects(signal?: AbortSignal): Promise<ProjectsList> {
  const body = await request(api, { signal });
  if (!Array.isArray(body.cells)) throw new Error('主机返回了无法识别的项目列表。');
  const cells = body.cells.flatMap((raw): ProjectsCell[] => {
    const cell = object(raw);
    if (!cell || typeof cell.profile !== 'string') return [];
    const me = object(cell.me);
    const found = issue(cell.issue);
    return [{
      profile: cell.profile, state: typeof cell.state === 'string' ? cell.state : 'unknown',
      ...(typeof cell.server === 'string' ? { server: cell.server } : {}), ...(cell.builtin === true ? { builtin: true as const } : {}),
      ...(me && typeof me.id === 'string' ? { me: {
        id: me.id, displayName: typeof me.displayName === 'string' ? me.displayName : me.id, kind: me.kind === 'machine' ? 'machine' : 'human',
        admin: me.admin === true, ...(typeof me.projectScope === 'string' ? { projectScope: me.projectScope } : {}),
      } } : {}),
      canCreate: cell.canCreate === true, ...(typeof cell.createBlock === 'string' ? { createBlock: cell.createBlock } : {}),
      ...(Array.isArray(cell.projects) ? { projects: cell.projects.flatMap(row => projectRow(row) ?? []) } : {}),
      ...(found ? { issue: found } : {}),
    }];
  });
  return { cells, ...(typeof body.unavailable === 'string' ? { unavailable: body.unavailable } : {}) };
}

export async function readProject(profile: string, project: string, signal?: AbortSignal): Promise<ProjectDetail> {
  return detailOf(await request(`${api}/detail?${new URLSearchParams({ profile, project })}`, { signal }));
}

export async function searchUsers(profile: string, q: string, signal?: AbortSignal): Promise<{ users: ProjectUser[]; total: number }> {
  const body = await request(`${api}/users?${new URLSearchParams({ profile, q })}`, { signal });
  if (!Array.isArray(body.users)) throw new Error('主机返回了无法识别的用户列表。');
  const users = body.users.flatMap(raw => {
    const user = object(raw);
    return user && typeof user.id === 'string' ? [{ id: user.id, displayName: typeof user.displayName === 'string' ? user.displayName : user.id }] : [];
  });
  return { users, total: typeof body.total === 'number' ? body.total : users.length };
}

/** A project write; the answer's detail is the project after it (absent when the host could not derive it: read again). */
export async function writeProject(input: ProjectWrite): Promise<{ detail?: ProjectDetail }> {
  const body = await request(api, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
  return body.detail === undefined ? {} : { detail: detailOf(body.detail) };
}
