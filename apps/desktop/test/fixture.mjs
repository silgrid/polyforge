import { createHash } from 'node:crypto';
import { createServer as httpServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { candidateHarnesses, handoverText, harnessLabel, newProjectName, repoDescriptionProblem, repoNameProblem, repoUrlProblem } from '@polyforge/contract';
import { LiveReply } from '@polyforge/session';
import { createAutomationsFixture } from './automations-host.mjs';
import { createButler } from './butler-fixture.mjs';
import { createCodex } from './codex-fixture.mjs';
import { createSharesHost } from './shares-host.mjs';
import { createSkills } from './skills-host.mjs';
import { changedLines, savedAt, versionNames } from './versions-fixture.mjs';

export const placeId = path => `workspace-${createHash('sha256').update(path).digest('hex').slice(0, 32)}`;

const password = 'fixture-secret';
const user = text => ({ role: 'user', content: [{ type: 'text', text }] });
const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }] });
const seeds = [
  { id: 'seed-pi', harness: 'pi', name: 'Pi 历史', context: [user('历史提问'), assistant('Pi 历史回答')] },
  { id: 'seed-claude', harness: 'claude', name: 'Claude 历史', context: [user('Claude 历史问题'), assistant('Claude 历史回答')] },
  { id: 'seed-unknown', harness: 'other', name: '未知会话', context: [assistant('未知引擎历史')] },
];
const baseRows = structuredClone(seeds);

const builtinAgents = [
  { id: 'liaison', builtin: true, name: '联络员', note: '收下队友没写给哪个会话的信，转给对的会话', onDuty: true, public: true, access: 'look',
    prompt: '你是这台主机的联络员。\n\n收到信，先看是不是只是告知：\n- 不用做、也不用回的，直接标办完了。\n\n不是告知的，挑会话：\n- 看清信要什么、说的是哪个项目。\n- 只有一个明显合适的，就转给它。\n- 没有合适的，留给用户。',
    fixed: '下面是主机固定的做法。和上面写的不一样时，照这里的。\n\n你只联络：不调查，不动手做事，不替用户答应任何事，也不新开会话。' },
];

const agentText = ({ note, prompt, opening, openings }) => ({ note, prompt, ...(opening && { opening }), ...(openings && { openings }) });
const sameAgentText = (one, other) => isDeepStrictEqual(agentText(one), agentText(other));
const withAgentText = ({ opening: _opening, openings: _openings, ...row }, text) => ({ ...row, ...agentText(text) });
const agentTextChanges = (before, after) => {
  const parts = ({ note, prompt, opening, openings }) => ({ note, opening, ...openings, prompt });
  const [old, next] = [parts(before), parts(after)];
  return [...new Set([...Object.keys(old), ...Object.keys(next)])].filter(part => (old[part] ?? '') !== (next[part] ?? ''))
    .map(part => ({ part, lines: changedLines(old[part], next[part]) }));
};

const workflowPermission = { id: 'custom', label: '自定义', tag: '软约束', description: '只在项目内改文件，直接运行命令；不能用联网工具。',
  access: { autonomy: 'full', files: 'workspace', network: 'off', confirm: [], deny: [] } };
const workflowPermissions = { requested: workflowPermission, active: null, presets: [], reason: '工作流编辑会话只能改自己的副本，权限不能换。' };

const workspaceRoot = '/fixture';
function fixtureWorkspaces(options = {}) {
  const protectedRows = options.protected === undefined ? []
    : Array.isArray(options.protected) ? options.protected.map(row => ({ path: row.path, reason: row.reason }))
      : Object.entries(options.protected).map(([path, reason]) => ({ path, reason }));
  return {
    aliases: options.aliases ?? {},
    list: structuredClone(options.list ?? [{ path: '/fixture/work', name: 'work', bindings: [] }]).map(item => ({ id: placeId(item.path), ...item })),
    unregistered: structuredClone(options.unregistered ?? []),
    cells: structuredClone(options.cells ?? [{ profile: 'default', state: 'serving', configHash: 'sha-1' }]),
    unavailable: options.unavailable,
    directories: new Set(options.directories ?? ['/fixture/alpha', '/fixture/beta', '/fixture/beta/inner']),
    files: new Set(options.files ?? []),
    home: options.home ?? workspaceRoot,
    platform: options.platform ?? 'linux',
    protected: protectedRows,
    candidates: options.candidates ?? { default: [{ name: 'polyforge', description: '主仓库' }, { name: 'sandbox' }] },
    known: new Set(options.known ?? ['polyforge', 'sandbox', 'docs']),
    initFailures: options.initFailures ?? 0,
    deleted: structuredClone(options.deleted ?? []),
    bindRefusals: structuredClone(options.bindRefusals ?? []),
  };
}
const insideOf = (path, parent) => path === parent || path.startsWith(`${parent}/`);

const projectUsers = [
  { id: 'usr_me', name: '张三', type: 'human', admin: false }, { id: 'usr_li', name: '李四', type: 'human' },
  { id: 'usr_li2', name: '李四', type: 'human' }, { id: 'usr_wang', name: '王五', type: 'human' },
  { id: 'usr_zhao', name: '赵六', type: 'human' }, { id: 'usr_bot', name: 'build-bot', type: 'machine' },
  { id: 'usr_root', name: '管理员', type: 'human', admin: true },
];
const projectCells = [{ profile: 'default', state: 'serving', server: 'https://hub.example.test', me: 'usr_me', projects: [
  { name: 'polyforge', description: '主仓库', members: [['usr_me', 'maintainer'], ['usr_li', 'writer'], ['usr_bot', 'writer']],
    repos: [{ name: 'polyforge', url: 'https://github.com/silgrid/polyforge.git' }] },
  { name: 'workbench', members: [['usr_wang', 'maintainer'], ['usr_me', 'writer'], ['usr_zhao', 'viewer']],
    repos: [{ name: 'workbench', url: 'git@git.example.test:team/workbench.git' }] },
] }];
const projectText = {
  lastMaintainer: '项目至少要保留一名维护者。',
  manage: '只有项目维护者或管理员能管理成员。', inactive: '此 AIHub 当前未运行，无法读取项目。',
  manageRepos: '只有项目维护者或管理员能管理仓库。',
  repoUnwritable: '此项目有仓库的名称或地址为空或带首尾空白，pf 无法原样写回，暂不能在此修改仓库。',
};
const noJira = { cloud_id: '', site_url: '', jira_id: '', jira_key: '', jira_name: '', type_id: '', type_name: '', done_id: '', done_name: '' };
const jiraProjects = [
  { cloud_id: 'cloud-1', site_url: 'https://example.atlassian.net', jira_id: '10000', jira_key: 'PLAT', jira_name: '平台组' },
  { cloud_id: 'cloud-1', site_url: 'https://example.atlassian.net', jira_id: '10001', jira_key: 'OPS', jira_name: '运维' },
];
const jiraOptions = { types: [{ id: '1', name: 'Task' }, { id: '2', name: 'Bug' }], done: [{ id: '41', name: 'Done' }, { id: '42', name: '已关闭' }] };
const reposUnwritable = repos => repos.some(({ name, url }) => !name.trim() || !url.trim() || name !== name.trim() || url !== url.trim());

function createProjectsHub(options = {}, created, deleted) {
  const users = structuredClone(options.users ?? projectUsers);
  const cells = structuredClone(options.cells ?? projectCells).map(cell => ({ ...cell, projects: (cell.projects ?? []).map(project => ({
    id: `prj_${project.name}`, description: '', status: 'active', repos: [], max_running: 8, settings: {}, settings_rev: 0, ...project,
    members: project.members.map(([id, role]) => ({ id, role })) })) }));
  let failure;
  const send = (response, value, status = 200) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
    return true;
  };
  const user = id => users.find(row => row.id === id);
  const meOf = cell => {
    const row = user(cell.me);
    return { id: row.id, displayName: row.name, kind: row.type, admin: Boolean(row.admin), ...(cell.scope ? { projectScope: cell.scope } : {}) };
  };
  const roleOf = (cell, project) => project.members.find(member => member.id === cell.me)?.role ?? null;
  const canDelete = cell => Boolean(meOf(cell).admin && !cell.scope);
  const manages = (cell, project) => meOf(cell).admin && (!cell.scope || cell.scope === project.id) || roleOf(cell, project) === 'maintainer';
  const visible = cell => cell.projects.filter(project => !project.deletedAt && (!cell.scope || cell.scope === project.id) && (meOf(cell).admin || roleOf(cell, project)));
  const row = (cell, project) => ({ id: project.id, name: project.name, status: project.status,
    ...(project.description ? { description: project.description } : {}), myRole: roleOf(cell, project),
    memberCount: project.members.length, canManage: manages(cell, project), canDelete: canDelete(cell),
    ...(project.deletedAt ? { deletedAt: project.deletedAt } : {}), maxRunning: project.max_running });
  const detail = (cell, project) => ({ profile: cell.profile, project: row(cell, project), members: project.members.map(member => ({
    id: member.id, displayName: user(member.id)?.name ?? member.id, kind: user(member.id)?.type ?? 'human',
    role: member.role, me: member.id === cell.me })), repos: structuredClone(project.repos),
    ...(reposUnwritable(project.repos) ? { reposBlock: projectText.repoUnwritable } : {}) });
  const refuse = (response, status, error, extra = {}) => send(response, { error, ...extra, ok: false, outcome: 'refused' }, status);

  function list() {
    const ordered = [...cells].sort((a, b) => Number(Boolean(b.builtin)) - Number(Boolean(a.builtin)));
    return { cells: ordered.map(cell => {
      const base = { profile: cell.profile, state: cell.state, ...(cell.server ? { server: cell.server } : {}), ...(cell.builtin ? { builtin: true } : {}) };
      if (cell.state !== 'serving' && cell.state !== 'degraded') {
        return { ...base, canCreate: false, createBlock: projectText.inactive, issue: { reason: 'inactive', error: projectText.inactive } };
      }
      const me = meOf(cell);
      const block = me.admin ? undefined
        : me.kind === 'machine' ? '机器账号不能新建项目。'
        : cell.scope ? '此 AIHub 连接的密钥只限一个项目，不能新建项目。' : undefined;
      const projects = visible(cell).map(project => row(cell, project))
        .sort((a, b) => a.status === b.status ? a.name.localeCompare(b.name) : a.status === 'active' ? -1 : 1);
      const deletedProjects = canDelete(cell) && !cell.deletedIssue
        ? cell.projects.filter(project => Boolean(project.deletedAt)).map(project => row(cell, project))
        : undefined;
      return { ...base, me, canCreate: !block, ...(block ? { createBlock: block } : {}), projects,
        ...(deletedProjects !== undefined ? { deletedProjects } : {}),
        ...(canDelete(cell) && cell.deletedIssue ? { deletedIssue: cell.deletedIssue } : {}) };
    }) };
  }

  function route(request, response, method, pathname, searchParams, input) {
    const cell = cells.find(item => item.profile === (method === 'POST' ? input?.profile : searchParams.get('profile')));
    if (pathname === '/api/settings/projects' && method === 'GET') return send(response, list());
    if (pathname === '/api/settings/projects/detail' && method === 'GET') {
      const project = cell && visible(cell).find(item => item.name === searchParams.get('project'));
      if (!project) return send(response, { error: '项目不存在，或你已不是该项目的成员。', code: 'CORE-404', detail: 'CORE-404: project not found' }, 404);
      return send(response, detail(cell, project));
    }
    if (pathname === '/api/settings/projects/users' && method === 'GET') {
      if (!cell) return send(response, { error: '请指定有效的 AIHub。' }, 400);
      if (!meOf(cell).admin && !cell.projects.some(project => roleOf(cell, project) === 'maintainer')) {
        return send(response, { error: '只有项目维护者或管理员能搜索用户。', code: 'AUTH-403' }, 403);
      }
      const q = (searchParams.get('q') ?? '').trim().replace(/^-+/, '').trim().toLowerCase();
      if (!q) return send(response, { error: '请输入 1–64 个字符的显示名。' }, 400);
      const found = users.filter(row => row.type === 'human' && row.name.toLowerCase().includes(q))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      return send(response, { users: found.slice(0, 20).map(row => ({ id: row.id, displayName: row.name })), total: found.length });
    }
    if (pathname === '/api/settings/projects/jira' && method === 'GET') {
      return send(response, { ...noJira, ...visible(cell).find(item => item.name === searchParams.get('project')).jira });
    }
    if (pathname === '/api/settings/projects/jira/choices' && method === 'GET') {
      if (cell.jira?.down) return send(response, { error: cell.jira.down }, 409);
      return send(response, searchParams.has('jira') ? jiraOptions : { projects: jiraProjects });
    }
    if (pathname !== '/api/settings/projects' || method !== 'POST') return send(response, { error: 'Unsupported fixture projects endpoint' }, 404);
    const own = `${request.socket.encrypted ? 'https' : 'http'}://${request.headers.host}`;
    if (request.headers.origin !== own) return refuse(response, 403, '请求须来自本主机页面。');
    if (!cell) return refuse(response, 400, '请指定有效的 AIHub。');
    if (failure) {
      const { status, ...body } = failure;
      failure = undefined;
      return refuse(response, status, body.error, body);
    }
    if (input.action === 'create') {
      const me = cell.me ? meOf(cell) : undefined;
      if (!me || (!me.admin && (me.kind === 'machine' || cell.scope))) {
        return refuse(response, 403, '此 AIHub 账号不能新建项目（机器账号或只限一个项目的密钥）。', { code: 'AUTH-403' });
      }
      if (!newProjectName.test(input.name ?? '')) return refuse(response, 400, '项目名只能用小写字母、数字、- 和 _，以字母或数字开头，最多 40 个字符。');
      const existing = cell.projects.find(project => project.name === input.name);
      if (existing?.deletedAt) {
        return refuse(response, 409, '这个名字属于一个已删除的项目，可以恢复它。',
          { code: 'CORE-409', reason: 'PROJECT_DELETED', detail: `CORE-409: project ${input.name} is a deleted project; an admin can restore it` });
      }
      if (existing) {
        return refuse(response, 409, '项目名已被占用，请换一个名称。', { code: 'CORE-409', detail: `CORE-409: project ${input.name} already exists` });
      }
      const project = { id: `prj_${input.name}`, name: input.name, description: input.description ?? '', status: 'active',
        members: [{ id: cell.me, role: 'maintainer' }], repos: [] };
      cell.projects.push(project);
      if (cell.builtin) created?.(cell.profile, project.name);
      return send(response, { ok: true, detail: detail(cell, project) });
    }
    if (input.action === 'restore') {
      const target = cell.projects.find(item => item.name === input.project);
      if (!target) return refuse(response, 404, '项目不存在，或你已不是该项目的成员，请刷新后重试。', { code: 'CORE-404' });
      if (target.deletedAt) {
        if (!canDelete(cell)) return refuse(response, 403, '只有 AIHub 管理员能恢复已删除的项目。', { code: 'AUTH-403' });
        delete target.deletedAt;
        target.status = 'active';
        created?.(cell.profile, target.name);
        return send(response, { ok: true, detail: detail(cell, target) });
      }
    }
    const project = visible(cell).find(item => item.name === input.project);
    if (!project) return refuse(response, 404, '项目或用户不存在，请刷新后重试。', { code: 'CORE-404' });
    if (input.action?.startsWith('repo-')) return repoWrite(response, cell, project, input);
    if (input.action === 'delete') {
      if (!canDelete(cell)) return refuse(response, 403, '只有 AIHub 管理员能删除项目。', { code: 'AUTH-403' });
      if (project.openWorkItems?.length) {
        return refuse(response, 409, `还有未结束的工单（${project.openWorkItems.join('、')}），请先处理完再删除。`,
          { code: 'CORE-409', reason: 'NON_TERMINAL_WORK_ITEMS', work_items: [...project.openWorkItems],
            detail: `CORE-409: project ${project.name} has non-terminal work items: ${project.openWorkItems.join(', ')}`.slice(0, 2000) });
      }
      project.status = 'deactivated';
      project.deletedAt = '2026-12-20T00:00:00Z';
      deleted?.(cell.profile, project.name);
      return send(response, { ok: true });
    }
    if (input.action === 'deactivate' || input.action === 'restore') {
      if (!manages(cell, project)) {
        return refuse(response, 403, input.action === 'deactivate' ? '只有项目维护者或管理员能停用项目。' : '只有项目维护者或管理员能恢复项目。',
          { code: 'AUTH-403' });
      }
      if (input.action === 'deactivate') {
        if (project.status === 'deactivated') {
          return refuse(response, 409, '此项目已停用。', { code: 'CORE-409', reason: 'ALREADY_DEACTIVATED' });
        }
        if (project.openWorkItems?.length) {
          return refuse(response, 409, `还有未结束的工单（${project.openWorkItems.join('、')}），请先处理完再停用。`,
            { code: 'CORE-409', reason: 'NON_TERMINAL_WORK_ITEMS', work_items: [...project.openWorkItems],
              detail: `CORE-409: project ${project.name} has non-terminal work items: ${project.openWorkItems.join(', ')}`.slice(0, 2000) });
        }
        project.status = 'deactivated';
        return send(response, { ok: true, detail: detail(cell, project) });
      }
      if (project.status !== 'deactivated') {
        return refuse(response, 409, '此项目当前处于启用状态，无需恢复。', { code: 'CORE-409', reason: 'NOT_DEACTIVATED' });
      }
      project.status = 'active';
      return send(response, { ok: true, detail: detail(cell, project) });
    }
    if (!manages(cell, project)) return refuse(response, 403, projectText.manage, { code: 'AUTH-403', detail: 'AUTH-403: managing members needs the project maintainer role or admin' });
    if (input.action === 'jira-set' || input.action === 'jira-unset') {
      project.jira = input.jira;
      return send(response, { ok: true });
    }
    if (input.action === 'max-running') {
      const value = input.maxRunning;
      if (!Number.isSafeInteger(value) || value < 1 || value > 1000) return refuse(response, 400, '最大并发须为 1–1000 的整数。', { field: 'maxRunning' });
      project.max_running = value;
      return send(response, { ok: true, detail: detail(cell, project) });
    }
    if (!user(input.user)) return refuse(response, 404, '项目或用户不存在，请刷新后重试。', { code: 'CORE-404' });
    const members = structuredClone(project.members);
    const existing = members.find(member => member.id === input.user);
    if (input.action === 'member-add' || input.action === 'member-role') {
      if (input.action === 'member-role' && !existing) return refuse(response, 409, '该用户已不是此项目的成员，请刷新后重试。');
      if (existing) existing.role = input.role;
      else members.push({ id: input.user, role: input.role });
    } else if (input.action === 'member-remove') members.splice(members.indexOf(existing), existing ? 1 : 0);
    else return refuse(response, 400, '不支持的项目操作。');
    const maintainers = rows => rows.filter(member => member.role === 'maintainer').length;
    if (maintainers(project.members) > 0 && maintainers(members) === 0) {
      return refuse(response, 409, projectText.lastMaintainer, { code: 'CORE-409', reason: 'LAST_MAINTAINER',
        detail: `CORE-409: project "${project.name}" would be left without a maintainer: make another member maintainer first` });
    }
    project.members = members;
    return send(response, { ok: true, detail: detail(cell, project) });
  }

  function repoWrite(response, cell, project, input) {
    const describes = input.action !== 'repo-remove' && input.description !== undefined;
    const problems = {
      name: input.action === 'repo-add' ? repoNameProblem(input.name) : undefined,
      url: input.action === 'repo-add' || (input.action === 'repo-edit' && !describes) ? repoUrlProblem(input.url) : undefined,
      description: describes ? repoDescriptionProblem(input.description) : undefined,
    };
    const field = Object.keys(problems).find(key => problems[key]);
    if (field) return refuse(response, 400, problems[field], { field });
    if (!manages(cell, project)) return refuse(response, 403, projectText.manageRepos, { code: 'AUTH-403', detail: 'AUTH-403: project patch requires admin or project maintainer' });
    if (reposUnwritable(project.repos)) return refuse(response, 409, projectText.repoUnwritable);
    const description = describes ? input.description.trim() : undefined;
    if (input.action === 'repo-add') {
      if (project.repos.some(repo => repo.name === input.name)) return refuse(response, 409, `此项目已有名为「${input.name}」的仓库。`, { field: 'name' });
      project.repos.push({ name: input.name, url: input.url.trim(), ...(description ? { description } : {}) });
      return send(response, { ok: true, detail: detail(cell, project) });
    }
    const named = project.repos.filter(repo => repo.name === input.name);
    if (!named.length) return refuse(response, 409, `仓库「${input.name}」已不在此项目中，请刷新后重试。`);
    const at = named.filter(repo => repo.url === input.was);
    if (!at.length) return refuse(response, 409, `仓库「${input.name}」的地址已被他人修改，请刷新后重试。`);
    if (at.length > 1) return refuse(response, 409, `此项目有多个名称和地址都相同的仓库「${input.name}」，无法确定要修改哪一个。`);
    const [target] = at;
    if (input.action === 'repo-remove') project.repos = project.repos.filter(repo => repo !== target);
    else if (input.action !== 'repo-edit') return refuse(response, 400, '不支持的项目操作。');
    else if (describes && (target.description ?? '') !== input.wasDescription) {
      return refuse(response, 409, `仓库「${input.name}」的说明已被他人修改，请刷新后重试。`);
    } else {
      const text = describes ? description : target.description;
      project.repos = project.repos.map(repo => repo === target
        ? { name: repo.name, url: describes ? repo.url : input.url.trim(), ...(text ? { description: text } : {}) } : repo);
    }
    return send(response, { ok: true, detail: detail(cell, project) });
  }

  let keySerial = 0;
  let jiraLinks = 0;
  const issued = [];
  const machines = { machines: [{ id: 'station-a', stale: false, last_heartbeat_at: '2026-12-28T12:00:00Z' },
    { id: 'station-b', stale: true, last_heartbeat_at: '2026-12-15T12:00:00Z' }], primary_machine_id: 'station-a',
    current: { id: 'station-a', hostname: 'fixture' } };
  function usersRoute(request, response, method, pathname, searchParams, input) {
    const userRow = row => ({ id: row.id, displayName: row.name, ...(row.email ? { email: row.email } : {}), kind: row.type,
      role: row.admin ? 'admin' : 'writer', keys: row.keys ?? 0 });
    if (pathname === '/api/settings/users' && method === 'GET') {
      return send(response, { cells: cells.filter(cell => cell.state === 'serving' || cell.state === 'degraded').map(cell => ({
        profile: cell.profile, ...(cell.server ? { server: cell.server } : {}), ...(cell.builtin ? { builtin: true } : {}),
        me: meOf(cell) })) });
    }
    const cell = cells.find(item => item.profile === (method === 'POST' ? input?.profile : searchParams.get('profile')));
    const admin = cell && meOf(cell).admin;
    const notAdmin = { error: '只有 AIHub 管理员能管理用户。', code: 'AUTH-403', detail: 'AUTH-403: admin role required' };
    if (pathname === '/api/settings/users/list' && method === 'GET') {
      if (!cell) return send(response, { error: '请指定有效的 AIHub。' }, 400);
      if (searchParams.get('view') === 'machines') return send(response, machines);
      if (searchParams.get('view') === 'slack') return send(response, { connected: false, online: false, bound: false, ...cell.slack });
      if (searchParams.get('view') === 'jira') return send(response, { connected: false, ...cell.jira });
      if (!admin) return send(response, notAdmin, 403);
      if (searchParams.get('view') === 'keys') return send(response, { keys: issued });
      return send(response, { users: users.map(userRow), total: users.length });
    }
    if (pathname !== '/api/settings/users' || method !== 'POST') return send(response, { error: 'Unsupported fixture users endpoint' }, 404);
    const own = `${request.socket.encrypted ? 'https' : 'http'}://${request.headers.host}`;
    if (request.headers.origin !== own) return refuse(response, 403, '请求须来自本主机页面。');
    if (!cell) return refuse(response, 400, '请指定有效的 AIHub。');
    if (input.action === 'primary') {
      machines.primary_machine_id = input.machine;
      return send(response, { ok: true });
    }
    if (input.action === 'slack-code') return send(response, { ok: true, code: '482913' });
    if (input.action === 'slack-unbind') {
      cell.slack.bound = false;
      return send(response, { ok: true });
    }
    if (input.action === 'jira-link') return send(response, { ok: true, url: `https://auth.atlassian.com/authorize?state=${++jiraLinks}` });
    if (input.action === 'jira-unlink') {
      delete cell.jira.name;
      return send(response, { ok: true });
    }
    if (!admin) return refuse(response, 403, notAdmin.error, notAdmin);
    if (failure) {
      const { status, ...body } = failure;
      failure = undefined;
      return refuse(response, status, body.error, body);
    }
    if (input.action === 'slack-connect') {
      cell.slack = { ...cell.slack, connected: true, workspace: 'GMI', online: true, reason: undefined };
      return send(response, { ok: true });
    }
    if (input.action === 'slack-disconnect') {
      delete cell.slack;
      return send(response, { ok: true });
    }
    if (input.action === 'jira-connect') {
      cell.jira = { ...cell.jira, connected: true, url: input.url, client_id: input.clientId,
        ...cell.jira?.name && { broken: cell.jira.client_id !== input.clientId } };
      return send(response, { ok: true });
    }
    if (input.action === 'jira-disconnect') {
      delete cell.jira;
      return send(response, { ok: true });
    }
    if (input.action === 'revoke') {
      const key = issued.find(row => row.id === input.id);
      key.revoked_at = '2026-01-01T00:00:00Z';
      user(key.user_id).keys -= 1;
      return send(response, { ok: true });
    }
    if (input.action === 'create') {
      const name = typeof input.displayName === 'string' ? input.displayName.trim() : '';
      if (!name || (input.kind === 'human' && !input.email)) return refuse(response, 400, '人类用户须填写显示名和邮箱。', { code: 'CORE-400' });
      const row = { id: `usr_new${users.length}`, name, type: input.kind === 'machine' ? 'machine' : 'human', admin: input.role === 'admin',
        ...(input.email ? { email: input.email } : {}), keys: 0 };
      users.push(row);
      return send(response, { ok: true, user: userRow(row) });
    }
    if (input.action === 'key') {
      const row = user(input.user);
      if (!row) return refuse(response, 404, '用户不存在，请刷新后重试。', { code: 'CORE-404' });
      row.keys = (row.keys ?? 0) + 1;
      keySerial += 1;
      issued.push({ id: `key_${keySerial}`, user_id: row.id, project_id: null, revoked_at: null });
      return send(response, { ok: true, key: { id: `key_${keySerial}`, name: '', plain: `pf_fixture_secret_${keySerial}` } });
    }
    return refuse(response, 400, '不支持的用户操作。');
  }

  function settingsRoute(request, response, method, hub, projectName, input) {
    const cell = cells.find(item => item.profile === hub);
    const project = cell && visible(cell).find(item => item.name === projectName);
    if (!cell) return send(response, { error: '请指定有效的 AIHub。' }, 400);
    if (!project) return send(response, { error: '项目不存在，或你已不是该项目的成员。', code: 'CORE-404', detail: 'CORE-404: project not found' }, 404);
    const record = () => ({ settings: project.settings, settings_rev: String(project.settings_rev), file: `/fixture/config/projects/${hub}/${projectName}.json` });
    if (method === 'GET') return send(response, record());
    if (method !== 'PUT') return send(response, { error: 'Method not allowed.' }, 405);
    if (!input || typeof input !== 'object' || Array.isArray(input) || !input.settings || typeof input.settings !== 'object' || Array.isArray(input.settings)) {
      return refuse(response, 400, '项目设置须为 JSON 对象。', { code: 'CORE-400' });
    }
    if (Buffer.byteLength(JSON.stringify(input.settings)) > 64 * 1024) return refuse(response, 413, '项目设置超过 64 KiB。', { code: 'CORE-413' });
    if (input.expected_rev !== String(project.settings_rev)) {
      return refuse(response, 409, '项目设置已被他人修改，请刷新后重试。', { code: 'CORE-409' });
    }
    project.settings = structuredClone(input.settings);
    project.settings_rev += 1;
    return send(response, record());
  }

  function mutate(input) {
    if (input.fail) failure = input.fail;
    if (input.slack) Object.assign(cells.find(cell => cell.profile === input.profile), { slack: input.slack });
    if (input.jira) Object.assign(cells.find(cell => cell.profile === input.profile), { jira: input.jira });
    const project = cells.find(cell => cell.profile === input.profile)?.projects.find(item => item.name === input.project);
    if (project && input.members) project.members = input.members.map(([id, role]) => ({ id, role }));
    if (project && input.repos) project.repos = structuredClone(input.repos);
    if (project && input.settings !== undefined) project.settings = structuredClone(input.settings);
    if (project && input.settings_rev !== undefined) project.settings_rev = input.settings_rev;
    if (project && input.max_running !== undefined) project.max_running = input.max_running;
    if (project && input.openWorkItems !== undefined) project.openWorkItems = structuredClone(input.openWorkItems);
    if (project && input.status !== undefined) project.status = input.status;
  }
  return { route, usersRoute, mutate, settingsRoute };
}

export function fixtureAssets() {
  const assets = process.env.CLIENT_FIXTURE_ASSETS;
  if (!assets) throw new Error('CLIENT_FIXTURE_ASSETS is not set: run the spec through playwright.config.ts, whose web server builds the renderer');
  return assets;
}

export async function webBuild() {
  const answer = await fetch(process.env.CLIENT_WEB_BUILD);
  if (!answer.ok) throw new Error(`the production web build failed: ${await answer.text()}`);
  return (await answer.json()).dir;
}

export function createFixture({ tls, assets, buildWeb } = {}) {
  const makeServer = tls ? listener => httpsServer(tls, listener) : httpServer;
  let projectsHub;
  let settingsRead;
  let rows, streams, shellTerms, shellReattach, termSeq, calls, next, reject, eventFailures, offline, outageRejected, losePrompt, loseAnswer, startFails, lagEcho;
  let skills, sharesHost, automationsFixture, draftEditing;
  let agents, agentHistories, agentSerial, agentDrafts, agentTimers, agentListeners, hostHandover, duties;
  let butler, codex, job, jobMode, harnesses, harnessRegistry, clientState, spaces, deleteRefusals, background, detachable;
  let debugOptions;
  let resourcesLayout, resourcesReads, resourcesUsage, resourcesLastNow, resourcesStartedAt, resourcesClockAhead;
  let loginStreams;
  let backgrounds;
  let fixtureLaneCopy = null;
  let fixtureLanes, fixtureLaneSteps, fixtureLaneTrial, fixtureLaneVersions;
  const fixtureLaneHash = (files) => 'sha256:' + createHash('sha256').update(JSON.stringify(Object.keys(files).sort().map(key => [key, files[key]]))).digest('hex');
  const fixtureLaneFiles = (name, summary, steps = fixtureLaneSteps) => ({ 'LANE.md': `---\nformat: 1\nlane: ${JSON.stringify(name)}\nsummary: ${JSON.stringify(summary)}\nsteps: ${JSON.stringify(steps)}\n---\n正文\n` });
  const fixtureLane = name => fixtureLanes?.find(lane => lane.name === name) ?? ({ name: 'demo', source: 'workspace', version: 0, hash: fixtureLaneHash(fixtureLaneFiles('demo', '演示流程')),
    builtin: false, versionLabel: '1', header: { format: 1, lane: 'demo', summary: '演示流程', steps: fixtureLaneSteps } });
  const fixtureLaneFilesOf = lane => lane.files ?? fixtureLaneFiles(lane.name, lane.header.summary, lane.header.steps);
  const fixtureLaneRead = lane => ({ files: fixtureLaneFilesOf(lane), header: lane.header,
    pin: { source: lane.source, name: lane.name, version: lane.version, hash: lane.hash }, hash: lane.hash,
    builtin: lane.builtin, versionLabel: lane.versionLabel, trial: fixtureLaneTrialFile() });
  const fixtureLaneTrialFile = () => fixtureLaneTrial.missing ? undefined : 'normal: [work]\n';
  const fixtureCopyView = () => {
    if (!fixtureLaneCopy) return null;
    if (!fixtureLaneCopy.lastSavedName) {
      const header = parseFixtureLaneHeader(fixtureLaneCopy.files['LANE.md'] ?? '', fixtureLaneCopy.name ?? 'demo');
      return {
        ...fixtureLaneCopy,
        header,
        errors: [],
        name: header.lane,
        summary: header.summary,
        canOverwrite: false,
      };
    }
    return (({ name, header, builtin, origin, versionLabel }) => {
      const ver = fixtureLaneVersions.find(v => v.name === name && v.label === versionLabel);
      const usingOfficial = builtin || (origin && versionLabel === `AIHub ${origin.version}`);
      const canOverwrite = Boolean(!usingOfficial && !ver?.shared?.length);
      const nextNum = fixtureLaneVersions.filter(v => v.name === name).length + 1;
      const nextVersion = /^\d+$/.test(versionLabel) ? String(Number(versionLabel) + 1) : `20261231.${nextNum}`;
      return {
        ...fixtureLaneCopy,
        header,
        errors: [],
        name,
        summary: header.summary,
        ...(builtin ? { builtin: true } : {}),
        ...(!usingOfficial ? { began: versionLabel } : {}),
        canOverwrite,
        nextVersion,
      };
    })(fixtureLane(fixtureLaneCopy.lastSavedName));
  };
  let previewPorts;
  let previewDown;
  let previewDenied;
  let previewOrigin;
  let historyImages;
  const keepImage = (session, { mimeType, data }) => {
    const bytes = Buffer.from(data, 'base64');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    historyImages.set(`${session}:${sha256}`, { mimeType, bytes });
    return { type: 'image', sha256, mimeType, size: bytes.length };
  };
  function reset(options = {}) {
    for (const page of streams?.values() ?? []) page.response.end();
    eventFailures = 0;
    offline = false;
    outageRejected = [];
    streams = new Map();
    shellTerms = new Map();
    shellReattach = Boolean(options.shellReattach);
    termSeq = 0;
    calls = [];
    const fixtureRows = options.empty ? [] : structuredClone(baseRows);
    rows = new Map(fixtureRows.map(row => [row.id, { ...row, cwd: '/fixture/work', running: false }]));
    for (const { message, ...row } of options.sessions ?? []) rows.set(row.id, { harness: 'pi', running: false, ...row, context: row.context ?? [user(message ?? row.name)] });
    for (const [id, modified] of Object.entries(options.modified ?? {})) if (rows.has(id)) rows.get(id).modified = modified;
    const earlier = Date.now() - 2 * 3_600_000;
    for (const row of rows.values()) {
      row.createdAt ??= earlier;
      row.lastMessageAt = options.lastMessageAt?.[row.id] ?? earlier;
      row.counted = row.context.length;
      row.messages = options.messageCounts?.[row.id];
      row.seenAt ??= row.lastMessageAt;
      row.archived = (options.archived ?? []).includes(row.id);
    }
    spaces = fixtureWorkspaces({ ...(options.protected !== undefined && { protected: options.protected }), ...(options.home !== undefined && { home: options.home }), ...(options.platform !== undefined && { platform: options.platform }), ...(options.files !== undefined && { files: options.files }), ...options.workspaces });
    settingsRead = structuredClone(options.settings ?? { cells: [] });
    projectsHub = createProjectsHub(options.projects, (profile, name) => {
      spaces.known.add(name);
      if (Array.isArray(spaces.candidates[profile]) && !spaces.candidates[profile].some(item => item.name === name)) {
        spaces.candidates[profile].push({ name });
      }
    }, (profile, name) => {
      for (const space of spaces.list) {
        for (const binding of space.bindings) {
          if (binding.profile === profile) binding.projects = binding.projects.filter(item => item !== name);
        }
        space.bindings = space.bindings.filter(binding => binding.projects.length > 0);
      }
      if (Array.isArray(spaces.candidates[profile])) {
        spaces.candidates[profile] = spaces.candidates[profile].filter(item => item.name !== name);
      }
      spaces.known.delete(name);
    });
    loginStreams = options.loginStreams;
    backgrounds = options.backgrounds;
    historyImages = new Map();
    for (const image of options.historyImages ?? []) keepImage(image.session, image);
    if (options.pagination && rows.has('seed-pi')) rows.get('seed-pi').older = [user('更早的 Pi 记录')];
    if (options.usage && rows.has('seed-pi')) rows.get('seed-pi').contextUsage = options.usage;
    if (options.usageStats && rows.has('seed-pi')) rows.get('seed-pi').usageStats = options.usageStats;
    if (options.timestamp && rows.has('seed-pi')) rows.get('seed-pi').context[0].timestamp = options.timestamp;
    next = 0;
    const claude = options.claude ?? true;
    harnesses = options.harnesses || claude !== 'unknown' ? new Map(candidateHarnesses.map(id => {
      const initial = options.harnesses ? options.harnesses[id]
        : id === 'pi' || id === 'claude' && claude === true ? 'ready' : 'missing';
      return [id, typeof initial === 'object' ? { id, ...initial } : { id, state: initial ?? 'missing' }];
    })) : undefined;
    codex = createCodex(options.codex, () => harnesses?.get('codex').state === 'ready' || harnesses?.get('codex').updateStatus === 'updating');
    harnessRegistry = { choice: 'npmmirror', url: 'https://registry.npmmirror.com/' };
    const customAgents = (options.agents ?? []).map(row => ({ builtin: false, note: '', prompt: '', ...row }));
    agents = structuredClone([...builtinAgents.filter(row => !customAgents.some(other => other.id === row.id)), ...customAgents]);
    agentHistories = new Map();
    for (const agent of [...agents]) rememberAgent(agent, options.agentVersions?.[agent.id]);
    agentSerial = 0;
    skills = createSkills(options.skills, id => {
      const row = draftSession(`skill/${id}`);
      if (row) row.archived = true;
    });
    automationsFixture = createAutomationsFixture(options.automations, id => {
      const row = draftSession(`automation/${id}`);
      if (row) row.archived = true;
    });
    draftEditing = new Map();
    hostHandover = { auto: true, messages: 1800, megabytes: 300, ...options.hostHandover };
    agentDrafts = structuredClone(options.agentDrafts ?? []).map(row => ({ name: '', note: '', prompt: '', ...row }));
    agentTimers = structuredClone(options.agentTimers ?? {});
    agentListeners = structuredClone(options.agentListeners ?? {});
    reject = options.reject ?? false;
    deleteRefusals = options.deleteRefusals ?? 0;
    background = new Map();
    detachable = new Map();
    clientState = structuredClone(options.clientState ?? {});
    fixtureLaneCopy = null;
    fixtureLanes = options.lanes ? structuredClone(options.lanes) : null;
    fixtureLaneVersions = (fixtureLanes ?? []).flatMap(lane => {
      if (!lane.header || lane.builtin) return [];
      if (lane.versions) return lane.versions.map(v => ({ name: lane.name, files: lane.files, header: lane.header, ...v }));
      if (lane.origin) return [];
      return [{ name: lane.name, label: lane.versionLabel, hash: lane.hash, savedAt: '2026-12-01T00:00:00Z', files: lane.files, header: lane.header }];
    });
    fixtureLaneSteps = options.laneSteps ?? [{ id: 'work', run: 'session' }];
    fixtureLaneTrial = options.laneTrial ?? { ok: false, missing: true, paths: [], problems: [] };
    sharesHost = createSharesHost(options.shares, {
      agent: {
        take(id, version) {
          if (id === 'liaison') return { error: { error: '联络员不能公开。' }, status: 409 };
          const agent = agents.find(row => row.id === id);
          const history = agentHistories.get(id);
          if (!agent || !history) return { error: { error: '这个智能体已经不在了。' }, status: 404 };
          const idx = versionNames(history.versions).indexOf(version);
          if (idx < 0) return { error: { error: '没有这个版本。' }, status: 404 };
          const text = history.versions[idx];
          return {
            item: agent.id,
            name: agent.name,
            note: text.note ?? '',
            version,
            content: { note: text.note ?? '', prompt: text.prompt, ...(text.opening && { opening: text.opening }) },
          };
        },
        mark(id, version, mark) {
          const history = agentHistories.get(id);
          const idx = versionNames(history.versions).indexOf(version);
          const row = history.versions[idx];
          row.shared = [...(row.shared ?? []).filter(m => !(m.hub === mark.hub && m.hash === mark.hash)), mark];
          syncAgentShared(id);
        },
        install({ name, content, origin }, as) {
          const finalName = (as ?? name).trim();
          if (!finalName) return { error: { error: '名字不能为空。' }, status: 400 };
          if (agents.some(a => a.name === finalName)) {
            return { error: { error: `已有同名「${finalName}」的智能体，请更换名称。`, reason: 'taken' }, status: 409 };
          }
          const reusable = /^[a-z0-9][a-z0-9-]{0,63}$/.test(origin.item) && !agents.some(a => a.id === origin.item);
          const id = reusable ? origin.item : `agent-inst-${++agentSerial}`;
          const row = { id, builtin: false, name: finalName, note: content.note ?? '', prompt: content.prompt, ...(content.opening && { opening: content.opening }), origin };
          agents.push(row);
          agentHistories.set(id, { versions: [], official: { at: origin.at, ...agentText(row) } });
          return { id };
        },
        compare(id, incoming) {
          const agent = agents.find(row => row.id === id);
          const history = agentHistories.get(id);
          return {
            news: agentTextChanges(history.official, incoming),
            mine: agentTextChanges(incoming, agentText(agent)),
          };
        },
        adopt(id, incoming, origin) {
          const at = agents.findIndex(row => row.id === id);
          const history = agentHistories.get(id);
          history.official = { at: origin.at, ...agentText(incoming) };
          const { version: _v, news: _n, ...rest } = agents[at];
          agents[at] = { ...withAgentText(rest, incoming), origin };
        },
        keep(id, hash) {
          const agent = agents.find(row => row.id === id);
          agent.origin = { ...agent.origin, seen: hash };
        },
        origin: id => agents.find(row => row.id === id)?.origin,
      },
      skill: skills.sharePort,
      automation: automationsFixture.sharePort,
      workflow: {
        take(name, version) {
          const lane = fixtureLanes?.find(l => l.name === name);
          const rec = fixtureLaneVersions.find(v => v.name === name && v.label === version);
          if (!lane || !rec) return { error: { error: '没有这个版本。' }, status: 404 };
          const files = rec.files ?? fixtureLaneFilesOf(lane);
          const header = rec.header ?? lane.header;
          return { item: name, name: header.lane, note: header.summary ?? '', version: rec.label, content: { files } };
        },
        mark(name, version, mark) {
          const rec = fixtureLaneVersions.find(v => v.name === name && v.label === version);
          if (rec) rec.shared = [...(rec.shared ?? []).filter(m => !(m.hub === mark.hub && m.hash === mark.hash)), mark];
          const lane = fixtureLanes?.find(l => l.name === name);
          if (lane) lane.shared = fixtureLaneVersions.filter(v => v.name === name).flatMap(v => v.shared ?? []);
        },
        install({ content, origin }, as) {
          fixtureLanes ??= [fixtureLane()];
          const target = (as ?? origin.item).trim();
          if (!target) return { error: { error: '名称不能为空。' }, status: 400 };
          if (fixtureLanes.some(l => l.name === target)) {
            return { error: { error: `工作流「${target}」已存在。`, reason: 'taken' }, status: 409 };
          }
          const files = rewriteLaneName(content.files, target);
          const header = parseFixtureLaneHeader(files['LANE.md'], target);
          const hash = fixtureLaneHash(files);
          fixtureLanes.push({
            name: target,
            source: 'workspace',
            version: 0,
            builtin: false,
            hash,
            versionLabel: `AIHub ${origin.version}`,
            header,
            files,
            origin,
            officialFiles: files,
            officialHeader: header,
          });
          return { id: target };
        },
        compare(name, content) {
          return { files: rewriteLaneName(content.files, name) };
        },
        adopt(name, content, origin) {
          const lane = fixtureLanes?.find(l => l.name === name);
          const files = rewriteLaneName(content.files, name);
          const header = parseFixtureLaneHeader(files['LANE.md'], name);
          const hash = fixtureLaneHash(files);
          Object.assign(lane, { files, header, hash, origin, officialFiles: files, officialHeader: header, versionLabel: `AIHub ${origin.version}` });
        },
        keep(name, hash) {
          const lane = fixtureLanes?.find(l => l.name === name);
          lane.origin = { ...lane.origin, seen: hash };
        },
        origin: name => fixtureLanes?.find(l => l.name === name)?.origin,
      },
    });
    losePrompt = options.losePrompt ?? false;
    loseAnswer = options.loseAnswer ?? false;
    startFails = options.startFails ?? false;
    lagEcho = options.lagEcho ?? false;
    duties = new Map();
    for (const agent of agents) takeDuty(agent.id);
    for (const row of rows.values()) row.began = agentOpenedAs(row);
    butler = options.butler ? createButler(options.butler === true ? {} : options.butler, rows, publish) : undefined;
    jobMode = options.jobMode;
    job = jobMode && {
      wi: 'wi_fixture1', slug: 'polyforge#999', profile: 'public', status: 'running',
    };
    debugOptions = options.debug ?? {};
    resourcesLayout = options.resources ?? 'linux';
    resourcesReads = 0;
    resourcesUsage = 0;
    resourcesLastNow = undefined;
    resourcesClockAhead = options.resourcesNow === undefined ? 0 : options.resourcesNow - Date.now();
    resourcesStartedAt = Date.now() + resourcesClockAhead - (options.resourcesUptimeMs ?? 8 * 3_600_000);
    previewPorts = options.previewPorts ?? [];
    previewDown = new Set(options.previewDown ?? []);
    previewDenied = new Set(options.previewDenied ?? []);
    previewOrigin = options.previewOrigin ?? null;
  }
  reset();

  const json = (response, value, status = 200, headers = {}) => {
    response.writeHead(status, { 'content-type': 'application/json', ...headers });
    response.end(JSON.stringify(value));
  };
  const event = (response, value) => response.write(`data: ${JSON.stringify(value)}\n\n`);
  function loseResponse(response) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"success":');
    setTimeout(() => response.destroy(), 25);
  }
  let published = 0;
  const publish = (topic, kind) => {
    for (const page of streams.values()) for (const [channel, { topics }] of page.channels) {
      if (topics?.includes(topic)) event(page.response, { channel, event: { epoch: 'published', seq: ++published, topic, kind } });
    }
  };
  const watchers = id => [...streams.values()].flatMap(page => [...page.channels]
    .filter(([, channel]) => channel.session === id).map(([name]) => ({ page, name })));
  let paced;
  const emit = (id, value) => {
    const row = rows.get(id);
    const at = value?.type === 'message_end' && value.message && !value.message.entryId ? row?.context.lastIndexOf(value.message) ?? -1 : -1;
    if (at >= 0) value = { ...value, message: { ...value.message, entryId: `entry-${at}` } };
    if (row && value && typeof value === 'object') row.reply = LiveReply.follow(row.reply, value);
    if (value?.type === 'background_task') for (const page of streams.values()) event(page.response, { type: 'background', session: id, task: value });
    for (const { page, name } of watchers(id)) event(page.response, { channel: name, event: value });
  };
  let pageSerial = 0;
  function hostResources() {
    const n = ++resourcesReads;
    const now = Date.now() + resourcesClockAhead;
    const gib = 2 ** 30;
    if (resourcesLayout === 'none') {
      return {
        version: 1, now, inContainer: false,
        cpu: { totalCores: null, limitCores: null, usageMs: null },
        memory: { totalBytes: null, limitBytes: null, usedBytes: null, reclaimableBytes: null, freeBytes: null, oomKills: null },
        network: null, io: null, disks: [],
      };
    }
    const bare = resourcesLayout === 'bare';
    const elapsedMs = resourcesLastNow === undefined ? 5_000 : Math.max(0, now - resourcesLastNow);
    resourcesLastNow = now;
    resourcesUsage += Math.round(elapsedMs * (6.2 + 1.4 * Math.sin(n / 2)));
    return {
      version: 1, now, inContainer: !bare,
      cpu: { totalCores: 16, limitCores: bare ? null : 4, usageMs: resourcesUsage },
      memory: { totalBytes: 64 * gib, limitBytes: bare ? null : 6 * gib, usedBytes: 24 * gib, reclaimableBytes: 12 * gib,
        freeBytes: 28 * gib, oomKills: bare ? 0 : 1 },
      network: { rxBytes: n * 1_500_000, txBytes: n * 400_000 + (n % 3) * 200_000, interfaces: bare ? ['eth0'] : ['eth0', 'tailscale0'] },
      io: { readBytes: n * 900_000, writeBytes: n * 2_100_000 },
      disks: [
        { mount: '/', also: [], fs: 'overlay', totalBytes: 250 * gib, usedBytes: 92 * gib, availableBytes: 145 * gib },
        { mount: '/data', also: ['/root/.pi'], fs: 'ext4', totalBytes: 1000 * gib, usedBytes: 610 * gib, availableBytes: 340 * gib },
        ...(bare ? [] : [{ mount: '/mnt/backup', also: [], fs: 'nfs4', unreadable: true }]),
      ],
    };
  }

  function resourcesHistory(window, now) {
    const span = { '5m': 300_000, '10m': 600_000, '15m': 900_000, '1h': 3_600_000, '6h': 21_600_000, '24h': 86_400_000 }[window];
    const from = Math.max(now - span, resourcesStartedAt);
    const point = (at, seconds) => {
      const wave = Math.sin(at / 600_000) + 0.4 * Math.sin(at / 47_000);
      return { at, seconds, cpuCores: Math.round((6.2 + 1.2 * wave) * 1000) / 1000, rxPerSec: Math.round(300_000 + 120_000 * wave),
        txPerSec: Math.round(80_000 + 40_000 * Math.cos(at / 900_000)), readPerSec: Math.round(180_000 + 90_000 * wave),
        writePerSec: Math.round(420_000 - 150_000 * wave) };
    };
    const fineFrom = now - 3_600_000;
    const points = [];
    for (let at = Math.ceil(from / 60_000) * 60_000 + 60_000; at <= fineFrom; at += 60_000) points.push(point(at, 60));
    for (let at = now - 715 * 5_000; at <= now; at += 5_000) if (at - 5_000 >= from) points.push(point(at, 5));
    return { span: window, since: resourcesStartedAt, points };
  }

  function debugSnapshot(self) {
    const now = Date.now();
    const mine = [...streams].filter(([id]) => !(debugOptions.dropSelf && id === self)).map(([id, page]) => {
      const channels = [...page.channels.values()];
      const watches = channels.filter(channel => channel.session).length;
      return { self: id === self, openedAt: page.openedAt, lastWriteAt: now, watches, terminals: channels.filter(channel => channel.terminal).length, queuedBytes: 0 };
    });
    const running = [...streams.values()].flatMap(page => [...page.channels.values()].filter(channel => channel.terminal)).length;
    const idle = { dispatching: false, delivering: false, controlling: false, forking: false };
    const sessions = [...rows.values()].filter(row => candidateHarnesses.includes(row.harness) && (row.running || watchers(row.id).length))
      .map(row => ({ id: row.id, harness: row.harness, kind: 'chat', runtime: row.running ? 'ready' : 'none', runtimeSince: row.running ? now - 1_000 : null,
        starts: row.running ? 1 : 0, turn: row.running ? 'running' : 'idle', turnSince: row.running ? now - 1_000 : null, abortRequested: false, queued: 0,
        tools: 0, awaitingInput: row.dialog ? 1 : 0, background: 0, watchers: watchers(row.id).length, busy: idle,
        runtimeBusy: Boolean(row.running), locked: Boolean(row.running || row.dialog), journal: { head: 0, kept: 0, bytes: 0 },
        lastEvent: null, lastExit: null }));
    const { writes = { count: 0 }, ...flags } = debugOptions.holds ?? {};
    const holds = { writes: { count: writes.count, oldest: writes.oldestAgeMs === undefined ? null : { route: '/api/agent/:id', since: now - writes.oldestAgeMs } },
      harnesses: false, terminals: running > 0, accounts: false, github: false, ...flags };
    return { version: 3, now, service: { startedAt: now - 3_600_000, maintenance: false }, holds,
      streams: { max: 64, heartbeatMs: 2_000, maxQueuedBytes: 4 * 1024 * 1024, total: mine.length, others: 0, opened: pageSerial, refused: 0, cut: 0, mine },
      terminals: { running, detached: 0, max: 8 }, sessions: { rows: sessions, omitted: 0 } };
  }
  function streamRoute(response, method, pathname, input) {
    if (pathname === '/api/workstation/terminals' && (method === 'GET' || method === 'DELETE')) {
      const terminals = [...streams.values()].flatMap(page => [...page.channels]
        .filter(([, channel]) => channel.terminal).map(([name]) => ({ page, name })));
      if (method === 'GET') return json(response, { running: terminals.length }) ?? true;
      for (const { page, name } of terminals) {
        page.channels.delete(name);
        event(page.response, { channel: name, event: { type: 'exit', code: null, reason: 'update' } });
        event(page.response, { channel: name, end: true });
      }
      return json(response, { ok: true, closed: terminals.length }) ?? true;
    }
    if (pathname === '/api/stream' && method === 'GET') {
      const id = `page-${++pageSerial}`;
      streams.set(id, { response, channels: new Map(), openedAt: Date.now() });
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const beat = setInterval(() => { if (!response.writableEnded) event(response, { type: 'heartbeat' }); }, 2_000);
      beat.unref();
      response.on('close', () => { clearInterval(beat); streams.delete(id); });
      event(response, { type: 'stream', id, ...(loginStreams !== undefined && { mine: loginStreams }),
        backgrounds: backgrounds === null ? null : [...backgrounds ?? [], ...[...background].filter(([, item]) => item.task.status === 'running')
          .map(([slot, item]) => ({ session: slot.slice(0, slot.indexOf(':')), task: item.task }))] });
      return true;
    }
    const [, id, action] = /^\/api\/stream\/([\w-]+)\/(watch|shell|close)$/.exec(pathname) ?? [];
    if (!action || method !== 'POST') return false;
    const page = streams.get(id);
    if (!page) return json(response, { error: 'Event stream not found.' }, 404) ?? true;
    const name = input?.channel;
    const send = value => event(page.response, { channel: name, event: value });
    const refuse = (status, error) => json(response, { error }, status) ?? true;
    if (action === 'close') {
      const closed = page.channels.get(name);
      if (input?.terminal) shellTerms.delete(input.terminal);
      else if (closed?.termId) shellTerms.delete(closed.termId);
      page.channels.delete(name);
      return json(response, { ok: true }) ?? true;
    }
    if (action === 'watch') {
      if (Array.isArray(input.topics)) {
        page.channels.set(name, { topics: input.topics });
        return json(response, { ok: true }) ?? true;
      }
      if (eventFailures > 0) {
        eventFailures--;
        return refuse(503, 'Fixture stream unavailable');
      }
      const row = rows.get(input?.session);
      if (!row) return refuse(404, 'Session not found.');
      if (page.channels.has(name)) return refuse(409, 'The channel is already open.');
      if ([...page.channels.values()].filter(channel => channel.session).length >= 16) return refuse(429, 'An event stream watches at most 16 sessions.');
      page.channels.set(name, { session: row.id });
      send({ type: 'connected', sessionId: row.id, isStreaming: row.running });
      if (row.dialog) send(row.dialog);
      for (const [slot, item] of background) {
        if (slot.startsWith(`${row.id}:`) && item.task.status === 'running') send({ type: 'background_task', ...item.task });
      }
      if (row.running && row.reply) send(row.reply.start());
      return json(response, { ok: true }) ?? true;
    }
    const base64 = text => Buffer.from(text).toString('base64');
    if (input?.type === 'open') {
      const row = input.session === undefined ? undefined : rows.get(input.session);
      if (input.session !== undefined && !row) return refuse(404, 'Session not found.');
      if (input.path !== undefined && (!row || typeof input.path !== 'string')) return refuse(400, 'Expected a folder relative to the session directory.');
      if (page.channels.has(name)) return refuse(409, 'The channel is already open.');
      if ([...page.channels.values()].filter(channel => channel.terminal).length >= 4) return refuse(429, '每个页面最多运行 4 个终端。');
      const label = row?.id ?? 'home';
      const prompt = `${row ? row.cwd + (input.path ? `/${input.path}` : '') : '~'} $ `;
      if (shellReattach) {
        const termId = `term-${++termSeq}`;
        shellTerms.set(termId, { label, output: prompt });
        page.channels.set(name, { terminal: label, termId });
        send({ type: 'ready', terminal: termId, offset: 0 });
      } else {
        page.channels.set(name, { terminal: label });
        send({ type: 'ready' });
      }
      send({ type: 'output', data: base64(prompt) });
      return json(response, { ok: true }) ?? true;
    }
    if (input?.type === 'attach') {
      const saved = shellTerms.get(input.terminal);
      if (!saved) return json(response, { error: 'Terminal gone.', code: 'terminal-gone' }, 410) ?? true;
      if (page.channels.has(name)) return refuse(409, 'The channel is already open.');
      page.channels.set(name, { terminal: saved.label, termId: input.terminal });
      const since = typeof input.since === 'number' ? input.since : 0;
      const bytes = Buffer.from(saved.output);
      send({ type: 'ready', terminal: input.terminal, offset: since });
      if (since < bytes.length) send({ type: 'output', data: bytes.subarray(since).toString('base64') });
      return json(response, { ok: true }) ?? true;
    }
    const channel = page.channels.get(name);
    if (!channel?.terminal) return refuse(404, 'Terminal not found.');
    if (input.type === 'input') {
      const text = String(input.data).replaceAll('\r', '\r\n');
      const saved = channel.termId ? shellTerms.get(channel.termId) : undefined;
      if (saved) saved.output += text;
      send({ type: 'output', data: base64(text) });
    }
    return json(response, { ok: true }) ?? true;
  }
  function end(row, aborted = false) {
    if (row.dialog && !row.dialog.agent) {
      emit(row.id, { type: 'extension_ui_closed', id: row.dialog.id });
      row.dialog = undefined;
    }
    row.running = false;
    row.awaiting = Boolean(row.dialog);
    row.selfStarted = false;
    emit(row.id, { type: 'agent_end' });
    emit(row.id, { type: 'agent_settled', aborted });
    emit(row.id, { type: 'prompt_done', aborted });
  }

  function startTurn(row, input, requestId) {
    const images = Array.isArray(input.images) ? input.images.map(item => keepImage(row.id, item)) : [];
    const sent = images.length ? { role: 'user', content: [...(input.message ? [{ type: 'text', text: input.message }] : []), ...images] }
      : user(input.message);
    const entryId = row.promptRows?.shift();
    const turn = { ...sent, ...(typeof requestId === 'string' ? { requestId } : {}), ...(entryId ? { entryId } : {}) };
    row.running = true;
    row.modelOut = undefined;
    row.awaiting = input.message.includes('权限');
    row.context.push(turn);
    emit(row.id, { type: 'agent_start' });
    if (lagEcho) row.lagged = [...row.lagged ?? [], { type: 'message_end', message: turn }];
    else emit(row.id, { type: 'message_end', message: turn });
    emit(row.id, { type: 'message_start', message: { role: 'assistant', content: [], timestamp: Date.now() } });
    emit(row.id, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '流式' } });
  }

  function agentOpenedAs({ agent }) {
    const { prompt, models } = agents.find(row => row.id === agent?.id) ?? {};
    return { prompt, models };
  }
  const isOutdated = row => agents.find(({ id }) => id === row.agent?.id)?.fixed && !isDeepStrictEqual(row.began, agentOpenedAs(row));
  const agentPicks = (row, { models, access = row.id === 'liaison' ? row.access : undefined }) => {
    const { models: _models, access: _access, ...rest } = row;
    return { ...rest, ...(models?.length && { models }), ...(access && { access }) };
  };
  const agentHandover = ({ handover: _handover, ...row }, handover) => ({ ...row, ...(Object.keys(handover).length && { handover }) });
  const agentDuty = ({ onDuty: _onDuty, ...row }, onDuty) => ({ ...row, ...(onDuty && { onDuty }) });
  const agentCallable = ({ callable: _callable, ...row }, callable) => ({ ...row, ...((callable || row.builtin) && { callable }) });
  const editAgent = (row, { picks, handover, onDuty, callable, public: shared }) => callable !== undefined ? agentCallable(row, callable) : picks ? agentPicks(row, picks) : handover ? agentHandover(row, handover)
    : onDuty !== undefined ? agentDuty(row, onDuty) : { ...row, public: shared };
  /** `versions`: the texts saved before, each as what differs from the text of `agent`; the last is in use. `seen`: an official text not answered yet. */
  function rewriteLaneName(files, target) {
    const out = structuredClone(files);
    if (typeof out['LANE.md'] === 'string') {
      out['LANE.md'] = out['LANE.md'].replace(/^lane:.*$/m, `lane: ${JSON.stringify(target)}`);
    }
    return out;
  }
  function parseFixtureLaneHeader(md, fallbackName, fallbackHeader) {
    const match = /^---\n([\s\S]*?)\n---/.exec(md);
    const block = match ? match[1] : '';
    const line = key => {
      const m = new RegExp(`^${key}:\\s*(.+)$`, 'm').exec(block);
      if (!m) return undefined;
      try { return JSON.parse(m[1]); } catch { return m[1].trim(); }
    };
    const steps = line('steps');
    const summary = line('summary');
    return {
      format: 1,
      lane: line('lane') || fallbackName,
      summary: summary !== undefined ? summary : (fallbackHeader?.summary ?? ''),
      steps: Array.isArray(steps) ? steps : (fallbackHeader?.steps ?? fixtureLaneSteps),
    };
  }
  function syncAgentShared(id) {
    const agent = agents.find(row => row.id === id);
    const history = agentHistories.get(id);
    if (!agent || !history) return;
    const shared = history.versions.flatMap(row => row.shared ?? []);
    if (shared.length) agent.shared = shared;
    else delete agent.shared;
  }
  function isAgentVersionShared(id, version) {
    if (!version) return false;
    const history = agentHistories.get(id);
    if (!history) return false;
    const idx = versionNames(history.versions).indexOf(version);
    return Boolean(idx >= 0 && history.versions[idx].shared?.length);
  }
  function rememberAgent(agent, { versions = agent.builtin || agent.origin ? [] : [{ at: '2026-12-24 11:05' }], seen } = {}) {
    const text = agentText(agent);
    const hasOfficial = agent.builtin || Boolean(agent.origin);
    agentHistories.set(agent.id, {
      versions: versions.map(row => ({ ...text, ...row })),
      ...(hasOfficial && { official: { at: agent.origin?.at ?? '2026-12-20 09:30', ...text } }),
      ...(seen && { seen: { ...text, ...seen } }),
    });
    if (versions.length) switchAgent(agent.id, versionNames(versions).at(-1));
    syncAgentShared(agent.id);
  }
  function switchAgent(id, version) {
    const at = agents.findIndex(row => row.id === id), { versions, official, seen } = agentHistories.get(id);
    const { version: _version, news: _news, ...row } = agents[at];
    agents[at] = { ...withAgentText(row, version ? versions[versionNames(versions).indexOf(version)] : official), ...(version && { version }), ...(version && seen && { news: true }) };
    syncAgentShared(id);
  }
  function changeAgentText(id, { action, version }) {
    const history = agentHistories.get(id);
    if (action === 'use' && version && !versionNames(history.versions).includes(version)) return [{ error: '没有这个版本。' }, 404];
    if (action === 'keep' || !version) delete history.seen;
    switchAgent(id, action === 'keep' ? agents.find(row => row.id === id).version : version);
    return [agentsReply()];
  }
  function agentVersions(id) {
    const { versions, official, seen } = agentHistories.get(id);
    const names = versionNames(versions);
    const present = agents.find(row => row.id === id);
    const listed = versions.map((row, index) => {
      const changes = official ? agentTextChanges(official, row) : agentTextChanges(row, present);
      return { version: names[index], at: row.at, text: agentText(row), changes, ...(row.shared?.length && { shared: row.shared }) };
    });
    return {
      versions: listed,
      ...(official && { official: { at: official.at, text: agentText(official) } }),
      ...(seen && { news: agentTextChanges(seen, official) }),
    };
  }
  /** Each place of an agent on duty points at one session, and through those it was handed over to. */
  const dutyPlace = (agent, cwd) => `${agent} ${matchSpace(cwd) ?? workspaceRoot}`;
  const latestStretchOf = id => { const after = [...rows.values()].find(row => row.continues === id); return after ? latestStretchOf(after.id) : id; };
  const stretches = row => row ? [row, ...stretches(rows.get(row.continues))] : [];
  function readStretches(row, search) {
    const all = stretches(row).reverse().flatMap((part, index) => [
      ...(index ? [{ id: `from-${part.id}`, message: { role: 'notice', source: 'account', content: [{ type: 'text', text: `从这里起用 ${harnessLabel(part.harness)}` }], timestamp: part.createdAt } }] : []),
      ...part.context.map((message, at) => ({ id: part === row ? `entry-${at}` : `${part.id}-entry-${at}`,
        message: part === row || message.role === 'notice' ? message : { ...message, harness: part.harness } })),
    ]);
    const before = search.get('before'), end = before ? all.findIndex(({ id }) => id === before) : all.length;
    let start = Math.max(0, end - Number(search.get('tail') ?? 50));
    if (start > 0 && all[start]?.id.startsWith('from-')) start--;
    const page = all.slice(start, end);
    return { ...(before ? { before } : { sessionId: row.id }), context: { messages: page.map(({ message }) => message), entryIds: page.map(({ id }) => id),
      hasMore: start > 0, ...(start > 0 && { oldestEntryId: page[0].id }) } };
  }
  async function switchHarness(row, input, sendId) {
    const refuse = (error, more = {}) => ({ refused: { accepted: false, reason: 'not-switched', error, ...more } });
    while (row.switching && row.switching.by === sendId) await row.switching.promise;
    const done = [...rows.values()].find(other => other.switchedBy === sendId);
    if (done) return { next: done, again: true };
    if (row.switching) return refuse('会话正在换，请稍后再试。');
    if (row.tasks?.some(({ taskId }) => !input.stops?.includes(taskId))) return refuse(`换 Harness 会停掉后台任务和定时任务：${row.tasks.map(({ label }) => label).join('、')}`, { reason: 'background-tasks', tasks: row.tasks });
    row.switching = { ...Promise.withResolvers(), by: sendId };
    if (!row.hold) row.switching.resolve();
    await row.switching.promise;
    row.switching = undefined;
    row.tasks = undefined;
    if (row.switchFails) return refuse(row.switchFails);
    const at = Date.now(), name = row.name ?? row.context[0]?.content[0].text;
    const next = { ...row, id: `switched-${[...rows.values()].filter(other => other.continues).length + 1}`, name, harness: input.harness, continues: row.id, switchedBy: sendId, context: [], counted: 0, createdAt: at, lastMessageAt: at, seenAt: at, hold: undefined, reply: undefined,
      handover: undefined, modelOut: undefined, contextUsage: undefined, usageStats: undefined };
    rows.set(next.id, next);
    Object.assign(row, { archived: true, handedTo: next.id });
    for (const child of rows.values()) if (child.startedBy === row.id) child.startedBy = next.id;
    return { next };
  }
  const isReady = id => !harnesses || harnesses.get(id).state === 'ready' || harnesses.get(id).updateStatus === 'updating';
  const heir = id => { const row = rows.get(id); return row?.handedTo ? heir(row.handedTo) : row; };
  const onDuty = place => { const row = heir(duties.get(place)); return row && !row.archived ? row : undefined; };
  const isOnDuty = row => Boolean(row.agent) && onDuty(dutyPlace(row.agent.id, row.cwd)) === row;
  function takeDuty(id) {
    for (const place of duties.keys()) if (place.startsWith(`${id} `)) duties.delete(place);
    if (!agents.find(row => row.id === id)?.onDuty) return;
    const open = [...rows.values()].filter(row => row.agent?.id === id && !row.startedBy && !row.archived);
    for (const row of open.sort((a, b) => b.lastMessageAt - a.lastMessageAt)) {
      const place = dutyPlace(id, row.cwd);
      if (!duties.has(place)) duties.set(place, row.id);
    }
  }
  const openings = ({ opening, openings, ...row }) => {
    const written = Object.entries(openings ?? {}).filter(([, text]) => text.trim());
    return { ...row, ...(opening?.trim() && { opening }), ...(written.length && { openings: Object.fromEntries(written) }) };
  };
  const draftSession = id => [...rows.values()].find(row => row.draft === id && !row.archived);
  const editingOf = row => (row?.awaiting ? 'awaiting' : row?.running ? 'running' : undefined);
  const attachEditing = (kind, list) => list.map(draft => {
    const state = draft.editing ?? draftEditing.get(`${kind}:${draft.id}`)
      ?? editingOf(draftSession(kind === 'agent' ? draft.id : `${kind}/${draft.id}`));
    return state ? { ...draft, editing: state } : draft;
  });
  function draftStanding(content, base, saved, version) {
    if (sameAgentText(content, saved) || (base && sameAgentText(content, base))) {
      return isDeepStrictEqual(withAgentText(content, saved), saved) ? { untouched: true, textChanged: false } : { textChanged: false };
    }
    const began = base && base.version === version && sameAgentText(base, saved);
    return began ? { textChanged: true } : { moved: true, textChanged: true };
  }
  function draftSaveChoice(id, base, saved, version) {
    const history = agentHistories.get(id);
    const next = versionNames([...(history?.versions ?? []), { at: savedAt }]).at(-1);
    const overwrite = version && base && base.version === version && sameAgentText(base, saved) && !isAgentVersionShared(id, version) ? version : undefined;
    return { next, ...(overwrite && { overwrite }) };
  }
  function draftView(draft) {
    const { fresh, problem, base, editing, ...content } = draft;
    const editingState = editing === null ? undefined : (editing ?? draftEditing.get(`agent:${draft.id}`) ?? editingOf(draftSession(draft.id)));
    const agent = agents.find(row => row.id === draft.id);
    const { builtin: _builtin, version, news: _news, fixed: _fixed, ...saved } = agent ?? { id: draft.id, name: '', note: '', prompt: '' };
    if (problem) return { ...saved, name: saved.name || '未命名', prompt: draft.prompt, ...(fresh && { fresh }), ...(editingState && { editing: editingState }), problem };
    const { untouched, moved, textChanged } = draftStanding(content, base, saved, version);
    const save = agent && textChanged ? draftSaveChoice(draft.id, base, saved, version) : undefined;
    return { ...content, ...(fresh && { fresh }), ...(untouched && { untouched }), ...(agent && moved && { moved }), ...(save && { save }), ...(editingState && { editing: editingState }) };
  }
  const agentsReply = saved => ({
    agents,
    drafts: agentDrafts.map(draftView),
    handover: hostHandover,
    timers: agentTimers,
    listeners: agentListeners,
    ...(saved && { saved }),
  });
  function nextFixtureTimer(row) {
    const [hour, minute] = row.at.split(':').map(Number);
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: row.zone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
    const parts = ms => Object.fromEntries(fmt.formatToParts(ms).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
    const now = Date.now(), base = parts(now);
    const hours = row.every ? Array.from({ length: 24 / row.every }, (_, i) => (hour % row.every) + i * row.every) : [hour];
    for (let offset = 0; offset <= 8; offset++) {
      const d = new Date(Date.UTC(base.year, base.month - 1, base.day + offset));
      if (row.days && !row.days.includes(d.getUTCDay() || 7)) continue;
      for (const h of hours) {
        const wall = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, minute);
        const p = parts(wall);
        const at = wall - (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - wall);
        if (at > now) return at;
      }
    }
    return now + 3_600_000;
  }
  function changeDraft(input) {
    if (input.action === 'draft') {
      const source = agents.find(row => row.id === input.id);
      if (input.id !== undefined && !source) return [{ error: '这个智能体已经不在了。' }, 404];
      const open = agentDrafts.find(row => source ? row.id === source.id : row.fresh && draftView(row).untouched);
      if (open && !(source && draftView(open).untouched)) return [agentsReply(open.id)];
      if (open) agentDrafts.splice(agentDrafts.indexOf(open), 1);
      const { builtin: _builtin, version: _version, news: _news, fixed: _fixed, ...content } = structuredClone(source ?? { name: '', note: '', prompt: '' });
      const draft = source ? { ...content, base: source } : { ...content, id: `agent-${++agentSerial}`, fresh: true };
      agentDrafts.push(draft);
      return [agentsReply(draft.id)];
    }
    const at = agentDrafts.findIndex(row => row.id === input.id);
    if (at < 0) return [{ error: '这份草稿已经不在了。' }, 404];
    if (input.action === 'draft-change') {
      if (input.change.name !== undefined && agents.find(row => row.id === input.id)?.builtin) return [{ error: '内置的不能改名：别的智能体和技能按这个名字派它。' }, 409];
      if (agentDrafts[at].problem && input.change.prompt === undefined) return [{ error: `设置读不出来：${agentDrafts[at].problem}。` }, 400];
      agentDrafts[at] = input.change.picks || input.change.handover || input.change.onDuty !== undefined || input.change.callable !== undefined ? editAgent(agentDrafts[at], input.change)
        : openings({ ...agentDrafts[at], ...input.change, openings: { ...agentDrafts[at].openings, ...input.change.openings } });
      return [agentsReply()];
    }
    const { fresh, problem, base, ...content } = agentDrafts[at];
    if (input.action === 'draft-drop') {
      const session = draftSession(input.id);
      if (session && fresh) rows.delete(session.id);
      else if (session) session.archived = true;
      agentDrafts.splice(at, 1);
      return [agentsReply()];
    }
    if (problem) return [{ error: `设置读不出来：${problem}。` }, 400];
    if (!content.name.trim()) return [{ error: '名称须为一行文字，1 到 60 个字。' }, 400];
    if (!content.prompt.trim()) return [{ error: '提示词须有 1 到 20000 个字。' }, 400];
    const place = agents.findIndex(row => row.id === content.id);
    const saved = agents[place];
    if (input.overwrite === true) {
      if (!saved) return [{ error: '新建的还没有版本，不能覆盖。' }, 409];
      if (isAgentVersionShared(saved.id, saved.version)) {
        return [{ error: '公开过的版本不能覆盖，请保存为新版本。' }, 409];
      }
      if (!saved.version || !base || base.version !== saved.version || !sameAgentText(base, saved)) {
        return [{ error: saved.version ? '开始编辑以后，在用的内容换过了，不能覆盖。' : '现在用的是官方版本，不能覆盖。' }, 409];
      }
    } else if (draftView(agentDrafts[at]).moved && !input.anyway) {
      return [{ error: '开始编辑以后，在用的内容换过了，没有保存。' }, 409];
    }
    const was = saved?.onDuty;
    const made = {
      ...content, name: content.name.trim(), note: content.note.trim(), builtin: saved?.builtin ?? false,
      ...(saved?.fixed && { fixed: saved.fixed }),
      ...(saved?.origin && { origin: saved.origin }),
    };
    if (saved) agents[place] = withAgentText({ ...made, ...(saved.version && { version: saved.version }), ...(saved.news && { news: true }) }, saved);
    else {
      agents.push(made);
      rememberAgent(made, { versions: [{ at: savedAt }] });
    }
    const textKept = saved && (sameAgentText(made, saved) || (base && sameAgentText(made, base)));
    if (saved && !textKept) {
      const { versions } = agentHistories.get(made.id);
      if (input.overwrite === true) {
        const idx = versionNames(versions).indexOf(saved.version);
        versions[idx] = { at: versions[idx].at, ...agentText(made) };
        switchAgent(made.id, saved.version);
      } else {
        versions.push({ at: savedAt, ...agentText(made) });
        switchAgent(made.id, versionNames(versions).at(-1));
      }
    }
    if (made.onDuty !== was) takeDuty(made.id);
    const session = draftSession(input.id);
    agentDrafts.splice(at, 1);
    if (session) session.archived = true;
    return [agentsReply(made.id)];
  }

  const matchSpace = cwd => spaces.list.filter(item => insideOf(cwd, item.path)).sort((a, b) => b.path.length - a.path.length)[0]?.path;
  const deletedAt = cwd => matchSpace(cwd) ? undefined
    : spaces.deleted.filter(item => insideOf(cwd, item.path)).sort((a, b) => b.path.length - a.path.length)[0]?.name;
  const disabledAt = cwd => Boolean(spaces.list.find(item => item.path === matchSpace(cwd))?.disabled);
  function index() {
    return { root: workspaceRoot, hostRoot: null, workspaces: spaces.list, unregistered: spaces.unregistered, cells: spaces.cells,
      ...(spaces.unavailable ? { unavailable: spaces.unavailable } : {}) };
  }
  function init(profile) {
    if (spaces.initFailures > 0) {
      spaces.initFailures--;
      return { ok: false, profile, error: 'open /fixture/x/AGENTS.md: permission denied' };
    }
    return { ok: true, profile, notesFile: 'AGENTS.md', memoryPolicy: profile ? 'unchanged' : 'unmapped' };
  }
  function conflictsOf(path, profile, projects) {
    return [...spaces.list.flatMap(item => item.bindings.map(row => ({ ...row, path: item.path, name: item.name }))),
      ...spaces.unregistered.map(row => ({ ...row, name: null }))]
      .filter(row => row.profile === profile && row.path !== path)
      .flatMap(row => row.projects.filter(project => projects.includes(project)).map(project => ({ profile, project, path: row.path, name: row.name })));
  }
  const conflictText = ({ profile, project, path, name }) => `项目 ${project} 已绑定到工作空间 ${name ?? path}（AIHub ${profile}）。`;
  function workspaceRoute(request, response, method, pathname, searchParams, input) {
    const normalize = path => path.length > 1 ? path.replace(/\/+$/, '') || '/' : path;
    const realPath = path => { let at = normalize(path); for (let d = 0; d < 16 && spaces.aliases[at]; d++) at = normalize(spaces.aliases[at]); return at; };
    const under = (path, parent) => parent === '/' ? path.startsWith('/') : path === parent || path.startsWith(`${parent}/`);
    const parentPath = path => path === '/' ? '/' : path.slice(0, Math.max(path.lastIndexOf('/'), 0)) || '/';
    const baseName = path => path === '/' ? '' : path.slice(path.lastIndexOf('/') + 1), childPath = (parent, name) => parent === '/' ? `/${name}` : `${parent}/${name}`;
    const home = normalize(spaces.home), root = normalize(workspaceRoot);
    const protectedTable = new Map([['/proc', 'system'], ['/sys', 'system'], ['/dev', 'system'], [`${root}/Library`, 'library']]);
    for (const row of spaces.protected) protectedTable.set(normalize(row.path), row.reason);
    const protectedRoots = [...protectedTable].filter(([path]) => path !== '/' && path !== root && path !== home).map(([path, reason]) => ({ path, reason })), rootPaths = entry => [...new Set([entry.path, realPath(entry.path)])];
    const protectedReason = path => {
      const at = normalize(path);
      if (at === '/') return 'root';
      if (at === root || at === home) return 'home';
      const hits = [];
      protectedRoots.forEach((entry, index) => { for (const dir of rootPaths(entry)) {
        const relation = at === dir ? 'exact' : under(at, dir) ? 'ancestor' : under(dir, at) ? 'descendant' : undefined;
        if (relation) hits.push({ root: dir, index, reason: entry.reason, relation });
      } });
      if (!hits.length) return spaces.platform === 'darwin' && at !== home && !under(at, home) ? 'mac-home' : undefined;
      const exact = hits.filter(hit => hit.relation === 'exact').sort((a, b) => a.index - b.index)[0];
      if (exact) return exact.reason;
      const containing = hits.filter(hit => hit.relation === 'ancestor');
      if (containing.length) return containing.sort((a, b) => b.root.length - a.root.length || a.index - b.index)[0].reason;
      return hits.sort((a, b) => a.root.length - b.root.length || a.index - b.index)[0].reason;
    };
    const blockedInsideProtected = path => { const at = normalize(path);
      return at !== '/' && protectedRoots.some(entry => rootPaths(entry).some(dir => dir !== '/' && at !== dir && under(at, dir))); };
    const verdict = path => {
      const at = realPath(path), reason = protectedReason(at);
      if (reason) return { state: 'protected', reason };
      const rows = spaces.list.map(item => ({ path: realPath(item.path), name: item.name }));
      const same = rows.find(row => row.path === at), inside = rows.filter(row => row.path !== at && under(at, row.path)).sort((a, b) => b.path.length - a.path.length)[0];
      if (same) return { state: 'registered', workspace: { path: same.path, name: same.name } };
      if (inside) return { state: 'inside-registered', workspace: { path: inside.path, name: inside.name } };
      const contains = rows.filter(row => row.path !== at && under(row.path, at)).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
      return contains.length ? { state: 'contains-registered', workspaces: contains.map(row => ({ path: row.path, name: row.name })) } : { state: 'ok' };
    };
    const known = path => { const at = normalize(path);
      return at === '/' || at === root || at === home || [...spaces.directories, ...spaces.list.map(item => item.path)].map(normalize).some(item => under(item, at)); };
    const isDirectoryPath = path => !spaces.files.has(normalize(path)) && known(path);
    const validBrowsePath = value => typeof value === 'string' && value.length <= 4096 && value.startsWith('/') && value.isWellFormed() && !/[\x00-\x1f\x7f]/.test(value);
    const validFolderName = value => typeof value === 'string' && value.length > 0 && value.isWellFormed() && value.length <= 64 && Buffer.byteLength(value) <= 255 &&
      !value.includes('/') && !/["\\]/.test(value) && !/\p{Cc}/u.test(value) && value !== '.' && value !== '..';
    function listDirectory(current, hidden) {
      const names = new Map();
      for (const item of [...spaces.directories, ...spaces.list.map(row => row.path)].map(normalize)) {
        if (item === current || !under(item, current)) continue;
        const first = (current === '/' ? item.slice(1) : item.slice(current.length + 1)).split('/')[0];
        if (first && !names.has(first)) names.set(first, { name: first, path: childPath(current, first) });
      }
      for (const alias of Object.keys(spaces.aliases)) {
        const at = normalize(alias);
        if (parentPath(at) !== current) continue;
        const name = baseName(at), real = realPath(at);
        if (!spaces.files.has(real) && known(real) && !names.has(name)) names.set(name, { name, path: real, link: true });
      }
      const rows = [...names.values()].filter(item => hidden || !item.name.startsWith('.')).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
      return { truncated: rows.length > 1000, entries: rows.slice(0, 1000).map(item => ({ ...verdict(item.path), name: item.name, path: item.path, enterable: !blockedInsideProtected(item.path), ...(item.link && { link: true }) })) };
    }
    const registered = path => spaces.list.find(item => item.path === path), refuse = (status, error) => json(response, { error }, status);
    if (pathname === '/api/workspaces' && method === 'GET') return json(response, index());
    if (pathname === '/api/workspaces/browse' && method === 'GET') {
      for (const key of searchParams.keys()) if ((key !== 'path' && key !== 'hidden') || searchParams.getAll(key).length !== 1) return refuse(400, '查询参数无效。');
      const hiddenParam = searchParams.get('hidden');
      if (hiddenParam !== null && hiddenParam !== '0' && hiddenParam !== '1') return refuse(400, 'hidden 须为 0 或 1。');
      const requestedInput = searchParams.has('path') ? searchParams.get('path') ?? undefined : undefined;
      if (requestedInput !== undefined && requestedInput !== '' && !validBrowsePath(requestedInput)) return refuse(400, '查询参数无效。');
      let requested = requestedInput;
      if (requested === undefined || requested === '') {
        const last = spaces.list.at(-1), candidate = last ? parentPath(realPath(last.path)) : undefined;
        requested = candidate !== undefined && isDirectoryPath(candidate) ? candidate : home;
        if (!isDirectoryPath(requested)) return refuse(403, '主机无法访问该目录。');
      }
      const current = realPath(requested);
      if (spaces.files.has(current)) return refuse(409, '路径不是目录。');
      if (!isDirectoryPath(current)) return refuse(404, '目录不存在或无法确认。');
      if (blockedInsideProtected(current)) return refuse(403, '不能进入受保护的目录内部。');
      const hidden = hiddenParam === '1', listing = listDirectory(current, hidden);
      return json(response, { ...verdict(current), path: current, home, parent: current === '/' ? null : parentPath(current), hidden, truncated: listing.truncated, entries: listing.entries });
    }
    if (pathname === '/api/workspaces/folder' && method === 'POST') {
      const origin = `${tls ? 'https' : 'http'}://${request.headers.host}`;
      if (origin !== request.headers.origin) return refuse(403, '请求来源不被允许。');
      if (searchParams.size) return refuse(400, '此接口不接受查询参数。');
      const body = input;
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['parent', 'name', 'hidden'].includes(key))) return refuse(400, '需要 parent、name 与可选的 hidden。');
      if (body.hidden !== undefined && typeof body.hidden !== 'boolean') return refuse(400, 'hidden 须为 true 或 false。');
      if (!validBrowsePath(body.parent)) return refuse(400, '需要绝对目录 parent。');
      if (!validFolderName(body.name)) return refuse(400, '名称不能为空、不能含 /、"、\\ 或控制字符，不能是 . 或 ..，最多 64 个字符。');
      if (body.name.startsWith('.') && body.hidden !== true) return refuse(400, '名称不能以 . 开头，除非显示隐藏目录。');
      const parent = realPath(body.parent);
      if (spaces.files.has(parent)) return refuse(409, '路径不是目录。');
      if (!isDirectoryPath(parent)) return refuse(404, '目录不存在或无法确认。');
      if (blockedInsideProtected(parent)) return refuse(403, '不能进入受保护的目录内部。');
      const target = childPath(parent, body.name), decision = verdict(target);
      if (decision.state === 'protected') return refuse(403, decision.reason === 'mac-home' ? 'Mac 上只能选家目录下的文件夹。' : '不能在这个位置新建文件夹：这是受保护的目录。');
      if (decision.state === 'inside-registered') return refuse(409, '不能在已登记的工作空间内新建文件夹。');
      if (decision.state === 'registered') return refuse(409, '这个目录已经登记为工作空间。');
      if (decision.state === 'contains-registered') return refuse(409, '这个目录包含已登记的工作空间，不能用作新文件夹。');
      if (spaces.aliases[target] !== undefined || spaces.files.has(target)) return refuse(409, '已有同名的文件或符号链接。');
      if (isDirectoryPath(target)) return json(response, { path: target, ...decision });
      spaces.directories.add(target);
      return json(response, { path: target, state: 'ok' });
    }
    const folderAction = pathname === '/api/workspaces/folder/rename' ? 'rename' : pathname === '/api/workspaces/folder/delete' ? 'delete' : undefined;
    if (folderAction && method === 'POST') {
      if (searchParams.size) return refuse(400, '此接口不接受查询参数。');
      const folderNameError = '名称不能为空、不能含 /、"、\\ 或控制字符，不能是 . 或 ..，最多 64 个字符。';
      const rename = folderAction === 'rename';
      const guard = source => {
        const decision = verdict(source);
        if (decision.state === 'protected') return decision.reason === 'mac-home' ? [403, 'Mac 上只能选家目录下的文件夹。'] : [403, `不能${rename ? '重命名' : '删除'}受保护的目录。`];
        if (decision.state === 'registered') return [409, `已登记的工作空间不能${rename ? '重命名' : '删除'}。`];
        if (decision.state === 'inside-registered') return [409, `不能在已登记的工作空间内${rename ? '重命名' : '删除'}文件夹。`];
        if (decision.state === 'contains-registered') return [409, `目录包含已登记的工作空间，不能${rename ? '重命名' : '删除'}。`];
        return undefined;
      };
      const sourceOf = path => {
        if (spaces.aliases[normalize(path)] !== undefined) return refuse(409, rename ? '不能重命名符号链接。' : '不能删除符号链接。');
        const source = realPath(path);
        if (spaces.files.has(source)) return refuse(409, '路径不是目录。');
        if (!isDirectoryPath(source)) return refuse(404, '目录不存在或无法确认。');
        const refusal = guard(source);
        return refusal ? refuse(refusal[0], refusal[1]) : source;
      };
      if (rename) {
        if (Object.keys(input).some(key => !['path', 'name', 'hidden'].includes(key))) return refuse(400, '需要 path、name 与可选的 hidden。');
        if (input.hidden !== undefined && typeof input.hidden !== 'boolean') return refuse(400, 'hidden 须为 true 或 false。');
        if (!validBrowsePath(input.path)) return refuse(400, '需要绝对目录 path。');
        if (!validFolderName(input.name)) return refuse(400, folderNameError);
        if (input.name.startsWith('.') && input.hidden !== true) return refuse(400, '名称不能以 . 开头，除非显示隐藏目录。');
        const source = sourceOf(input.path); if (typeof source !== 'string') return source;
        const target = childPath(parentPath(source), input.name), next = verdict(target);
        const blocked = next.state === 'protected' ? [403, next.reason === 'mac-home' ? 'Mac 上只能选家目录下的文件夹。' : '不能重命名到这个位置：这是受保护的目录。']
          : next.state === 'registered' ? [409, '目标目录已经登记为工作空间。'] : next.state === 'inside-registered' ? [409, '不能在已登记的工作空间内重命名文件夹。']
            : next.state === 'contains-registered' ? [409, '目标目录包含已登记的工作空间，不能重命名。'] : undefined;
        if (blocked) return refuse(blocked[0], blocked[1]);
        if (spaces.aliases[target] !== undefined || spaces.files.has(target) || isDirectoryPath(target)) return refuse(409, '已有同名文件夹。');
        const moved = path => path === source || under(path, source) ? target + path.slice(source.length) : path;
        spaces.directories = new Set([...spaces.directories].map(moved)); spaces.files = new Set([...spaces.files].map(moved));
        for (const alias of Object.keys(spaces.aliases)) {
          if (alias === source || under(alias, source)) { const nextAlias = moved(alias); spaces.aliases[nextAlias] = moved(spaces.aliases[alias]); delete spaces.aliases[alias]; }
        }
        return json(response, { path: target, ...verdict(target) });
      }
      if (Object.keys(input).length !== 1 || !validBrowsePath(input.path)) return refuse(400, '需要绝对目录 path。');
      const source = sourceOf(input.path); if (typeof source !== 'string') return source;
      const nonEmpty = [...spaces.directories, ...spaces.files, ...Object.keys(spaces.aliases)]
        .some(path => { const at = normalize(path); return at !== source && under(at, source); });
      if (nonEmpty) return refuse(409, '目录不为空。');
      spaces.directories.delete(source);
      return json(response, { deleted: true, path: source });
    }
    if (['/api/workspaces/register', '/api/workspaces/deregister'].includes(pathname) && method === 'POST') {
      const origin = `${tls ? 'https' : 'http'}://${request.headers.host}`;
      if (origin !== request.headers.origin) return json(response, { error: '请求来源不被允许。' }, 403);
      if (searchParams.size || Object.keys(input ?? {}).join(',') !== 'path') return json(response, { error: '需要 path。' }, 400);
      const { path } = input;
      if (pathname.endsWith('/register')) {
        const real = spaces.aliases[path] ?? path;
        if (!known(real)) return json(response, { error: '目录不存在或无法确认。' }, 409);
        if (registered(real)) return json(response, { error: '目录已登记。' }, 409);
        const bindings = spaces.unregistered.filter(row => row.path === real).map(({ profile, projects }) => ({ profile, projects }));
        spaces.unregistered = spaces.unregistered.filter(row => row.path !== real);
        const workspace = { id: placeId(real), path: real, name: real.split('/').at(-1), bindings };
        spaces.list.push(workspace);
        spaces.deleted = spaces.deleted.filter(row => row.path !== real);
        return json(response, { workspace });
      }
      const workspace = registered(path);
      if (!workspace) return json(response, { error: '未登记的工作空间。' }, 404);
      spaces.list = spaces.list.filter(item => item !== workspace);
      spaces.deleted.push({ path, name: workspace.name });
      const sessions = [...rows.values()].filter(row => insideOf(row.cwd, path)).length;
      return json(response, { deregistered: true, sessions });
    }
    if (pathname === '/api/workspaces' && method === 'PATCH') {
      const workspace = registered(input?.path);
      if (!workspace) return json(response, { error: 'Workspace not found.' }, 404);
      if (typeof input.disabled === 'boolean') {
        if (input.disabled) workspace.disabled = true;
        else delete workspace.disabled;
        return json(response, index());
      }
      if (typeof input.name !== 'string' || !input.name.trim()) return json(response, { error: 'Invalid name.' }, 400);
      workspace.name = input.name;
      return json(response, index());
    }
    if (pathname === '/api/workspaces/init' && method === 'POST') {
      if (!registered(input?.path)) return json(response, { error: 'Workspace not found.' }, 404);
      return json(response, { init: init(input.profile ?? null) });
    }
    if (pathname === '/api/workspaces/projects' && method === 'GET') {
      const profile = searchParams.get('profile');
      if (!spaces.cells.some(cell => cell.profile === profile)) return json(response, { error: 'Unknown Cell.' }, 400);
      const candidates = spaces.candidates[profile];
      return json(response, Array.isArray(candidates) ? { candidates } : { candidates: null, reason: candidates?.reason ?? 'unavailable' });
    }
    if (pathname === '/api/workspaces/binding' && method === 'PUT') {
      const { path, profile, projects, expectHash, release = [] } = input ?? {};
      const workspace = registered(path);
      const cell = spaces.cells.find(item => item.profile === profile);
      if (!workspace || !cell) return json(response, { error: 'Workspace or Cell not found.' }, 404);
      const conflicts = conflictsOf(path, profile, projects);
      const held = conflicts.filter(item => !release.includes(item.path));
      if (held.length) return json(response, { error: held.map(conflictText).join('\n'), conflicts: held }, 409);
      const checks = projects.map(name => ({ name, ok: spaces.known.has(name) }));
      if (checks.some(item => !item.ok)) return json(response, { error: 'AIHub 中找不到部分项目。', projects: checks }, 422);
      if (expectHash !== cell.configHash) {
        return json(response, { error: 'config: the config file changed since it was read (CORE-409)', code: 'CORE-409', source: 'pf' }, 409);
      }
      const refused = spaces.bindRefusals.shift();
      if (refused) return json(response, { ...refused, source: 'pf' }, 409);
      for (const at of new Set(conflicts.map(item => item.path))) {
        for (const owner of [registered(at), ...spaces.unregistered.filter(row => row.path === at)]) {
          if (!owner) continue;
          if (owner.bindings) {
            owner.bindings = owner.bindings.map(row => row.profile === profile ? { ...row, projects: row.projects.filter(name => !projects.includes(name)) } : row)
              .filter(row => row.projects.length);
          } else if (owner.profile === profile) owner.projects = owner.projects.filter(name => !projects.includes(name));
        }
        spaces.unregistered = spaces.unregistered.filter(row => row.projects.length);
      }
      cell.configHash = `${cell.configHash}+`;
      workspace.bindings = [...workspace.bindings.filter(item => item.profile !== profile), ...(projects.length ? [{ profile, projects }] : [])];
      return json(response, { workspace, init: projects.length ? init(profile) : null, configHash: cell.configHash });
    }
    return json(response, { error: 'Unsupported fixture workspace endpoint' }, 404);
  }

  return makeServer(async (request, response) => {
    try {
      const { pathname, searchParams, search } = new URL(request.url, 'http://localhost');
      const method = request.method;
      const input = ['POST', 'PATCH', 'PUT'].includes(method) ? JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString() || 'null') : null;
      if (pathname === '/__fixture/reset' && method === 'POST') { reset(input ?? {}); return json(response, { ok: true }); }
      if (pathname === '/__fixture/web-build' && method === 'GET') return json(response, { dir: await buildWeb() });
      if (pathname === '/__fixture/trace' && method === 'GET') return json(response, calls);
      if (pathname === '/__fixture/butler' && method === 'GET') return json(response, butler?.writes() ?? []);
      if (pathname === '/api/preview/ports' && method === 'GET') return json(response, { ports: previewPorts, origin: previewOrigin });
      const preview = /^\/preview\/([1-9][0-9]*)\//.exec(pathname);
      if (preview && method === 'GET') {
        const port = Number(preview[1]);
        const hostPage = (status, title, line) => {
          response.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
          return response.end(`<!doctype html><meta name="pf-preview-error" content="${status}"><title>x</title><h1>${title}</h1><p>${line}</p>`);
        };
        if (previewDenied.has(port)) return hostPage(403, `端口 ${port} 不能预览`, '它由另一个用户的进程监听；预览只转发与主机服务同一用户的进程。');
        if (!previewPorts.some(row => row.port === port)) return hostPage(404, `端口 ${port} 上没有服务在监听`, '把 base 设好再刷新本页。');
        if (previewDown.has(port)) return hostPage(502, `连不上端口 ${port} 上的服务`, '服务可能刚退出或正在重启。');
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return response.end(`<!doctype html><title>dev server ${preview[1]}</title><h1>fixture preview ${pathname}</h1>`);
      }
      if (pathname === '/__fixture/streams' && method === 'GET') {
        return json(response, [...streams.values()].map(page => Object.fromEntries(page.channels)));
      }
      if (pathname === '/__fixture/heartbeat' && method === 'POST') {
        let count = 0;
        for (const { response: stream } of streams.values()) {
          if (!stream.writableEnded) {
            event(stream, { type: 'heartbeat' });
            count++;
          }
        }
        return json(response, { ok: true, count });
      }
      if (pathname === '/__fixture/harness-finish' && method === 'POST') {
        const row = harnesses?.get(input?.harness);
        if (row?.updateStatus === 'updating') {
          row.state = 'ready';
          row.updateStatus = input.error ? 'failed' : row.version === input.version ? 'up-to-date' : 'updated';
          row.error = input.error;
          row.detail = input.detail;
          delete row.startedAt;
          if (!input.error) row.version = input.version;
          return json(response, { ok: true });
        }
        if (row?.state !== 'installing') return json(response, { error: 'Fixture harness is not installing' }, 409);
        row.state = input.error ? 'failed' : 'ready';
        row.error = input.error;
        row.detail = input.detail;
        delete row.startedAt;
        row.version = input.error ? undefined : '0.1.0-fixture';
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/codex-sign-in' && method === 'POST') {
        codex.outside(input.event);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/agent-draft' && method === 'POST') {
        let at = agentDrafts.findIndex(row => row.id === input?.id);
        if (at < 0 && input?.create) {
          changeDraft({ action: 'draft', id: input.id });
          at = agentDrafts.findIndex(row => row.id === input?.id);
        }
        const row = draftSession(input?.id);
        if (at < 0) return json(response, { error: 'Fixture draft not found' }, 404);
        agentDrafts[at] = { ...agentDrafts[at], ...input.draft };
        if (row && input?.emit !== false) {
          const call = { toolCallId: `draft-${++next}`, toolName: 'Edit' };
          emit(row.id, { type: 'tool_execution_start', ...call, args: { file_path: 'prompt.md' } });
          emit(row.id, { type: 'tool_execution_end', ...call, isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
        }
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/skill-draft' && method === 'POST') {
        if (input?.create && !skills.editing(input.id)) {
          skills.route('POST', '/api/settings/skills', { action: 'draft', id: input.id });
        }
        const hasWrite = input?.text !== undefined || input?.name !== undefined || input?.when !== undefined;
        if (hasWrite && !skills.write(input.id, input.text !== undefined ? input.text : input)) {
          return json(response, { error: 'Fixture draft not found' }, 404);
        }
        if (!hasWrite && !skills.editing(input?.id)) return json(response, { error: 'Fixture draft not found' }, 404);
        if ('editing' in (input ?? {})) {
          if (input.editing) draftEditing.set(`skill:${input.id}`, input.editing);
          else draftEditing.delete(`skill:${input.id}`);
        }
        const row = draftSession(`skill/${input?.id}`);
        if (row && hasWrite && input?.emit !== false) {
          const call = { toolCallId: `draft-${++next}`, toolName: 'Edit' };
          emit(row.id, { type: 'tool_execution_start', ...call, args: { file_path: 'skill.md' } });
          emit(row.id, { type: 'tool_execution_end', ...call, isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
        }
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/automation-draft' && method === 'POST') {
        if (!automationsFixture.writeDraft(input?.id, input ?? {})) {
          return json(response, { error: 'Fixture draft not found' }, 404);
        }
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/shares' && method === 'POST') {
        sharesHost.setState(input);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/automation-run' && method === 'POST') {
        if (!automationsFixture.updateRun(input?.id, input?.runId, input ?? {})) {
          return json(response, { error: 'Fixture automation run not found' }, 404);
        }
        publish('automations', 'automation.changed');
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/release' && method === 'POST') {
        const row = rows.get(input?.id);
        if (!row?.running) return json(response, { error: 'Fixture turn is idle' }, 409);
        const reply = { ...input.reply ?? assistant('流式回答完成'), ...(input.entryId ? { entryId: input.entryId } : {}) };
        row.context.push(reply);
        const text = reply.content.map(block => block.text ?? '').join('');
        emit(row.id, { type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: text } });
        emit(row.id, { type: 'message_end', message: reply });
        end(row);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/prompt-rows' && method === 'POST') {
        const row = rows.get(input?.id);
        if (!row || !Array.isArray(input.rows)) return json(response, { error: 'Fixture session not found' }, 404);
        row.promptRows = [...input.rows];
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/lag-flush' && method === 'POST') {
        const row = rows.get(input?.id);
        for (const value of row?.lagged ?? []) emit(row.id, value);
        if (row) row.lagged = [];
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/start-failed' && method === 'POST') {
        const row = rows.get(input?.id);
        if (!row?.running) return json(response, { error: 'Fixture turn is idle' }, 409);
        emit(row.id, { type: 'prompt_error', errorMessage: input.error ?? 'Runtime could not start.' });
        end(row, true);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/turn-error' && method === 'POST') {
        const row = rows.get(input?.id);
        if (!row?.running) return json(response, { error: 'Fixture turn is idle' }, 409);
        row.context.push({ role: 'notice', source: 'error', content: [{ type: 'text', text: input.text }], timestamp: Date.now() });
        emit(row.id, { type: 'prompt_error', errorMessage: input.text.split('\n').slice(1).join('\n'), recorded: true });
        end(row);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/dialog' && method === 'POST') {
        const row = rows.get(input.id);
        if (!row?.running && !(row && input.dialog.agent)) return json(response, { error: 'Fixture turn is idle' }, 409);
        row.awaiting = true;
        if (row.dialog) emit(row.id, { type: 'extension_ui_closed', id: row.dialog.id });
        row.dialog = { type: 'extension_ui_request', ...input.dialog };
        emit(row.id, row.dialog);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/pace' && method === 'POST') {
        if (!rows.has(input?.id) || !Array.isArray(input.events)) return json(response, { error: 'Fixture session not found' }, 404);
        const events = [...input.events];
        paced = { done: false, sentAt: [] };
        const run = paced;
        const timer = setInterval(() => {
          const next = events.shift();
          if (next) { emit(input.id, next); run.sentAt.push(Date.now()); }
          if (!events.length) { clearInterval(timer); run.done = true; }
        }, Number(input.everyMs) || 50);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/paced' && method === 'GET') return json(response, paced ?? { done: true, sentAt: [] });
      if (pathname === '/__fixture/emit' && method === 'POST') {
        if (!rows.has(input?.id)) return json(response, { error: 'Fixture session not found' }, 404);
        if (input.event?.type === 'context_usage') {
          const { usedTokens, contextWindow, stats } = input.event;
          rows.get(input.id).contextUsage = { usedTokens, contextWindow };
          rows.get(input.id).usageStats = stats;
        }
        if (input.history) {
          rows.get(input.id).context.push(input.history);
          if (input.lastReply) rows.get(input.id).lastReply = input.lastReply;
          if (input.event?.type === 'message_end') input.event.message = input.history;
        }
        if (input.event?.type === 'agent_start') {
          const row = rows.get(input.id);
          row.running = true;
          row.selfStarted = row.harness === 'claude';
        }
        emit(input.id, input.event);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/broadcast' && method === 'POST') {
        for (const page of streams.values()) event(page.response, input);
        return json(response, { ok: true, streams: streams.size });
      }
      if (pathname === '/__fixture/publish' && method === 'POST') {
        publish(input.topic, input.kind);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/mute' && method === 'POST') {
        for (const { page, name } of watchers(input?.id)) page.channels.delete(name);
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/drop' && method === 'POST') {
        eventFailures = input?.failures ?? 0;
        if (input?.missedText) rows.get(input.id).context.push(assistant(input.missedText));
        for (const { response: open } of input?.id === undefined ? streams.values() : watchers(input.id).map(row => row.page)) open.end();
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/detach' && method === 'POST') {
        if (!rows.has(input?.id) || typeof input.agentId !== 'string') return json(response, { error: 'Fixture session not found' }, 404);
        detachable.set(`${input.id}:${input.agentId}`, { refuse: input.refuse, events: input.events });
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/background' && method === 'POST') {
        if (!rows.has(input?.id) || typeof input.task?.taskId !== 'string') return json(response, { error: 'Fixture task not found' }, 404);
        const slot = `${input.id}:${input.task.taskId}`;
        const item = background.get(slot) ?? { log: Buffer.alloc(0) };
        background.set(slot, { ...item, task: input.task, log: Buffer.concat([item.log, Buffer.from(input.log ?? '')]),
          ...(input.transcript ? { transcript: input.transcript } : {}),
          ...(input.worktree ? { worktree: input.worktree } : {}), ...('worktreeRefusal' in input ? { worktreeRefusal: input.worktreeRefusal } : {}) });
        emit(input.id, { type: 'background_task', ...input.task });
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/switch-go' && method === 'POST') { rows.get(input.id).switching.resolve(); return json(response, { ok: true }); }
      if (pathname === '/__fixture/row' && method === 'POST') { Object.assign(rows.get(input.id), input); return json(response, { ok: true }); }
      if (pathname === '/__fixture/run' && method === 'POST') { butler.change(input); return json(response, { ok: true }); }
      if (pathname === '/__fixture/projects' && method === 'POST') {
        projectsHub.mutate(input ?? {});
        return json(response, { ok: true });
      }
      if (pathname === '/__fixture/outage' && method === 'GET') return json(response, { offline, rejected: outageRejected });
      if (pathname === '/__fixture/outage' && method === 'POST') {
        offline = input.offline;
        if (offline) outageRejected = [];
        if (input.missedText) rows.get(input.id).context.push(assistant(input.missedText));
        return json(response, { ok: true });
      }
      if (pathname.startsWith('/api/')) {
        if (pathname !== '/api/client-state') calls.push({ method, pathname, type: input?.type, harness: input?.harness, action: input?.action,
          ...(input?.editOf !== undefined ? { editOf: input.editOf } : {}),
          ...(input?.type === 'ensure_session' ? { agent: input.agent, draft: input.draft, skill: input.skill } : {}),
          ...(input?.type === 'handover' ? { text: input.text } : {}),
          ...(input?.type === 'prompt' && input.harness ? { message: input.message, stops: input.stops, key: request.headers['idempotency-key'] } : {}),
          ...(pathname.startsWith('/api/stream/') ? { session: input?.session, topics: input?.topics, channel: input?.channel } : {}),
          ...(input?.type === 'extension_ui_response' ? { answer: input } : {}) });
        if (offline) {
          outageRejected.push(`${method} ${pathname}`);
          response.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
          response.end('Fixture workstation unavailable');
          return;
        }
        const auth = /(?:^|; )pi_web_session=fixture\.token(?:;|$)/.test(request.headers.cookie ?? '');
        if (pathname === '/api/version') return json(response, { version: '0.3.0-rc.5', minClient: '0.3.0-rc.5' });
        if (pathname === '/api/web-auth') {
          const cookie = (value, age) => `pi_web_session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${tls ? '; Secure' : ''}`;
          if (method === 'GET') return json(response, { enabled: true, authenticated: auth });
          if (method === 'DELETE') return json(response, { ok: true }, 200, { 'set-cookie': cookie('', 0) });
          if (method !== 'POST') return json(response, { error: 'Method not allowed.' }, 405);
          if (input?.password !== password) return json(response, { error: 'Incorrect workstation password.' }, 401);
          return json(response, { ok: true }, 200, { 'set-cookie': cookie('fixture.token', 43200) });
        }
        if (!auth) return json(response, { error: '主机登录已失效，请重新登录。', accepted: false,
          ...(method !== 'GET' && method !== 'HEAD' ? { ok: false, outcome: 'refused' } : {}) }, 401);
        if (pathname === '/api/workstation/debug') {
          if (debugOptions.absent) return json(response, { error: 'Not found.' }, 404);
          if (method !== 'GET') return json(response, { error: 'Method not allowed.' }, 405);
          return json(response, debugSnapshot(searchParams.get('stream')));
        }
        if (pathname === '/api/workstation/resources') {
          if (method !== 'GET') return json(response, { error: 'Method not allowed.' }, 405);
          const window = searchParams.get('window');
          if ([...searchParams.keys()].some(key => key !== 'window') || (searchParams.has('window') &&
            !['5m', '10m', '15m', '1h', '6h', '24h'].includes(window))) return json(response, { error: 'Bad query.' }, 400);
          const read = hostResources();
          if (window === null) return json(response, read);
          return json(response, { ...read, history: resourcesHistory(window, read.now) });
        }
        if (pathname === '/api/client-state') {
          if (method === 'GET') return json(response, { state: clientState });
          if (method !== 'PATCH' || !input || typeof input !== 'object' || Array.isArray(input)) return json(response, { error: 'Invalid client state' }, 400);
          for (const [key, value] of Object.entries(input)) {
            if (value === null) delete clientState[key];
            else clientState[key] = value;
          }
          return json(response, { state: clientState });
        }
        if (pathname === '/api/harnesses') {
          if (!harnesses) return json(response, { error: 'No harness snapshot' }, 503);
          const snapshot = () => ({ harnesses: [...harnesses.values()], registry: harnessRegistry });
          if (method === 'GET') return json(response, snapshot());
          if (method === 'POST' && input && Object.hasOwn(input, 'registry')) {
            const named = { npmmirror: 'https://registry.npmmirror.com/', npmjs: 'https://registry.npmjs.org/' };
            let url = named[input.registry];
            if (!url) {
              try {
                const parsed = new URL(String(input.registry).trim());
                if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
                  parsed.search = parsed.hash = '';
                  parsed.pathname = parsed.pathname.replace(/\/*$/, '/');
                  url = parsed.href;
                }
              } catch { /* not an address */ }
            }
            if (!url) return json(response, { error: '请填写 https 开头的 npm 源地址（不含用户名和密码）。' }, 400);
            harnessRegistry = { choice: url === named.npmmirror ? 'npmmirror' : url === named.npmjs ? 'npmjs' : 'custom', url };
            return json(response, snapshot());
          }
          if (method === 'POST') {
            const row = harnesses.get(input?.harness);
            if (!row) return json(response, { error: 'Unknown fixture harness' }, 400);
            if (input.action === 'update') {
              if (row.state !== 'ready') return json(response, { error: 'Fixture harness is not ready' }, 409);
              row.state = 'installing';
              row.updateStatus = 'updating';
              row.startedAt = Date.now();
              delete row.error;
              return json(response, snapshot(), 202);
            }
            if (row.state === 'ready') return json(response, snapshot());
            row.state = 'installing';
            row.startedAt = Date.now();
            delete row.updateStatus;
            delete row.error;
            return json(response, snapshot(), 202);
          }
        }
        if (butler?.route(response, method, pathname, searchParams, input)) return;
        if (pathname === '/api/inbox' && method === 'GET') return json(response, []);
        if (pathname === '/api/polyforge/workflow-runs' && method === 'GET') return json(response, { runs: [] });
        if (method === 'GET' && (pathname === '/api/host/update' || pathname === '/api/host/update/candidate')) return json(response, null);
        if (pathname === '/api/local-agents' || pathname === '/api/aihub-agents') return json(response, { agents: [] });
        if (pathname === '/api/butler' && method === 'GET') return json(response, { rows: [], handoverThreshold: 600_000, ...hostHandover });
        if (pathname === '/api/polyforge/cards' && method === 'GET') {
          const project = job?.slug?.replace(/#\d+$/, '') ?? 'polyforge';
          return json(response, { cards: job ? [{
            key: `wi:${job.profile}:${job.wi}`, wi: job.wi, profile: job.profile, workspace: '/fixture/work', project,
            slug: job.slug, goal: '验证桌面工单栏', status: 'running', group: 'running', step: 'build',
          }] : [], failures: [] });
        }
        if (job && pathname === `/api/polyforge/runs/${job.wi}` && method === 'GET') {
          const header = { format: 1, lane: 'develop', summary: '开发', steps: [{ id: 'build', run: 'session', budget: '60m' }] };
          const at = new Date().toISOString();
          return json(response, { run: { wi: job.wi, step: 'build', round: 1, session: 'step-fixture', status: 'running', awaiting: 'session',
            lane: { project: 'polyforge', header } }, ledger: [
            { seq: 1, at, change: { kind: 'run.opened', lane: { project: 'polyforge', header }, settings: {} } },
            { seq: 2, at, change: { kind: 'step.started', session: 'step-fixture', step: 'build', model: 'pi:zai/glm-5.3:medium' } },
          ] });
        }
        if (pathname === '/api/polyforge/watch' && method === 'GET') {
          if (searchParams.get('wi') !== job?.wi || searchParams.get('profile') !== job?.profile) return json(response, { status: null });
          return json(response, { status: {
            wi: job.wi, slug: job.slug, workflowStatus: 'running', currentStep: 'build',
            steps: [{ name: 'build', status: 'in_progress' }, { name: 'review', status: 'queued' }],
          } });
        }
        if (pathname === '/api/settings' && method === 'GET') return json(response, codex.settings(settingsRead));
        const codexAnswer = codex.route(method, pathname, searchParams, input);
        if (codexAnswer) return json(response, ...codexAnswer);
        if (pathname === '/api/settings/agents') {
          if (method === 'GET') return json(response, agentsReply());
          if (input.action.startsWith('draft')) return json(response, ...changeDraft(input));
          const at = agents.findIndex(row => row.id === input.id);
          if (at < 0) return json(response, { error: '这个智能体已经不在了。' }, 404);
          if (input.action === 'use' || input.action === 'keep') return json(response, ...changeAgentText(input.id, input));
          if (agents[at].builtin && input.action === 'delete') return json(response, { error: '内置的智能体不能删除。' }, 400);
          const draft = agentDrafts.findIndex(row => row.id === input.id);
          if (input.action === 'timers') {
            if (input.id === 'liaison') return json(response, { error: '联络员不能设定时启动。' }, 409);
            const prev = new Map((agentTimers[input.id]?.timers ?? []).map(row => [row.id, row]));
            const rows = input.timers.map(({ next: _next, last: _last, ...row }) => {
              const old = prev.get(row.id);
              const active = input.on && !row.paused;
              return { ...row, ...(active && { next: nextFixtureTimer(row) }), ...(old?.last && { last: old.last }) };
            });
            if (!input.on && !rows.length) delete agentTimers[input.id];
            else agentTimers[input.id] = { on: input.on, timers: rows };
            return json(response, agentsReply());
          }
          if (input.action === 'listeners') {
            if (input.id === 'liaison') return json(response, { error: '联络员不能设事件监听。' }, 409);
            const topics = new Set();
            for (const row of input.listeners) {
              if (topics.has(row.topic)) return json(response, { error: '同一个智能体对同一个 topic 只能有一条监听。' }, 400);
              topics.add(row.topic);
            }
            if (!input.on && !input.listeners.length) delete agentListeners[input.id];
            else agentListeners[input.id] = { on: input.on, listeners: structuredClone(input.listeners) };
            return json(response, agentsReply());
          }
          if (input.action === 'delete') {
            if (draft >= 0) changeDraft({ action: 'draft-drop', id: input.id });
            delete agentTimers[input.id];
            delete agentListeners[input.id];
            agents.splice(at, 1);
          } else {
            const { picks, handover, onDuty, callable, public: shared } = input.change;
            if (!picks && !handover && onDuty === undefined && callable === undefined && shared === undefined) return json(response, { error: '智能体请求无效。' }, 400);
            agents[at] = editAgent(agents[at], input.change);
            if (onDuty !== undefined) takeDuty(input.id);
            if (draft >= 0 && !agentDrafts[draft].problem) agentDrafts[draft] = editAgent(agentDrafts[draft], input.change);
          }
          return json(response, agentsReply());
        }
        const versionsRoute = /^\/api\/settings\/agents\/([^/]+)\/versions$/.exec(pathname);
        if (versionsRoute) {
          const id = decodeURIComponent(versionsRoute[1]);
          return agents.some(row => row.id === id) ? json(response, agentVersions(id)) : json(response, { error: '这个智能体已经不在了。' }, 404);
        }
        const skillsAnswer = skills.route(method, pathname, input);
        if (skillsAnswer) {
          const [body, status] = skillsAnswer;
          return json(response, body?.drafts ? { ...body, drafts: attachEditing('skill', body.drafts) } : body, status);
        }
        const automationsAnswer = automationsFixture.route(method, pathname, searchParams, input);
        if (automationsAnswer) {
          const [body, status] = automationsAnswer;
          if (method === 'POST' && pathname === '/api/automations' && (status === undefined || status === 200)) {
            publish('automations', 'automation.changed');
          }
          return json(response, body?.drafts ? { ...body, drafts: attachEditing('automation', body.drafts) } : body, status);
        }
        const sharesAnswer = sharesHost.route(method, pathname, searchParams, input);
        if (sharesAnswer) return json(response, ...sharesAnswer);
        const settingsRoute = /^\/api\/projects\/([^/]+)\/([^/]+)\/settings$/.exec(pathname);
        if (settingsRoute) return projectsHub.settingsRoute(request, response, method,
          decodeURIComponent(settingsRoute[1]), decodeURIComponent(settingsRoute[2]), input);
        if (/^\/api\/settings\/accounts\/\w+\/quota$/.test(pathname)) return json(response, { supported: true, interval: 0, accounts: {} });
        if (pathname === '/api/settings/projects' || pathname.startsWith('/api/settings/projects/')) {
          return projectsHub.route(request, response, method, pathname, searchParams, input);
        }
        if (pathname === '/api/settings/users' || pathname.startsWith('/api/settings/users/')) {
          return projectsHub.usersRoute(request, response, method, pathname, searchParams, input);
        }
        if (pathname === '/api/workspaces' || pathname.startsWith('/api/workspaces/')) {
          return workspaceRoute(request, response, method, pathname, searchParams, input);
        }
        const memoryId = /^\/api\/memory\/(mem_[\w-]+)$/.exec(pathname)?.[1];
        if ((memoryId || ['/api/memory', '/api/polyforge/work-items', '/api/polyforge/tasks'].includes(pathname)) && method === 'GET') {
          const workspace = spaces.list.find(item => item.path === searchParams.get('workspace'));
          if (!workspace) return json(response, { error: 'Workspace not registered.' }, 404);
          const pairs = workspace.bindings.flatMap(({ profile, projects }) => projects.map(project => ({ profile, project })))
            .filter(pair => [...searchParams].every(([key, value]) => ['workspace', 'q', 'status', 'cursor'].includes(key) || pair[key] === value));
          const memory = ({ project }) => ({ id: `mem_${project}`, title: `${project} 的发布约定`, project, type: 'doc.decision',
            updatedAt: '2026-11-29T12:00:00Z' });
          if (memoryId) {
            const pair = pairs.find(({ project }) => memoryId === `mem_${project}`);
            return pair ? json(response, { memory: { ...memory(pair), text: '发布前核对升级章节。' } }) : json(response, { error: 'Memory not found.' }, 404);
          }
          if (pathname === '/api/polyforge/tasks') return json(response, { tasks: [], pairs });
          if (pathname === '/api/memory') return json(response, { items: pairs.map(memory) });
          const view = searchParams.get('status') ?? 'active';
          const listed = ['active', 'all'].includes(view) || view.split(',').includes('draft') ? pairs.map(({ profile, project }, at) => ({ id: `wi_fixture${at + 10}`,
            slug: `${project}#${at + 10}`, project, profile, goal: `检查 ${project} 的发布说明`, status: 'draft',
            createdAt: new Date(Date.parse('2026-11-29T12:00:00Z') - at * 60_000).toISOString() })) : [];
          const size = 50;
          const from = Number(searchParams.get('cursor')?.slice(1) ?? 0);
          return json(response, { pairs, items: listed.slice(from, from + size),
            ...(from + size < listed.length ? { nextCursor: `p${from + size}` } : {}) });
        }
        if (pathname === '/api/sessions') {
          for (const row of rows.values()) {
            if (row.context.length === row.counted) continue;
            row.counted = row.context.length;
            row.lastMessageAt = Date.now();
          }
          return json(response, {
            sessions: [...rows.values()].filter(row => !row.kind && !row.draft && !row.tryout)
              .map(({ id, cwd, name, context, harness, modified, lastMessageAt, messages, seenAt, archived, pinnedAt, agent, startedBy, fromStep, handedTo, handover, modelOut, running, age, createdAt, timed }) => ({ id, createdAt, cwd, harness, agent, startedBy, fromStep, handedTo, handover, age,
                ...(timed && { timed: true }),
                ...(latestStretchOf(id) !== id && { continued: true }),
                ...(!running && { modelOut }),
                name: name ?? context[0]?.content[0].text ?? agent?.name ?? '新会话', archived, lastMessageAt, seenAt, pinnedAt,
                ...(name === undefined && !context.length && !agent && { blank: true }),
                ...(messages !== null && { messageCount: messages ?? stretches(rows.get(id)).flatMap(row => row.context).filter(row => row.role === 'user' || row.role === 'assistant').length }),
                ...(isOnDuty(rows.get(id)) && { onDuty: true }),
                ...(isOutdated(rows.get(id)) && { outdated: true }),
                workspace: matchSpace(cwd) ?? null, general: cwd === workspaceRoot, ...(modified ? { modified } : {}),
                ...(deletedAt(cwd) ? { deletedWorkspace: deletedAt(cwd) } : {}) })),
            defaultCwd: workspaceRoot,
            runningSessionIds: [...rows.values()].filter(row => !row.kind && !row.draft && !row.tryout && (row.running || row.switching)).map(row => row.id),
            awaitingSessionIds: [...rows.values()].filter(row => !row.kind && !row.draft && !row.tryout && row.awaiting).map(row => row.id),
            workingSince: Object.fromEntries([...rows.values()].flatMap(row => {
              const tasks = [...background].filter(([slot, { task }]) => slot.startsWith(`${row.id}:`) && task.status === 'running' && task.kind !== 'cron');
              const since = row.running ? row.since : Math.min(...tasks.map(([, { task }]) => task.startedAt));
              return Number.isFinite(since) ? [[row.id, since]] : [];
            })),
          });
        }
        if (pathname === '/api/lanes' && method === 'GET') {
          const lane = fixtureLane();
          return json(response, { lanes: fixtureLanes ?? [{ ...lane, header: lane.header }] });
        }
        if (pathname === '/api/lanes/read' && method === 'GET') return json(response, fixtureLaneRead(fixtureLane(searchParams.get('name'))));
        if ((pathname === '/api/lanes/trial' || /^\/api\/lanes\/copies\/wf_[0-9a-f]+\/trial$/.test(pathname)) && method === 'GET') return json(response, fixtureLaneTrial);
        if (pathname.startsWith('/api/lanes/versions') && method === 'GET') {
          const lane = fixtureLane(searchParams.get('name'));
          if (pathname.endsWith('/content') && searchParams.get('version') === 'official') {
            const files = lane.officialFiles ?? fixtureLaneFilesOf(lane);
            const header = lane.officialHeader ?? lane.header;
            return json(response, { version: { label: 'official', hash: fixtureLaneHash(files), savedAt: lane.origin?.at ?? '', files, header } });
          }
          const versions = fixtureLaneVersions.filter(row => row.name === lane.name).map(row => ({ files: fixtureLaneFilesOf(lane), ...row, current: row.label === lane.versionLabel }));
          return json(response, pathname.endsWith('/content') ? { version: versions.find(row => row.label === searchParams.get('version')) } : { versions });
        }
        if (pathname === '/api/lanes/use-version' && method === 'POST') {
          const lane = fixtureLane(input?.name);
          if (!input?.version && lane.origin) {
            const files = lane.officialFiles ?? fixtureLaneFilesOf(lane);
            const header = lane.officialHeader ?? lane.header;
            Object.assign(lane, { files, header, hash: fixtureLaneHash(files), versionLabel: `AIHub ${lane.origin.version}` });
            return json(response, fixtureLaneRead(lane));
          }
          const rec = fixtureLaneVersions.find(v => v.name === lane.name && v.label === input?.version);
          if (!rec) return json(response, { error: '没有这个版本。' }, 404);
          Object.assign(lane, { files: rec.files ?? fixtureLaneFilesOf(lane), header: rec.header ?? lane.header, hash: rec.hash, versionLabel: rec.label });
          return json(response, fixtureLaneRead(lane));
        }
        if (pathname === '/api/lanes/remove' && method === 'POST') {
          const idx = fixtureLanes?.findIndex(l => l.name === input?.name) ?? -1;
          if (idx >= 0) fixtureLanes.splice(idx, 1);
          return json(response, { ok: true });
        }
        if (pathname === '/api/lanes/copies' && method === 'GET') return json(response, { copies: fixtureLaneCopy ? [fixtureLaneCopy] : [] });
        if (pathname === '/api/lanes/copies' && method === 'POST') {
          const kind = input?.kind ?? 'edit';
          const name = String(input?.name ?? 'demo'), summary = typeof input?.summary === 'string' ? input.summary : '演示流程';
          const baseFiles = kind === 'new'
            ? fixtureLaneFiles(name, summary)
            : kind === 'clone' && input?.source
              ? rewriteLaneName(fixtureLaneFilesOf(fixtureLane(input.source)), name)
              : fixtureLanes ? fixtureLaneFilesOf(fixtureLane(input.source)) : fixtureLaneFiles(name, summary);
          const files = { ...baseFiles, ...(fixtureLaneTrialFile() && { 'trial.yaml': fixtureLaneTrialFile() }) };
          fixtureLaneCopy = { id: 'wf_0123456789abcdef', kind, name, baseHash: fixtureLaneHash(files),
            createdAt: new Date().toISOString(), lastSavedName: kind === 'edit' ? fixtureLane(name).name : undefined, files, hash: fixtureLaneHash(files) };
          return json(response, fixtureCopyView());
        }
        const fixtureCopyMatch = /^\/api\/lanes\/copies\/(wf_[0-9a-f]+)$/.exec(pathname);
        if (fixtureCopyMatch) {
          if (!fixtureLaneCopy) return json(response, { error: 'copy not found' }, 404);
          if (method === 'GET') return json(response, fixtureCopyView());
          if (method === 'PUT') {
            if (input?.ifHash !== undefined && input.ifHash !== fixtureLaneCopy.hash) return json(response, { error: 'changed since read', code: 'lane-conflict' }, 409);
            fixtureLaneCopy.files[String(input.path)] = String(input.content);
            fixtureLaneCopy.hash = fixtureLaneHash(fixtureLaneCopy.files);
            return json(response, fixtureCopyView());
          }
          if (method === 'DELETE') { fixtureLaneCopy = null; return json(response, { ok: true }); }
        }
        if (/^\/api\/lanes\/copies\/wf_[0-9a-f]+\/save$/.test(pathname) && method === 'POST') {
          if (input?.ifHash && fixtureLaneCopy && input.ifHash !== fixtureLaneCopy.hash) {
            return json(response, { error: `workflow copy ${fixtureLaneCopy.id} changed since it was read`, code: 'lane-conflict' }, 409);
          }
          const lane = fixtureLane(fixtureLaneCopy?.lastSavedName);
          const { files, hash } = fixtureLaneCopy ?? { files: fixtureLaneFilesOf(lane), hash: lane.hash };
          const nextNum = fixtureLaneVersions.filter(v => v.name === lane.name).length + 1;
          const nextLabel = /^\d+$/.test(lane.versionLabel) ? String(Number(lane.versionLabel) + 1) : `20261231.${nextNum}`;
          const label = input?.overwrite ? lane.versionLabel : nextLabel;
          const header = parseFixtureLaneHeader(files['LANE.md'] ?? '', lane.name, lane.header);
          Object.assign(lane, { files, header, hash, versionLabel: label });
          if (!input?.overwrite) fixtureLaneVersions.push({ name: lane.name, label, hash, savedAt: new Date().toISOString(), files, header });
          fixtureLaneCopy = null;
          return json(response, fixtureLaneRead(lane));
        }
        if (pathname === '/api/lanes/sessions' && method === 'POST') {
          const copyId = input?.id;
          if (typeof copyId !== 'string' || !/^wf_[0-9a-f]{16}$/.test(copyId)) return json(response, { error: 'Expected workflow copy id.' }, 400);
          const existing = [...rows.values()].find(row => row.kind === 'workflow' && row.workflowId === copyId && !row.handedTo);
          if (existing) return json(response, { success: true, sessionId: existing.id, harness: existing.harness, cwd: existing.cwd });
          const harness = input.harness ?? candidateHarnesses.find(isReady);
          const id = `workflow-${++next}`;
          const cwd = `/fixture/data/custom-workflows/_drafts/${copyId}`;
          rows.set(id, { id, harness, cwd, context: [user('工作流问题'), assistant('工作流历史回答')], running: false,
            lastMessageAt: Date.now(), counted: 2, seenAt: Date.now(), archived: false, kind: 'workflow', workflowId: copyId });
          return json(response, { success: true, sessionId: id, harness, cwd });
        }
        if (pathname === '/api/agent/new' && input?.type === 'ensure_session' && input.tryout !== undefined) {
          const { kind, id } = input.tryout ?? {};
          if ((kind !== 'agent' && kind !== 'skill') || typeof id !== 'string') return json(response, { error: '试用请求无效。' }, 400);
          if (disabledAt(input.cwd)) return json(response, { error: '工作空间已停用，请先在「设置 → 工作空间」启用。' }, 409);
          for (const [sid, item] of rows) {
            if (item.tryout?.kind === kind && item.tryout.id === id) rows.delete(sid);
          }
          if (kind === 'agent') {
            if (id === 'liaison') return json(response, { error: '联络员不能试用。' }, 409);
            const draft = agentDrafts.find(row => row.id === id);
            if (!draft) return json(response, { error: '这份草稿已经不在了。' }, 404);
            if (draft.problem) return json(response, { error: `设置读不出来：${draft.problem}。` }, 400);
            if (!draft.prompt?.trim()) return json(response, { error: '提示词还是空的，写好以后再试用。' }, 400);
            const harness = draft.models?.[0]?.harness ?? candidateHarnesses.find(isReady);
            if (!harness || !isReady(harness)) return json(response, { error: '没有可用的 Harness，请先在设置中安装' }, 409);
            const opening = (input.project && draft.openings?.[input.project]) || draft.opening || undefined;
            const sid = `tryout-${++next}`, now = Date.now();
            const agent = { id: 'tryout', name: draft.name?.trim() || '未命名', ...(input.project && { project: input.project }) };
            rows.set(sid, { id: sid, harness, cwd: input.cwd, tryout: { kind, id }, agent, context: [], running: false, createdAt: now, lastMessageAt: now, counted: 0, seenAt: now, archived: false });
            return json(response, { success: true, sessionId: sid, harness, cwd: input.cwd, agent, ...(opening && { opening }) });
          }
          const skill = skills.draftForTryout(id);
          if (!skill) return json(response, { error: '这份草稿已经不在了。' }, 404);
          if (skill.problem) return json(response, { error: `设置读不出来：${skill.problem}。` }, 400);
          if (!skill.text?.trim()) return json(response, { error: '技能正文还是空的，写好以后再试用。' }, 400);
          const harness = input.harness ?? candidateHarnesses.find(isReady);
          if (!harness || !isReady(harness)) return json(response, { error: '没有可用的 Harness，请先在设置中安装' }, 409);
          const sid = `tryout-${++next}`, now = Date.now();
          const agent = { id: 'tryout', name: skill.name, ...(input.project && { project: input.project }) };
          rows.set(sid, { id: sid, harness, cwd: input.cwd, tryout: { kind, id }, agent, context: [], running: false, createdAt: now, lastMessageAt: now, counted: 0, seenAt: now, archived: false });
          return json(response, { success: true, sessionId: sid, harness, cwd: input.cwd, agent });
        }
        if (pathname === '/api/agent/new' && input?.type === 'ensure_session'
          && (input.draft !== undefined || input.skill !== undefined || input.automation !== undefined)) {
          const isAuto = input.automation !== undefined;
          const draft = isAuto ? `automation/${input.automation}` : input.draft ?? `skill/${input.skill}`;
          const open = isAuto
            ? automationsFixture.editing(input.automation)
            : input.draft === undefined ? skills.editing(input.skill) : agentDrafts.some(row => row.id === draft);
          if (!open) return json(response, { error: '这份草稿已经不在了。' }, 404);
          let row = draftSession(draft) ?? [...rows.values()].findLast(item => item.draft === draft && item.context.length);
          if (row) row.archived = false;
          else {
            const harness = candidateHarnesses.find(isReady);
            if (!harness) return json(response, { error: '没有可用的 Harness，请先在设置中安装' }, 409);
            const now = Date.now();
            const dirKind = isAuto ? 'automation-drafts' : input.skill ? 'skill-drafts' : 'agent-drafts';
            const label = isAuto ? '编辑自动化' : input.skill ? '编辑技能' : '编辑智能体';
            row = { id: `draft-session-${++next}`, harness, draft, agent: { id: 'authoring', name: label },
              cwd: `/fixture/data/${dirKind}/${input.automation ?? input.draft ?? input.skill}`, context: [], running: false, lastMessageAt: now, counted: 0, seenAt: now, archived: false };
            rows.set(row.id, row);
          }
          return json(response, { success: true, sessionId: row.id, harness: row.harness, cwd: row.cwd, agent: row.agent });
        }
        if (pathname === '/api/agent/new' && input?.type === 'ensure_session' && (input.agent !== undefined || candidateHarnesses.includes(input.harness))) {
          if (disabledAt(input.cwd)) return json(response, { error: '工作空间已停用，请先在「设置 → 工作空间」启用。' }, 409);
          const chosen = agents.find(row => row.id === input.agent);
          if (input.agent !== undefined && !chosen) return json(response, { error: '这个智能体已经不在了。' }, 404);
          const place = chosen?.onDuty && dutyPlace(chosen.id, input.cwd), there = place && onDuty(place);
          if (there) return json(response, { success: true, sessionId: there.id, harness: there.harness, cwd: there.cwd, agent: there.agent, existing: true, onDuty: true });
          const harness = input.harness ?? chosen.models?.[0].harness ?? candidateHarnesses.find(isReady);
          if (!harness) return json(response, { error: '没有可用的 Harness，请先在设置中安装' }, 409);
          if (!isReady(harness)) {
            return json(response, { error: chosen ? `${harnessLabel(harness)} 尚未就绪，请查看模型设置中的安装状态。` : 'Fixture harness is not ready' }, 409);
          }
          const agent = chosen ? { id: chosen.id, name: chosen.name, ...(input.project && { project: input.project }) } : rows.get(input.replaces)?.agent;
          const id = `fixture-${++next}`;
          const now = Date.now();
          rows.set(id, { id, harness, agent, cwd: input.cwd, context: [], running: false, createdAt: now, lastMessageAt: now, counted: 0, seenAt: now, archived: false });
          rows.get(id).began = agentOpenedAs(rows.get(id));
          if (place) duties.set(place, id);
          for (const [at, on] of duties) if (input.replaces && on === input.replaces) duties.set(at, id);
          return json(response, { success: true, sessionId: id, harness, agent, ...(isOnDuty(rows.get(id)) && { onDuty: true }) });
        }
        if (streamRoute(response, method, pathname, input)) return;
        const [, owner, taskId, part] = /^\/api\/sessions\/([^/]+)\/background\/([^/]+)\/(output|stop|detach|steer|transcript|worktree)$/.exec(pathname) ?? [];
        if (part === 'detach') {
          const plan = detachable.get(`${owner}:${taskId}`);
          if (!plan || method !== 'POST') return json(response, { error: 'Session not found.' }, 404);
          if (plan.refuse) return json(response, { ok: false, outcome: 'refused', error: plan.refuse }, 409);
          for (const event of plan.events ?? []) emit(owner, event);
          return json(response, { ok: true });
        }
        if (part) {
          const item = background.get(`${owner}:${taskId}`);
          if (!item) return json(response, { ok: false, outcome: 'refused', error: '主机上没有这项后台工作。' }, 404);
          if (part === 'output' && method === 'GET') {
            const total = item.log.length;
            const end = searchParams.has('before') ? Math.min(Number(searchParams.get('before')), total) : total;
            let start = Math.max(0, end - Math.min(Number(searchParams.get('maxBytes') ?? 8192), 8192));
            while (start < end && (item.log[start] & 0xc0) === 0x80) start++;
            return json(response, { text: item.log.subarray(start, end).toString('utf8'), startByte: start, endByte: end, totalBytes: total });
          }
          if (part === 'stop' && method === 'POST') {
            if (item.task.status !== 'running') return json(response, { ok: false, outcome: 'refused', error: '任务已结束。' }, 409);
            item.task = { ...item.task, status: 'stopped' };
            emit(owner, { type: 'background_task', ...item.task });
            return json(response, { ok: true });
          }
          if (part === 'steer' && method === 'POST') {
            if (item.task.status !== 'running' || item.task.steerable !== true) {
              return json(response, { ok: false, outcome: 'refused', error: '子 agent 已经结束或不接受插话。' }, 409);
            }
            item.steers = [...item.steers ?? [], input?.message];
            return json(response, { ok: true, disposition: 'queued' });
          }
          if (part === 'worktree' && item.worktree && method === 'GET') return json(response, item.worktree);
          if (part === 'worktree' && item.worktree && method === 'POST') {
            if (input?.action !== 'remove') return json(response, { ok: false, outcome: 'refused', error: 'Expected {"action": "remove"}.' }, 400);
            if (item.task.status === 'running') return json(response, { ok: false, outcome: 'refused', error: '子 agent 还在运行，结束后才能移除它的 worktree。' }, 409);
            if (item.worktreeRefusal) return json(response, { ok: false, outcome: 'refused', error: item.worktreeRefusal }, 409);
            const { changes: _changes, ...rest } = item.worktree;
            item.worktree = { ...rest, state: 'removed' };
            return json(response, { ok: true, ...item.worktree, branchDeleted: true, branchCommits: 0 });
          }
          if (part === 'transcript' && method === 'GET' && item.transcript) {
            return json(response, { agentId: taskId, subagentType: item.transcript.subagentType,
              context: { lastReply: item.transcript.lastReply, messages: item.transcript.messages, hasMore: false } });
          }
          return json(response, { error: 'Unsupported fixture background endpoint' }, 404);
        }
        const image = /^\/api\/sessions\/([^/]+)\/images\/([0-9a-f]{64})\.(png|jpg|gif|webp)$/.exec(pathname);
        if (image && method === 'GET') {
          const kept = historyImages.get(`${image[1]}:${image[2]}`);
          const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' }[kept?.mimeType];
          if (!kept || extension !== image[3]) return json(response, { error: 'Image not found.' }, 404);
          response.writeHead(200, { 'content-type': kept.mimeType, 'content-length': kept.bytes.length,
            'cache-control': 'private, max-age=31536000, immutable', etag: `"${image[2]}"` });
          return response.end(kept.bytes);
        }
        const [, family, asked, resource] = /^\/api\/(agent|sessions)\/([^/]+)(?:\/([^/]+))?$/.exec(pathname) ?? [];
        const id = method === 'GET' || resource === 'lease' ? asked : latestStretchOf(asked);
        const row = rows.get(id);
        const keptWorktrees = () => [...background].filter(([slot, item]) => slot.startsWith(`${id}:`) && item.worktree &&
          item.worktree.state !== 'removed');
        if (family === 'sessions' && resource === 'file-index' && method === 'GET') {
          if (!row) return json(response, { error: 'Session not found.' }, 404);
          return json(response, { files: ['README.md', 'docs/plan.md', 'docs/my notes/todo.md', 'src/app.ts', 'src/lib/chat.ts',
            'src/components/ChatInput.tsx'], truncated: false });
        }
        if (family === 'sessions' && resource === 'worktrees' && method === 'GET') {
          if (!row) return json(response, { error: 'Session not found.' }, 404);
          return json(response, { worktrees: row.harness === 'pi' ? keptWorktrees().map(([, item]) => item.worktree) : [] });
        }
        if (family === 'sessions' && ((!resource && method === 'PATCH') || (resource === 'delete' && method === 'POST'))) {
          const refuse = (status, error) => json(response, { error, ok: false, outcome: 'refused' }, status);
          if (!row) return refuse(404, 'Session not found.');
          const busy = row.running || row.awaiting;
          if (resource === 'delete') {
            if (search && search !== '?worktrees=remove') return refuse(400, '删除会话不接受查询参数。');
            if (busy) end(row, true);
            if (search) {
              const refused = keptWorktrees().find(([, item]) => item.worktreeRefusal);
              if (refused) return refuse(409, `会话未删除：没有移除 worktree：${refused[1].worktreeRefusal}`);
              for (const [, item] of keptWorktrees()) {
                const { changes: _changes, ...rest } = item.worktree;
                item.worktree = { ...rest, state: 'removed' };
              }
            }
            for (const part of stretches(row)) rows.delete(part.id);
            for (const { page, name } of watchers(id)) {
              page.channels.delete(name);
              event(page.response, { channel: name, end: true });
            }
            return json(response, { ok: true, sessionId: id });
          }
          const keys = Object.keys(input ?? {});
          if (keys.length !== 1) return refuse(400, '请只修改会话名称、归档状态、是否公开、是否固定或已读位置中的一项。');
          if (keys[0] === 'name') {
            const name = String(input.name).trim();
            if (name.length > 200) return refuse(400, '会话名称须为一行文字，最多 200 个字符。');
            row.name = name || undefined;
          } else if (keys[0] === 'archived') {
            if (input.archived && row.switching) return refuse(409, '会话正在换 Harness，请稍后再归档。');
            if (input.archived && busy) end(row, true);
            row.archived = input.archived === true;
            if (!row.archived) row.handedTo = undefined;
            const left = [];
            if (row.archived) for (const started of rows.values()) if (started.startedBy === id && !started.archived) {
              if (started.stuck) { left.push(`「${started.name}」`); continue; }
              if (started.running || started.awaiting) end(started, true);
              started.archived = true;
            }
            if (left.length) return refuse(504, `会话已归档，但它派出去的${left.join('')}没停下、没有归档，可以在列表里单独归档。`);
          } else if (keys[0] === 'public') row.public = input.public === true;
          else if (keys[0] === 'pinned') row.pinnedAt = input.pinned ? row.pinnedAt ?? Date.now() : undefined;
          else if (keys[0] === 'seenAt') row.seenAt = Math.max(row.seenAt ?? 0, Math.min(input.seenAt, Date.now()));
          else return refuse(400, '请只修改会话名称、归档状态、是否公开、是否固定或已读位置中的一项。');
          return json(response, { ok: true, sessionId: id, name: row.name ?? row.context[0]?.content[0].text ?? row.agent?.name ?? '新会话', archived: row.archived,
            seenAt: row.seenAt });
        }
        if (family === 'sessions' && !resource && method === 'DELETE') {
          const refuse = (status, error) => json(response, { error, ok: false, outcome: 'refused' }, status);
          if (!row) return refuse(404, 'Session not found.');
          if (deleteRefusals > 0) {
            deleteRefusals--;
            return refuse(409, '会话正在运行，不能删除。');
          }
          if (row.running || row.awaiting) return refuse(409, '会话正在运行，不能删除。');
          if (row.context.length) return refuse(409, '会话已有消息，不能删除。');
          rows.delete(id);
          for (const { page, name } of watchers(id)) {
            page.channels.delete(name);
            event(page.response, { channel: name, end: true });
          }
          return json(response, { ok: true, sessionId: id });
        }
        if (!row) return json(response, { error: 'Session not found' }, 404);
        if (resource === 'permissions') {
          const shown = row.kind === 'workflow' ? workflowPermissions : row.permissions;
          return shown ? json(response, shown) : json(response, { error: 'Not found' }, 404);
        }
        if (row.kind === 'workflow' && resource === 'agents' && method === 'GET') {
          return json(response, { agents: agents.filter(({ id }) => id !== 'liaison').map(({ id, name, note }) => ({ id, name, note })) });
        }
        if (family === 'sessions' && method === 'GET') {
          if (row.continues) return json(response, readStretches(row, searchParams));
          const oldestEntryId = row.older ? 'fixture-tail' : undefined;
          if (resource === 'context' && row.older && new URL(request.url, 'http://localhost').searchParams.get('before') === oldestEntryId) {
            return json(response, { before: oldestEntryId, context: { messages: row.older, entryIds: row.older.map((_, at) => at ? `fixture-older-${at}` : 'fixture-older'), hasMore: false } });
          }
          return json(response, { sessionId: id, lastReply: row.lastReply, context: {
            messages: row.context, entryIds: row.context.map((_, index) => `entry-${index}`), hasMore: Boolean(row.older), oldestEntryId,
          } });
        }
        if (resource === 'lease' && method === 'POST') {
          if (latestStretchOf(id) !== id) return json(response, { error: 'Session is not running', code: 'not-running' }, 409);
          const work = [...background.entries()].filter(([slot, item]) => slot.startsWith(`${row.id}:`) && item.task.status === 'running').length;
          return json(response, { success: true, running: row.running || Boolean(row.switching), awaitingInput: row.awaiting === true,
            ...(row.contextUsage ? { contextUsage: row.contextUsage } : {}), ...(row.usageStats ? { usageStats: row.usageStats } : {}),
            ...(work ? { background: work } : {}) });
        }
        if (input?.type === 'abort') { if (row.switching) { await row.switching.promise; await sleep(50); } end(rows.get(latestStretchOf(id)), true); return json(response, { success: true, data: null }); }
        if (input?.type === 'resume') return json(response, { success: true });
        if (input?.type === 'reload') {
          if (row.running) return json(response, { error: '这一轮还在运行：等它结束或先停止，再重新加载。', accepted: false, reason: 'turn-running' }, 409);
          const note = text => {
            const content = [{ type: 'text', text }];
            row.context.push({ role: 'notice', source: 'account', content });
            emit(id, { type: 'message_end', message: { role: 'custom', customType: 'polyforge.account-notification', content } });
          };
          if (row.harness === 'pi') note('已重新加载插件和 MCP。连没连上，看「设置 › Harness › MCP」。');
          else setTimeout(note, 300, '已重新加载插件和 MCP：docs 3 个工具，files 5 个工具。要登录：jira，在终端运行 claude mcp login --no-browser jira ，登录好再加载一次。');
          return json(response, { success: true });
        }
        if ((row.harness === 'codex' || row.switchRefused) && (input?.type === 'get_harness_options' || input?.type === 'set_harness_options')) {
          return json(response, { ...codex.options(row, input.change, input.catalog), switchRefused: row.switchRefused });
        }
        if (input?.type === 'get_harness_options') {
          return json(response, { requested: {}, runtime: {}, locked: Boolean(row.running) });
        }
        if (input?.type === 'get_commands') {
          return json(response, { commands: row.harness === 'claude' ? [
            { name: 'compact', description: 'Clear conversation history but keep a summary in context', source: 'command' },
            { name: 'review', description: 'Review a pull request', source: 'command' },
            { name: 'deep-research', description: 'Deep research harness', source: 'skill' },
          ] : [
            { name: 'review', description: 'Review the working tree', source: 'extension' },
            { name: 'skill:polyforge', description: '把自然语言路由到 pf 动词', source: 'skill' },
            { name: 'skill:dataviz', description: 'Charts that read as one system', source: 'skill' },
          ] });
        }
        if (input?.type === 'cancel_handover') { row.handover = row.advised; return json(response, { success: true }); }
        if (input?.type === 'handover' && input.text === undefined) {
          row.advised = row.handover;
          row.handover = { ...(row.advised?.over && { over: row.advised.over }), step: 'waiting', byUser: true };
          return json(response, { success: true });
        }
        if (input?.type === 'next_model') {
          const { harness } = row.modelOut.next;
          if (harness === row.harness) {
            const turn = user(`换了模型，从停下的地方接着做；做完的不要重做。\n\n最后的要求：\n\n${row.asked}\n\n没做完的来信：\n\n看一眼「先看登录页」。`);
            Object.assign(row, { modelOut: undefined, running: !row.quick });
            row.context.push(turn, ...row.quick ? [assistant('备用已经答完')] : []);
            emit(id, { type: 'agent_start' });
            emit(id, { type: 'message_end', message: turn });
            if (row.quick) end(row);
            return json(response, { success: true, sessionId: id, harness, cwd: row.cwd });
          }
          const stands = isOutdated(row) && { began: row.began, handover: row.handover };
          Object.assign(input, { type: 'handover', harness, stands, text: `claude-opus-5-6（Claude Code） 用不了了（额度用完了），换你接着做。这份说明是主机写的。\n\n最后的要求：\n\n${row.asked}\n\n最后说到：\n\n再跑一遍测试\n\n还差一条。` });
        }
        if (input?.type === 'handover') {
          const name = row.name ?? row.context[0].content[0].text, at = Date.now();
          const next = { ...row, id: `handed-${at}`, name, harness: input.harness ?? row.harness, contextUsage: undefined, usageStats: undefined, createdAt: at, lastMessageAt: at, counted: 1, seenAt: at, running: false,
            context: [user(handoverText({ from: id, note: input.text, session: { name, history: `/state/sessions/${id}/history.jsonl` } }))], age: { rounds: 1, worked: 0 }, began: agentOpenedAs(row) };
          rows.set(next.id, next);
          Object.assign(row, { archived: true, handedTo: next.id, handover: undefined, running: false });
          next.handover = next.modelOut = next.messages = undefined;
          Object.assign(next, input.stands);
          return json(response, { success: true, sessionId: next.id, harness: next.harness, cwd: next.cwd });
        }
        if (input?.type === 'extension_ui_response') {
          if (loseAnswer) {
            loseAnswer = false;
            return loseResponse(response);
          }
          if (input.id === row.dialog?.id) {
            row.dialog = undefined;
            row.awaiting = false;
            emit(id, { type: 'extension_ui_closed', id: input.id });
          }
          return json(response, { success: true, data: null });
        }
        if (input?.type === 'prompt' && deletedAt(row.cwd)) {
          return json(response, { error: '工作空间已删除，此会话只读：可以查看、复制，或另起新会话继续。', accepted: false }, 409);
        }
        if (input?.type === 'prompt' && typeof input.message === 'string') {
          if (reject) return json(response, { accepted: false, error: 'Fixture rejected prompt' }, 400);
          const heard = butler?.say(id, input, request.headers['idempotency-key']);
          if (heard?.refused) return json(response, heard.refused, 409);
          if (heard) {
            if (!row.running && !heard.again) {
              emit(id, { type: 'connected', sessionId: id, isStreaming: false });
              startTurn(row, { message: `你说：${input.message}` });
              row.context.push(assistant(`收到「${input.message}」，接着做。`));
              emit(id, { type: 'message_end', message: row.context.at(-1) });
              end(row);
            }
            if (losePrompt) { losePrompt = false; return loseResponse(response); }
            return json(response, { success: true, data: null, taken: heard.taken });
          }
          if (row.switching && !input.harness) return json(response, { accepted: false, reason: 'lifecycle', error: '会话正在换 Harness，请稍后再试。' }, 409);
          if (id !== asked) delete input.stops;
          if (!watchers(asked).length && !input.harness) return json(response, { error: 'Open SSE before submitting' }, 409);
          if (input.editOf !== undefined) {
            const at = /^entry-(\d+)$/.exec(String(input.editOf));
            if (!at || row.context[Number(at[1])]?.role !== 'user') {
              return json(response, { accepted: false, error: '这条消息不能续写：它是「/」命令，或已不在当前对话里。' }, 404);
            }
            row.context.splice(Number(at[1]));
          }
          if (input.streamingBehavior && row.selfStarted) {
            return json(response, { error: 'Claude started this turn by itself; it takes no message until it ends.', accepted: false,
              reason: 'claude-self-started' }, 409);
          }
          if (input.streamingBehavior && row.compacting) {
            return json(response, { error: 'Pi is compacting the context; send once it ends.', accepted: false, reason: 'pi-compacting' }, 409);
          }
          if (!input.streamingBehavior) row.compacting = row.harness !== 'claude' && /^\/compact(?:\s|$)/.test(input.message.trim());
          if (startFails && !input.streamingBehavior) {
            startFails = false;
            row.running = true;
            return json(response, { success: true, data: null });
          }
          const requestId = request.headers['idempotency-key'];
          let at = row;
          if (input.harness && input.harness !== row.harness || [...rows.values()].some(other => other.switchedBy && other.switchedBy === requestId)) {
            const { refused, next, again } = await switchHarness(row, input, requestId);
            if (refused) return json(response, refused, 409);
            if (again) return json(response, { success: true, sessionId: next.id, harness: next.harness, cwd: next.cwd });
            at = next;
          }
          startTurn(at, input, requestId);
          if (row.loseSwitch) { row.loseSwitch = at.loseSwitch = undefined; return loseResponse(response); }
          if (losePrompt) {
            losePrompt = false;
            end(row);
            return loseResponse(response);
          }
          return json(response, { success: true, ...(at === row ? { data: null } : { sessionId: at.id, harness: at.harness, cwd: at.cwd }) });
        }
        return json(response, { error: 'Unsupported fixture endpoint' }, 404);
      }
      if (assets && (pathname === '/' || /^\/assets\/[\w.-]+$/.test(pathname))) {
        const body = await readFile(join(assets, pathname === '/' ? 'index.html' : pathname));
        const mime = pathname === '/' ? 'text/html' : pathname.endsWith('.css') ? 'text/css' : 'text/javascript';
        response.writeHead(200, { 'content-type': `${mime}; charset=utf-8` });
        return response.end(body);
      }
      return json(response, { error: 'Not found' }, 404);
    } catch (error) {
      if (response.headersSent) response.end();
      else json(response, { error: String(error) }, 500);
    }
  });
}
