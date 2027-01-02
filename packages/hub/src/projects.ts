import { projectsCreate, projectsGet, projectsList, projectsListDeleted, projectsMembersAdd, projectsMembersRemove,
  projectsMembersSetRole, projectsPatch, usersSearch, whoami as whoamiOp } from './verbs/admin/ops.ts';
import { descriptionChars, newProjectName, repoDescriptionProblem, repoNameProblem, repoUrlProblem } from '@polyforge/contract';
import type {
  ProjectDetail, ProjectMemberRow, ProjectRepoRow, ProjectRole, ProjectRow, ProjectsHub, ProjectsIssue, ProjectsMe,
} from '@polyforge/contract';
import { hubRows, serverUrl } from './cells.ts';
import { isProfile, record, profileOf, type Accounts, type Data, type DeleteProject, type DeleteRemoteResult, type ReadInput, type WriteInput as Change } from './service/accounts.ts';
export type { DeleteProject, DeleteRemoteResult };
import type { Principal } from '@polyforge/contract';
import { jsonOf, PfRefusal, settled, type api } from '@polyforge/contract/host';
import type { OpContext } from './verbs/admin/ops.ts';
import { isProject } from './service/accounts.ts';
import {
  isLifecycleAction, lifecycleCall, lifecycleInput, projectIssue as issueOf, projectReadFailure as readFailure,
  projectWriteFailure as writeFailure, projectsText, refusedProjectInput as refusedInput, type LifecycleWrite,
} from './projects-lifecycle.ts';
import { failure as problem, PfError, GoRawJSON, line } from '@polyforge/kernel';

const listTimeoutMs = 30_000;
const readTimeoutMs = 15_000;
const writeTimeoutMs = 30_000;
const roles = new Set(['viewer', 'writer', 'maintainer'] as const);
export const userIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const controls = /[\x00-\x1f\x7f-\x9f]/;
const searchChars = 64;
const shownChars = 2000;

type Verify = () => void;

function isRole(value: unknown): value is ProjectRole {
  return typeof value === 'string' && roles.has(value as ProjectRole);
}

function serverAddress(value: unknown): string | undefined {
  const text = line(value, 4096);
  if (!text) return;
  try {
    const url = new URL(serverUrl(text));
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) return url.origin;
  } catch {}
}

export function readWhoami(pf: Accounts['pf'], at: { profile: string; cwd: string }, timeoutMs: number): Promise<unknown> {
  return settled(pf.hub('whoami', at, async ctx => jsonOf(await whoamiOp(ctx)), { timeoutMs }));
}

export function whoamiOf(result: unknown): { me: ProjectsMe } | { unreadable: true } {
  const me = result instanceof PfRefusal ? undefined : meOf(result);
  return me ? { me } : { unreadable: true };
}

export function meOf(value: unknown): ProjectsMe | undefined {
  const doc = record(value) as api.Me | undefined;
  if (!doc?.id) return;
  return {
    id: doc.id, displayName: shown(doc.display_name) || doc.id, kind: doc.user_type === 'machine' ? 'machine' : 'human',
    admin: doc.role === 'admin', ...(doc.project_scope ? { projectScope: doc.project_scope } : {}),
  };
}

function memberOf(row: api.ProjectMember, me: ProjectsMe | undefined): ProjectMemberRow {
  return { id: row.user_id, displayName: shown(row.display_name) || row.user_id, kind: (row.user_type || 'unknown') as ProjectMemberRow['kind'],
    role: row.role as ProjectRole, me: row.user_id === me?.id };
}

function canManage(me: ProjectsMe | undefined, projectId: string, myRole: ProjectRole | null): boolean {
  if (!me) return false;
  return (me.admin && (!me.projectScope || me.projectScope === projectId)) || myRole === 'maintainer';
}

type HeldRepo = { name: string; url: string; description?: string };

function writable(repo: HeldRepo): boolean {
  return Boolean(repo.name.trim() && repo.url.trim()) && repo.name === repo.name.trim() && repo.url === repo.url.trim();
}

export function shown(text: string | undefined): string {
  return text ? text.replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim().slice(0, shownChars) : '';
}

function reposOf(value: unknown): { held: HeldRepo[]; repos: ProjectRepoRow[]; block?: string } {
  if (!Array.isArray(value)) return { held: [], repos: [], block: projectsText.repoUnreadable };
  const held: HeldRepo[] = [];
  const repos: ProjectRepoRow[] = [];
  let unreadable = false;
  for (const raw of value) {
    const { name, url, description } = record(raw) ?? {};
    if (typeof name !== 'string' || typeof url !== 'string' || (description !== undefined && typeof description !== 'string') ||
      [name, url].some(text => text.length > 4096 || controls.test(text))) {
      unreadable = true;
      continue;
    }
    held.push({ name, url, ...(description ? { description } : {}) });
    const note = shown(description);
    repos.push({ name, url, ...(note ? { description: note } : {}) });
  }
  const block = unreadable ? projectsText.repoUnreadable : held.every(writable) ? undefined : projectsText.repoUnwritable;
  return { held, repos, ...(block ? { block } : {}) };
}

function canDelete(me: ProjectsMe | undefined): boolean {
  return Boolean(me?.admin && !me.projectScope);
}

export function projectOf(value: unknown, me: ProjectsMe | undefined):
  { row: ProjectRow; members: ProjectMemberRow[]; repos: ProjectRepoRow[]; reposBlock?: string } | undefined {
  const doc = record(value) as api.Project | undefined;
  if (!doc) return;
  const { id, name, max_running: maxRunning } = doc;
  const members = (doc.members ?? []).map(member => memberOf(member, me));
  const myRole = members.find(member => member.me)?.role ?? null;
  const description = shown(doc.description);
  const { repos, block } = reposOf(doc.repos);
  const deletedAt = typeof doc.deleted_at === 'string' && doc.deleted_at ? doc.deleted_at : undefined;
  return {
    row: {
      id, name, status: doc.status === 'deactivated' ? 'deactivated' : 'active',
      ...(description ? { description } : {}), myRole, memberCount: members.length,
      canManage: canManage(me, id, myRole), canDelete: canDelete(me),
      ...(deletedAt ? { deletedAt } : {}),
      ...(maxRunning === undefined ? {} : { maxRunning }),
    },
    members, repos, ...(block ? { reposBlock: block } : {}),
  };
}

function createBlock(me: ProjectsMe | undefined): string | undefined {
  if (!me) return '无法确认此 AIHub 上的账号。';
  if (me.admin) return;
  if (me.kind === 'machine') return '机器账号不能新建项目。';
  if (me.projectScope) return '此 AIHub 连接的密钥只限一个项目，不能新建项目。';
}

function byStatusThenName(a: ProjectRow, b: ProjectRow): number {
  if (a.status !== b.status) return a.status === 'active' ? -1 : 1;
  return a.name.localeCompare(b.name);
}

type RepoWrite =
  | { action: 'repo-add'; profile: string; project: string; name: string; url: string; description?: string }
  | { action: 'repo-edit'; profile: string; project: string; name: string; was: string; url?: string;
      description?: { text: string; was: string } }
  | { action: 'repo-remove'; profile: string; project: string; name: string; was: string };
type JiraWrite = { action: 'jira-set'; profile: string; project: string; jira: api.ProjectJira }
  | { action: 'jira-unset'; profile: string; project: string };
type WriteInput =
  | { action: 'create'; profile: string; name: string; description?: string }
  | { action: 'member-add' | 'member-role'; profile: string; project: string; user: string; role: ProjectRole }
  | { action: 'member-remove'; profile: string; project: string; user: string }
  | { action: 'max-running'; profile: string; project: string; maxRunning: number }
  | LifecycleWrite | RepoWrite | JiraWrite;

const isJiraWrite = (input: WriteInput): input is JiraWrite => input.action.startsWith('jira-');
const isRepoWrite = (input: WriteInput): input is RepoWrite => input.action.startsWith('repo-');
const isLifecycleWrite = (input: WriteInput): input is LifecycleWrite => isLifecycleAction(input.action);

function repoUrl(value: unknown): string {
  const problem = repoUrlProblem(value);
  if (problem) throw refusedInput(problem, 'url');
  return (value as string).trim();
}

function repoDescription(value: unknown): string {
  const problem = repoDescriptionProblem(value);
  if (problem) throw refusedInput(problem, 'description');
  return (value as string).trim();
}

const repoShapes: Record<RepoWrite['action'], string[]> = {
  'repo-add': ['action,name,profile,project,url', 'action,description,name,profile,project,url'],
  'repo-edit': ['action,name,profile,project,url,was', 'action,description,name,profile,project,was,wasDescription'],
  'repo-remove': ['action,name,profile,project,was'],
};

function repoInput(input: Data, action: RepoWrite['action'], profile: string, keys: string): RepoWrite {
  if (!repoShapes[action].includes(keys)) throw refusedInput('仓库操作的请求无效。');
  const { project, name } = input;
  if (!isProject(project)) throw refusedInput('项目名称无效。');
  if (action === 'repo-add') {
    const nameProblem = repoNameProblem(name);
    if (nameProblem || typeof name !== 'string') throw refusedInput(nameProblem ?? '', 'name');
    const url = repoUrl(input.url);
    const description = input.description === undefined ? '' : repoDescription(input.description);
    return { action, profile, project, name, url, ...(description ? { description } : {}) };
  }
  const held = (value: unknown): value is string => typeof value === 'string' && value.length <= 4096 && !controls.test(value);
  if (!held(name) || !name) throw refusedInput('仓库名称无效。', 'name');
  if (!held(input.was)) throw refusedInput('仓库操作的请求无效。');
  const was = input.was;
  if (action === 'repo-remove') return { action, profile, project, name, was };
  if (input.url !== undefined) return { action, profile, project, name, was, url: repoUrl(input.url) };
  const text = repoDescription(input.description);
  if (typeof input.wasDescription !== 'string' || input.wasDescription.length > shownChars) throw refusedInput('仓库操作的请求无效。');
  return { action, profile, project, name, was, description: { text, was: input.wasDescription } };
}

function wroteNothing(result: unknown): boolean {
  return result instanceof PfRefusal && result.declined;
}


const jiraFields = ['cloud_id', 'done_id', 'done_name', 'jira_id', 'jira_key', 'jira_name', 'site_url', 'type_id', 'type_name'];

function jiraInput(input: Data, action: JiraWrite['action'], profile: string, keys: string): JiraWrite {
  const { project } = input;
  const jira = record(input.jira);
  if (!isProject(project)) throw refusedInput('项目名称无效。');
  if (action === 'jira-unset' && keys === 'action,profile,project') return { action, profile, project };
  if (action !== 'jira-set' || keys !== 'action,jira,profile,project' || !jira || Object.keys(jira).sort().join() !== jiraFields.join()
    || Object.values(jira).some(value => typeof value !== 'string')) throw refusedInput('Jira 设置的请求无效。');
  return { action, profile, project, jira: jira as unknown as api.ProjectJira };
}

function writeInput(input: Data): WriteInput {
  const { action, profile } = input;
  const keys = Object.keys(input).sort().join(',');
  if (!isProfile(profile)) throw refusedInput('请指定有效的 AIHub。');
  if (action === 'create') {
    if (keys !== 'action,name,profile' && keys !== 'action,description,name,profile') throw refusedInput('新建项目的请求无效。');
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!newProjectName.test(name)) throw refusedInput('项目名只能用小写字母、数字、- 和 _，以字母或数字开头，最多 40 个字符。');
    const raw = input.description;
    if (raw !== undefined && (typeof raw !== 'string' || raw.length > descriptionChars || controls.test(raw))) {
      throw refusedInput(`描述最多 ${descriptionChars} 个字符，不能换行。`);
    }
    const description = typeof raw === 'string' ? raw.trim() : '';
    return { action, profile, name, ...(description ? { description } : {}) };
  }
  if (action === 'repo-add' || action === 'repo-edit' || action === 'repo-remove') return repoInput(input, action, profile, keys);
  if (action === 'jira-set' || action === 'jira-unset') return jiraInput(input, action, profile, keys);
  if (isLifecycleAction(action)) return lifecycleInput(input, action, profile, keys);
  if (action === 'max-running') {
    if (keys !== 'action,maxRunning,profile,project') throw refusedInput('最大并发的请求无效。');
    const { project, maxRunning } = input;
    if (!isProject(project)) throw refusedInput('项目名称无效。');
    if (typeof maxRunning !== 'number' || !Number.isSafeInteger(maxRunning) || maxRunning < 1 || maxRunning > 1000) {
      throw refusedInput('最大并发须为 1–1000 的整数。', 'maxRunning');
    }
    return { action, profile, project, maxRunning };
  }
  if (action !== 'member-add' && action !== 'member-role' && action !== 'member-remove') throw refusedInput('不支持的项目操作。');
  const expected = action === 'member-remove' ? 'action,profile,project,user' : 'action,profile,project,role,user';
  if (keys !== expected) throw refusedInput('成员操作的请求无效。');
  const { project, user, role } = input;
  if (!isProject(project)) throw refusedInput('项目名称无效。');
  if (typeof user !== 'string' || !userIdPattern.test(user)) throw refusedInput('用户 ID 无效。');
  if (action === 'member-remove') return { action, profile, project, user };
  if (!isRole(role)) throw refusedInput('角色只能是维护者、可写或只读。');
  return { action, profile, project, user, role };
}

type ProjectWrite = { op: string; run: (ctx: OpContext) => Promise<Buffer | null> };

function writeCall(input: Exclude<WriteInput, RepoWrite | JiraWrite>): ProjectWrite {
  if (isLifecycleWrite(input)) return lifecycleCall(input);
  switch (input.action) {
    case 'create':
      return { op: 'projects create', run: ctx => projectsCreate(ctx, { name: input.name, description: input.description ?? '' }) };
    case 'member-add':
      return { op: 'projects members add', run: ctx => projectsMembersAdd(ctx, { project: input.project, user: input.user, role: input.role }) };
    case 'member-role':
      return { op: 'projects members set-role', run: ctx => projectsMembersSetRole(ctx, { project: input.project, user: input.user, role: input.role }) };
    case 'member-remove':
      return { op: 'projects members remove', run: ctx => projectsMembersRemove(ctx, { project: input.project, users: [input.user] }) };
    case 'max-running':
      return { op: 'projects patch', run: ctx => projectsPatch(ctx, { project: input.project, maxRunning: input.maxRunning }) };
  }
}

/** pf would read leading dashes as a flag. */
function searchText(value: string | null): string {
  const text = (value ?? '').trim().replace(/^-+/, '').trim();
  if (!text || text.length > searchChars || controls.test(text)) throw problem(400, `请输入 1–${searchChars} 个字符的显示名。`);
  return text;
}

export function createProjects({ pf, cwd, registry: registryRead, builtin, deleteProject }: Accounts) {
  const writing = new Set<string>();
  const read = (op: string, profile: string, body: (ctx: OpContext) => Promise<Buffer | null>, timeoutMs = readTimeoutMs) =>
    settled(pf.hub(op, { profile, cwd }, async ctx => jsonOf(await body(ctx)), { timeoutMs }));

  async function whoami(profile: string): Promise<{ me?: ProjectsMe; issue?: ProjectsIssue }> {
    const result = await readWhoami(pf, { profile, cwd }, readTimeoutMs);
    const who = whoamiOf(result);
    if ('me' in who) return { me: who.me };
    if (!(result instanceof PfRefusal)) return { issue: { reason: 'unavailable', error: '无法识别此 AIHub 返回的账号信息。' } };
    return { issue: issueOf('whoami', result) };
  }

  async function hubProjects(profile: string, state: string, server: string | undefined): Promise<ProjectsHub> {
    const base = { profile, state, ...(server ? { server } : {}) };
    if (state !== 'serving' && state !== 'degraded') {
      return { ...base, canCreate: false, createBlock: projectsText.inactive, issue: { reason: 'inactive', error: projectsText.inactive } };
    }
    const [who, listed] = await Promise.all([whoami(profile), read('projects list', profile, ctx => projectsList(ctx, { showDeactivated: true }), listTimeoutMs)]);
    const block = createBlock(who.me);
    const hub: ProjectsHub = { ...base, ...(who.me ? { me: who.me } : {}), canCreate: !block, ...(block ? { createBlock: block } : {}) };
    if (listed instanceof PfRefusal) return { ...hub, issue: issueOf('list', listed) };
    const answer = record(listed) as { items: api.Project[] | null } | undefined;
    if (!answer) return { ...hub, issue: who.issue ?? { reason: 'unavailable', error: '无法识别此 AIHub 返回的项目列表。' } };
    const projects = (answer.items ?? []).flatMap(raw => projectOf(raw, who.me)?.row ?? []).sort(byStatusThenName);
    let deletedProjects: ProjectRow[] | undefined;
    let deletedIssue: ProjectsIssue | undefined;
    if (canDelete(who.me)) {
      const deleted = await read('projects list deleted', profile, ctx => projectsListDeleted(ctx), listTimeoutMs);
      if (deleted instanceof PfRefusal) {
        deletedIssue = issueOf('list', deleted);
      } else {
        const deletedAnswer = record(deleted) as { items: api.Project[] | null } | undefined;
        if (!deletedAnswer) {
          deletedIssue = { reason: 'unavailable', error: '无法识别此 AIHub 返回的已删除项目列表。' };
        } else {
          deletedProjects = (deletedAnswer.items ?? [])
            .filter(raw => typeof raw?.deleted_at === 'string' && raw.deleted_at.length > 0)
            .flatMap(raw => projectOf(raw, who.me)?.row ?? []);
        }
      }
    }
    return {
      ...hub, projects,
      ...(deletedProjects !== undefined ? { deletedProjects } : {}),
      ...(deletedIssue ? { deletedIssue } : {}),
      ...(who.issue ? { issue: who.issue } : {}),
    };
  }

  async function list(verify: Verify): Promise<Data> {
    const [listed, defaultHub] = await Promise.all([settled(registryRead()), builtin?.()]);
    verify();
    if (listed instanceof PfRefusal) {
      return { cells: [], unavailable: `${projectsText.registry}（${listed.detail}）` };
    }
    const registry = hubRows(listed);
    if (!registry) return { cells: [], unavailable: `${projectsText.registry}（返回结果无法识别）` };
    const rows = registry.filter(({ profile }) => profile !== 'default' || defaultHub?.identity !== 'placeholder')
      .map(({ profile, state, row }) => ({ profile, state, server: serverAddress(row.server) }));
    const isBuiltin = (profile: string) => profile === 'default' && defaultHub?.identity === 'builtin';
    rows.sort((a, b) => Number(isBuiltin(b.profile)) - Number(isBuiltin(a.profile)));
    const hubs = await Promise.all(rows.map(async ({ profile, state, server }): Promise<ProjectsHub> =>
      ({ ...await hubProjects(profile, state, server), ...(isBuiltin(profile) ? { builtin: true } : {}) })));
    verify();
    return { cells: hubs };
  }

  function detailOf(profile: string, value: unknown, who: { me?: ProjectsMe; issue?: ProjectsIssue }): ProjectDetail | undefined {
    const parsed = projectOf(value, who.me);
    if (!parsed) return;
    return { profile, project: parsed.row, members: parsed.members,
      repos: parsed.repos, ...(parsed.reposBlock ? { reposBlock: parsed.reposBlock } : {}), ...(who.issue ? { issue: who.issue } : {}) };
  }

  async function detail(profile: string, project: string, verify: Verify): Promise<ProjectDetail> {
    const [who, got] = await Promise.all([whoami(profile), read('projects get', profile, ctx => projectsGet(ctx, { project }))]);
    verify();
    if (got instanceof PfRefusal) throw readFailure('detail', got);
    const answer = detailOf(profile, got, who);
    if (!answer) throw problem(502, '无法识别此 AIHub 返回的项目。');
    return answer;
  }

  async function search(profile: string, text: string, verify: Verify): Promise<Data> {
    const result = await read('users search', profile, ctx => usersSearch(ctx, { text }));
    verify();
    if (result instanceof PfRefusal) throw readFailure('search', result);
    const doc = record(result) as { items: api.UserSummary[] | null; total: number } | undefined;
    if (!doc) throw problem(502, '无法识别此 AIHub 返回的用户列表。');
    const users = (doc.items ?? []).filter(row => row.user_type === 'human').map(row => ({ id: row.id, displayName: shown(row.display_name) || row.id }));
    return { users, total: doc.total };
  }

  async function jiraCall<T>(action: 'jira' | JiraWrite['action'], profile: string, verify: Verify, run: (hub: OpContext['hub']) => Promise<T>) {
    const result = await settled(pf.hub(action, { profile, cwd }, ctx => run(ctx.hub), { timeoutMs: action === 'jira' ? readTimeoutMs : writeTimeoutMs }));
    if (action === 'jira') verify();
    if (result instanceof PfRefusal) throw action === 'jira' ? readFailure(action, result) : writeFailure(action, result);
    return result;
  }

  async function repoPatch(input: RepoWrite, verify: Verify): Promise<ProjectWrite> {
    const got = await read('projects get', input.profile, ctx => projectsGet(ctx, { project: input.project }));
    verify();
    if (got instanceof PfRefusal) throw readFailure('detail', got);
    const doc = record(got);
    if (!doc) throw problem(502, '无法识别此 AIHub 返回的项目。');
    const { held, block } = reposOf(doc.repos);
    if (block) throw problem(409, block);
    let next: HeldRepo[];
    if (input.action === 'repo-add') {
      if (held.some(repo => repo.name === input.name)) throw problem(409, `此项目已有名为「${input.name}」的仓库。`, { field: 'name' });
      next = [...held, { name: input.name, url: input.url, ...(input.description ? { description: input.description } : {}) }];
    } else {
      const named = held.filter(repo => repo.name === input.name);
      if (!named.length) throw problem(409, `仓库「${input.name}」已不在此项目中，请刷新后重试。`);
      const at = named.filter(repo => repo.url === input.was);
      if (!at.length) throw problem(409, `仓库「${input.name}」的地址已被他人修改，请刷新后重试。`);
      if (at.length > 1) throw problem(409, `此项目有多个名称和地址都相同的仓库「${input.name}」，无法确定要修改哪一个。`);
      const [target] = at;
      if (input.action === 'repo-remove') next = held.filter(repo => repo !== target);
      else {
        const { url, description } = input;
        if (description && shown(target.description) !== description.was) {
          throw problem(409, `仓库「${input.name}」的说明已被他人修改，请刷新后重试。`);
        }
        const text = description ? description.text : target.description;
        next = held.map(repo => repo === target ? { name: repo.name, url: url ?? repo.url, ...(text ? { description: text } : {}) } : repo);
      }
    }
    const repos = next.map(repo => ({ ...repo, name: repo.name.trim(), url: repo.url.trim() }));
    return { op: 'projects patch', run: ctx => projectsPatch(ctx, { project: input.project, repos }) };
  }

  async function write(input: WriteInput, verify: Verify): Promise<Data> {
    if (writing.has(input.profile)) throw problem(409, projectsText.busy, { ok: false, outcome: 'refused' });
    writing.add(input.profile);
    try {
      verify();
      if (isJiraWrite(input)) {
        await jiraCall(input.action, input.profile, verify, hub =>
          input.action === 'jira-set' ? hub.setProjectJira(input.project, input.jira) : hub.unsetProjectJira(input.project));
        return { ok: true };
      }
      if (input.action === 'delete') {
        const call = writeCall(input);
        const remote = async (): Promise<DeleteRemoteResult<unknown>> => {
          const result = await read(call.op, input.profile, call.run, writeTimeoutMs);
          if (result instanceof PfRefusal) return { committed: false, declined: result.declined, value: result };
          const doc = record(result);
          const canonical = typeof doc?.name === 'string' && isProject(doc.name) ? doc.name : input.project;
          return { committed: true, project: canonical, value: result };
        };
        let result: unknown;
        let cleanupError: unknown;
        try {
          result = deleteProject ? await deleteProject(input.profile, input.project, remote, verify) : (await remote()).value;
        } catch (error) {
          cleanupError = error;
        }
        try { verify(); } catch (error) {
          if (!(error instanceof PfError)) throw error;
          const extra = cleanupError instanceof PfError && cleanupError.extra ? record(JSON.parse(cleanupError.extra.text)) : undefined;
          const refused = cleanupError !== undefined
            ? extra?.outcome !== 'unknown'
            : wroteNothing(result);
          throw new PfError(error.code, error.detail, new GoRawJSON(JSON.stringify({
            ...JSON.parse(error.extra?.text ?? '{}'), ok: false, outcome: refused ? 'refused' : 'unknown',
          })));
        }
        if (cleanupError !== undefined) throw cleanupError;
        if (result instanceof PfRefusal) throw writeFailure(input.action, result);
        return { ok: true };
      }
      const call = isRepoWrite(input) ? await repoPatch(input, verify) : writeCall(input);
      const [result, who] = await Promise.all([read(call.op, input.profile, call.run, writeTimeoutMs), whoami(input.profile)]);
      try { verify(); } catch (error) {
        if (!(error instanceof PfError)) throw error;
        throw new PfError(error.code, error.detail, new GoRawJSON(JSON.stringify({
          ...JSON.parse(error.extra?.text ?? '{}'), ok: false, outcome: wroteNothing(result) ? 'refused' : 'unknown',
        })));
      }
      if (result instanceof PfRefusal) throw writeFailure(input.action, result);
      const answer = detailOf(input.profile, result, who);
      if (input.action === 'restore') deleteProject?.restored?.(input.profile, answer?.project.name ?? input.project, answer?.project.id);
      return { ok: true, ...(answer ? { detail: answer } : {}) };
    } finally { writing.delete(input.profile); }
  }

  return {
    list: (_p: Principal, input: ReadInput, _signal: AbortSignal) => list(input.verify),
    detail(_p: Principal, input: ReadInput & { project: string | null }, _signal: AbortSignal) {
      const profile = profileOf(input);
      if (!isProject(input.project)) throw problem(400, '项目名称无效。');
      return detail(profile, input.project, input.verify);
    },
    search: (_p: Principal, input: ReadInput & { q: string | null }, _signal: AbortSignal) =>
      search(profileOf(input), searchText(input.q), input.verify),
    async jira(_p: Principal, input: ReadInput & { project: string | null }, _signal: AbortSignal): Promise<Data> {
      const { project } = input;
      if (!isProject(project)) throw problem(400, '项目名称无效。');
      return { ...await jiraCall('jira', profileOf(input), input.verify, hub => hub.projectJira(project)) };
    },
    async jiraChoices(_p: Principal, input: ReadInput & { jira: string | null }, _signal: AbortSignal): Promise<Data> {
      const [cloud, id] = input.jira?.split('/') ?? [];
      if (input.jira !== null && !(cloud && id)) throw problem(400, 'Jira 项目无效。');
      return { ...await jiraCall('jira', profileOf(input), input.verify, (hub): Promise<object> => cloud && id ? hub.jiraOptions(cloud, id) : hub.jiraProjects()) };
    },
    write: (_p: Principal, input: Change, _signal: AbortSignal) => write(writeInput(input.body), input.verify),
  };
}
