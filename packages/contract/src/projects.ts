// 设置 → Polyforge → 项目: the host service's /api/settings/projects routes (its projects.ts) and the page that reads and
// changes them (settings/projects-client.ts), with the input rules for a repo both check: the page before sending, the
// host before pf runs.

/** A Cell (pf profile) name as the host's data routes take it; the page checks rows it gets with the same rule. */
export const hubNamePattern = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** A project name as the host's data routes take it; the page checks rows it gets with the same rule. */
export const projectNamePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export type ProjectRole = 'viewer' | 'writer' | 'maintainer';
/** The calling key's user on one AIHub; `projectScope` is the project id a scoped key is limited to. */
export type ProjectsMe = { id: string; displayName: string; kind: 'human' | 'machine'; admin: boolean; projectScope?: string };
/**
 * Why a Cell's projects (or a part of them) cannot be shown or changed: `unsupported` an AIHub without project
 * management (no /api/v1/me), `unavailable` pf or AIHub failed, `inactive` a Cell that is not serving, `stopped` the
 * host's built-in AIHub is not running.
 *
 * Transition: `unsupported` keeps an AIHub without project management readable (the host's projects.ts says what goes
 * with it). Delete it at the v0.3.0 release (v0.3.0 正式版发布时删除), together with the other compat code of the
 * v0.3.0 release list.
 */
export type ProjectsIssue = { reason: 'unsupported' | 'unavailable' | 'inactive' | 'stopped'; error: string; code?: string; detail?: string };
export type ProjectRow = {
  id: string; name: string; status: 'active' | 'deactivated'; description?: string;
  /** null: not a member (an admin sees every project). */
  myRole: ProjectRole | null; memberCount: number; canManage: boolean;
  /** The project's max_running, when AIHub reported it. */
  maxRunning?: number;
};
export type ProjectMemberRow = { id: string; displayName: string; kind: 'human' | 'machine' | 'unknown'; role: ProjectRole; me: boolean };
export type ProjectsHub = {
  profile: string; state: string; server?: string; me?: ProjectsMe;
  /** The default Cell is the host's built-in AIHub: the page names it 「内置 AIHub」 and lists it first. */
  builtin?: true;
  /** Whether the page offers 「新建项目」; `createBlock` says why not. */
  canCreate: boolean; createBlock?: string;
  projects?: ProjectRow[]; issue?: ProjectsIssue;
};
export type ProjectsList = { cells: ProjectsHub[]; unavailable?: string };
/** One repo of the project's task-repo inventory: a claim clones `url` into the work item's capsule as repos/<name>. */
export type ProjectRepoRow = { name: string; url: string; description?: string };
export type ProjectDetail = {
  profile: string; project: ProjectRow; members: ProjectMemberRow[]; repos: ProjectRepoRow[];
  /** Why the repos cannot be changed here even by a manager: pf would not write the list back as AIHub holds it. */
  reposBlock?: string;
  issue?: ProjectsIssue;
};
export type ProjectUser = { id: string; displayName: string };
export type ProjectWrite =
  | { action: 'create'; profile: string; name: string; description?: string }
  | { action: 'member-add' | 'member-role'; profile: string; project: string; user: string; role: ProjectRole }
  | { action: 'member-remove'; profile: string; project: string; user: string }
  | { action: 'max-running'; profile: string; project: string; maxRunning: number }
  | { action: 'repo-add'; profile: string; project: string; name: string; url: string; description?: string }
  // `was`: the address the page showed; the host refuses the change when another client re-pointed the repo since. A
  // description change names the description the page showed too ('' for none): `description: ''` clears it.
  | { action: 'repo-edit'; profile: string; project: string; name: string; was: string; url: string }
  | { action: 'repo-edit'; profile: string; project: string; name: string; was: string; description: string; wasDescription: string }
  | { action: 'repo-remove'; profile: string; project: string; name: string; was: string };

/** AIHub's own project name rule (internal/aihub/core/admin.go), checked before a create is sent and before pf runs. */
export const newProjectName = /^[a-z0-9][a-z0-9-_]{0,39}$/;
// A new repo's name is its capsule directory (repos/<name>) and a git ref segment (refs/pf-task/<name>).
const repoNamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const controls = /[\x00-\x1f\x7f-\x9f]/;
/** The most characters of a project's or a repo's description. */
export const descriptionChars = 500;
const repoUrlChars = 2048;

/** What is wrong with a new repo's name, or undefined. */
export function repoNameProblem(name: unknown): string | undefined {
  if (typeof name !== 'string' || !repoNamePattern.test(name) || name.includes('..') || name.endsWith('.lock')) {
    return '仓库名只能用字母、数字、.、- 和 _，以字母或数字开头，最多 64 个字符，不能含「..」或以 .lock 结尾。';
  }
}

/** What is wrong with a repo address (trimmed): one the claiming host can clone, on one line, without credentials. */
export function repoUrlProblem(url: unknown): string | undefined {
  const text = typeof url === 'string' ? url.trim() : '';
  if (!text) return '请填写仓库地址。';
  if (text.length > repoUrlChars || /\s/.test(text) || controls.test(text) || text.startsWith('-')) {
    return `仓库地址不能含空白或控制字符，不能以 - 开头，最多 ${repoUrlChars} 个字符。`;
  }
  if (/^https?:\/\/[^/]*@/i.test(text) || /^[a-z][a-z0-9+.-]*:\/\/[^/@]*:[^/@]*@/i.test(text)) {
    return '地址里不要写账号、密码或令牌：认领工单的主机用自己的 git 凭据克隆。';
  }
}

/** What is wrong with a repo description as entered (trimmed: one line of at most descriptionChars characters). */
export function repoDescriptionProblem(description: unknown): string | undefined {
  if (typeof description !== 'string' || controls.test(description) || description.trim().length > descriptionChars) {
    return `仓库说明最多 ${descriptionChars} 个字符，不能换行或含控制字符。`;
  }
}
