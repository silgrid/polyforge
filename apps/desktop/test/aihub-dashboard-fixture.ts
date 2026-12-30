import type { Page } from '@playwright/test';
import type {
  AttentionRow, DashboardActive, DashboardGap, DashboardIssue, DashboardItem, DashboardLive, DashboardMachines, DashboardOverview, DashboardProject, DashboardStatus, Row,
  RowLive,
} from '@polyforge/contract';
import type { DashboardAgents } from '@polyforge/contract/host';

export const me = { id: 'usr_lin', displayName: '林', kind: 'human' as const };
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const projects = ['polyforge', 'web', 'sandbox'];
const bundles = ['develop', 'epic', 'release'];
const machines = ['ci-1', 'ci-2', 'mac-test', 'gcp-a'];
const titles = ['设置页回归清单', '模型清单重构', '安装脚本修复超时', '发布清单修复超时', '连接状态条补测试', '周报导出回归', '价格表修复超时'];

export const localRow: Row = {
  id: 'wi_286', slug: 'polyforge#286', project: 'polyforge', goal: '新 App 首期架构与最小闭环', status: 'running', bundle: 'develop', priority: 'P1',
  createdAt: minutesAgo(600), updatedAt: minutesAgo(2), reporter: 'usr_lin', assignee: 'usr_lin', machine: 'dev-1', startedAt: minutesAgo(9),
  local: {},
  live: { state: 'running', step: 'review', round: 1, harness: 'claude', model: 'claude-opus-5-5', effort: 'high', stepStartedAt: minutesAgo(4),
    throttled: false },
};

function liveOf(index: number): RowLive {
  const claude = index % 2 === 0;
  return { state: 'running', step: ['build', 'verify', 'review'][index % 3]!, round: index % 5 === 0 ? 2 : 1,
    harness: claude ? 'claude' : 'pi', model: claude ? 'claude-opus-5-5' : 'glm-5.3', stepStartedAt: minutesAgo(3 + index % 40),
    throttled: index % 13 === 0 };
}

function running(): Row[] {
  const rows: Row[] = [localRow];
  for (let index = 1; index < 112; index++) {
    const project = projects[index % 3];
    const number = 300 + index;
    rows.push({ id: `wi_r${number}`, slug: `${project}#${number}`, project, goal: `${titles[index % titles.length]} ${number}`, status: 'running',
      bundle: bundles[index % 3], priority: 'P2', createdAt: minutesAgo(400 + index), updatedAt: minutesAgo(index % 50),
      reporter: index % 4 === 0 ? 'usr_lin' : 'usr_wang', assignee: index % 7 === 0 ? 'usr_lin' : 'usr_zhou', machine: machines[index % 4],
      startedAt: minutesAgo(5 + (index * 37) % 90),
      ...(machines[index % 4] === 'mac-test' ? {} : { live: liveOf(index) }) });
  }
  return rows;
}
const full = (status: DashboardStatus, count: number, from: number): Row[] => Array.from({ length: count }, (_, index) => ({
  id: `wi_${status}${from + index}`, slug: `sandbox#${from + index}`, project: 'sandbox', goal: `${status === 'paused' ? '暂停的' : '搁置的'}工单 ${from + index}`,
  status, bundle: 'develop', createdAt: minutesAgo(900), updatedAt: minutesAgo(30), reporter: index === 0 ? 'usr_lin' : 'usr_wang',
  assignee: 'usr_zhou', machine: 'ci-2', startedAt: minutesAgo(120 + index),
}));
const queued = (): Row[] => Array.from({ length: 37 }, (_, index) => ({
  id: `wi_q${500 + index}`, slug: `web#${500 + index}`, project: 'web', goal: `等待认领的工单 ${500 + index}`, status: 'ready',
  bundle: bundles[index % 3], createdAt: minutesAgo(200 + index), updatedAt: minutesAgo(10 + index * 4), reporter: index % 5 === 0 ? 'usr_lin' : 'usr_wang',
  ...(index === 0 ? { waitingFor: [{ slug: 'web#499', status: 'running' }] } : {}),
  ...(index === 1 ? { landingLock: { state: 'waiting', positions: [{ repo: 'web', branch: 'main', position: 2 }] } } : {}),
}));

export function stepRows(at: number): Row[] {
  const iso = (minutes: number, seconds = 0) => new Date(at - minutes * 60_000 - seconds * 1000).toISOString();
  const base = (n: number, goal: string): Row => ({ id: `wi_s${n}`, slug: `polyforge#${n}`, project: 'polyforge', goal, status: 'running', bundle: 'develop',
    createdAt: iso(600 - n), updatedAt: iso(1), reporter: 'usr_lin', assignee: 'usr_lin', machine: 'dev-1', startedAt: iso(300) });
  const live = (step: string, started: string): RowLive => ({ state: 'running', step, round: 1, harness: 'pi', model: 'glm', stepStartedAt: started, throttled: false });
  return [
    { ...base(901, '本步刚过 60 分钟'), local: {}, live: live('build', iso(60, 1)) },
    { ...base(902, '本步正好 60 分钟'), local: {}, live: live('build', iso(60)) },
    { ...base(903, '他机本步 90 分钟'), machine: 'ci-1', live: live('verify', iso(90)) },
    { ...base(904, '步骤开始时间未知'), machine: 'ci-2', live: live('verify', '') },
  ];
}

type Agent = DashboardAgents['agents'][number];
const agentRow = (address: string, name: string, minutes: number, projects: string[], [user_id, user_name, machine_name]: readonly [string, string, string],
  extra: Partial<Agent> = {}): Agent => ({ address, name, projects, user_id, user_name, machine_id: `m-${machine_name}`, machine_name,
  harness: 'claude', model: 'claude-opus-5-5', last_active_at: minutesAgo(minutes), ...extra });
const dev = ['usr_lin', '林', 'dev-1'] as const, wang = ['usr_wang', '王', 'wang-mac'] as const, zhou = ['usr_zhou', '周', 'zhou-box'] as const;
const ticket = (work_item: string) => ({ work_item, harness: '', model: '' });
const topics = ['登录页改版', '订单导出超时', '接口文档补齐', '发布前回归', '图表颜色统一', '慢查询排查'];

/** 28 rows, 27 of them of the last 24 hours or a running ticket's butler, 4 of the last hour. */
export const agentRows = (): Agent[] => [
  agentRow('agent:seed-claude', 'Claude 历史', 5, ['polyforge'], dev, { state: 'busy', state_since: minutesAgo(12) }),
  agentRow('butler:wi_w12', '', 20, ['web'], wang, { ...ticket('web#12'), state: 'busy' }),
  agentRow('agent:lin-2', '帮我看看昨晚的构建为什么红了', 30, ['polyforge', 'web'], dev, { harness: 'pi', model: 'glm-5.3' }),
  agentRow('agent:wang-1', '', 50, ['web'], wang, { state: 'lost', state_since: minutesAgo(18) }),
  ...Array.from({ length: 22 }, (_, index) => agentRow(`agent:more-${index}`, `${topics[index % topics.length]} ${index + 1}`, 70 + index * 40,
    [index % 3 ? 'sandbox' : 'web'], index % 2 ? zhou : wang, index % 4 ? {} : { harness: 'pi', model: 'glm-5.3' })),
  agentRow('butler:wi_286', '', 2 * 24 * 60, ['polyforge'], dev, { ...ticket('polyforge#286'), state: 'awaiting', state_since: minutesAgo(4) }),
  agentRow('agent:old', '两天前的会话', 2 * 24 * 60 + 5, ['sandbox'], ['usr_lin', '林', 'old-box']),
];

/** `holds`: tickets its last report names though another machine runs them now. */
type LostMachine = { id: string; minutes: number; heartbeatAt: string; holds?: string[] };
const lost = (id: string, minutes: number, holds?: string[]): LostMachine => ({ id, minutes, heartbeatAt: minutesAgo(minutes), ...(holds && { holds }) });
export const macTest = () => lost('mac-test', 18);
export const oldBox = (minutes = 87 * 24 * 60) => lost('old-box', minutes, ['wi_r312']);

export type DashState = {
  admin: boolean;
  projectScope?: string;
  issue?: DashboardIssue;
  gap?: DashboardGap;
  noProjects?: boolean;
  alsoBound?: string;
  rows: Record<DashboardStatus, Row[]>;
  agents: DashboardAgents['agents'];
  agentsCapped?: true;
  lost: LostMachine[];
  /** The host's kept list after a removal, answered until a test clears it. */
  keptLost?: LostMachine[];
  removal?: { status: number; json: Record<string, unknown> };
  jira?: DashboardItem['item']['jira'];
};

export function dashState(options: Partial<DashState> = {}): DashState {
  return { admin: true, rows: { running: running(), paused: full('paused', 3, 700), parked: full('parked', 6, 420), ready: queued() }, agents: agentRows(), lost: [macTest()], ...options };
}

const projectRows = (state: DashState): DashboardProject[] => [
  { id: 'prj_polyforge', name: 'polyforge', status: 'active', description: '主仓库', myRole: 'maintainer', memberCount: 3, repoCount: 2, canManage: true,
    bound: ['/fixture/work'] },
  { id: 'prj_web', name: 'web', status: 'active', myRole: 'writer', memberCount: 4, repoCount: 1, canManage: false, bound: [] },
  { id: 'prj_sandbox', name: 'sandbox', status: 'active', myRole: state.admin ? null : 'viewer', memberCount: 2, repoCount: 0, canManage: state.admin,
    bound: ['/fixture/sandbox'] },
  { id: 'prj_legacy', name: 'legacy', status: 'deactivated', myRole: null, memberCount: 1, repoCount: 0, canManage: state.admin, bound: [] },
  ...state.alsoBound ? [{ id: 'prj_also', name: state.alsoBound, status: 'active', myRole: 'writer', memberCount: 1, repoCount: 0, canManage: false, bound: ['/fixture/site'] }] : [],
].filter(project => !state.noProjects && (!state.projectScope || project.name === state.projectScope)) as DashboardProject[];

const mine = (row: Row) => row.reporter === me.id || row.assignee === me.id;
const lostNow = (state: DashState) => state.keptLost ?? state.lost;
const reportedBy = (state: DashState, machine: LostMachine) =>
  state.rows.running.filter(row => row.machine === machine.id || machine.holds?.includes(row.id));

function overview(state: DashState, url: URL): DashboardOverview {
  const profile = url.searchParams.get('profile')!;
  const lens = url.searchParams.get('lens') === 'mine' ? 'mine' : 'ops';
  const project = url.searchParams.get('project');
  const readAt = new Date().toISOString();
  const answerMe = { ...me, admin: state.admin, ...(state.projectScope ? { projectScope: state.projectScope } : {}) };
  if (state.issue) return { profile, lens, readAt, issue: state.issue, counts: { running: null, paused: null, parked: null, ready: null,
    throttled: null, capped: [] }, byProject: {}, attention: [], attentionTotal: 0 };
  const keep = (row: Row) => (!project || row.project === project) && (!state.projectScope || row.project === state.projectScope)
    && (lens === 'ops' || mine(row));
  const of = (status: DashboardStatus) => state.rows[status].filter(keep);
  const byProject: DashboardOverview['byProject'] = {};
  for (const name of projectRows(state).map(row => row.name)) {
    byProject[name] = { running: of('running').filter(row => row.project === name).length, paused: of('paused').filter(row => row.project === name).length,
      parked: of('parked').filter(row => row.project === name).length, ready: of('ready').filter(row => row.project === name).length };
  }
  const rows = state.rows.running;
  const live = of('running').filter(row => row.live);
  const attention = ([
    { ...rows[2], goal: '团队指标周报导出', reasons: ['stale'] },
    { ...state.rows.paused[0], machine: 'mac-test', reasons: ['stale', 'paused'] },
    { ...state.rows.parked[0], reasons: ['parked'] },
    ...rows.length < 14 ? [] : [{ ...rows[13]!, reasons: ['throttled'] }] satisfies AttentionRow[],
    { ...state.rows.paused[1], reasons: ['paused'] },
  ] satisfies AttentionRow[]).filter(keep);
  const stale = state.admin && !state.projectScope ? { machines: lostNow(state).map(machine => machine.id),
    items: lostNow(state).flatMap(machine => reportedBy(state, machine).map(row => row.id)) } : undefined;
  return {
    profile, lens, readAt, me: answerMe, projects: projectRows(state),
    counts: { running: of('running').length, paused: of('paused').length, parked: of('parked').length, ready: of('ready').length,
      throttled: live.filter(row => row.live?.throttled).length, capped: [] },
    ...(state.admin && !state.projectScope ? { slots: { busy: 98, max: 126, staleJobs: 28 } } : {}),
    ...(lens === 'ops' && of('ready').length ? { queueWait: { p50: 39 * 60, p95: 2 * 3600 + 34 * 60 } } : {}),
    ...(stale ? { stale } : {}), byProject, attention, attentionTotal: attention.length + (lens === 'ops' ? 7 : 0),
    ...(lens === 'mine' ? { recent: of('running').slice(0, 8) } : {}), ...state.gap,
  };
}

export const cursorOf = (from: number) => `c/${from}+=&x`;
const fromCursor = (cursor: string | null) => cursor ? Number(cursor.slice(2).split('+')[0]) : 0;

function active(state: DashState, url: URL): DashboardActive {
  const profile = url.searchParams.get('profile')!;
  const status = url.searchParams.get('status') as DashboardStatus;
  const lens = url.searchParams.get('lens') === 'mine' ? 'mine' : 'ops';
  const readAt = new Date().toISOString();
  const project = url.searchParams.get('project');
  const bundle = url.searchParams.get('bundle');
  const rows = state.rows[status].filter(row => (!project || row.project === project) && (!bundle || row.bundle === bundle)
    && (!state.projectScope || row.project === state.projectScope) && (lens === 'ops' || mine(row)));
  if (status === 'running') return { profile, status, lens, readAt, items: rows };
  const from = fromCursor(url.searchParams.get('cursor'));
  const items = rows.slice(from, from + 25);
  return { profile, status, lens, readAt, items, ...(from + 25 < rows.length ? { nextCursor: cursorOf(from + 25) } : {}) };
}

function machinesOf(state: DashState, url: URL): DashboardMachines {
  const profile = url.searchParams.get('profile')!;
  const readAt = new Date().toISOString();
  const held = (machine: string) => state.rows.running.filter(row => row.machine === machine).map(row => row.slug);
  if (!state.admin) return { profile, readAt, admin: false, holders: ['ci-1', 'gcp-a'].map(machine => ({ machine, items: held(machine).slice(0, 3) })) };
  const live = (busy: number, max: number, drain = '') => ({ live: { slots: { busy, max, pending: busy === max ? 2 : 0, tasksBusy: 0, tasksMax: 2 }, drain } });
  return { profile, readAt, admin: true, staleAfter: 300, machines: [
    { id: 'dev-1', operator: 'usr_lin', role: 'interactive', launcher: 'workstation', version: '0.3.0-dev.31', heartbeatAt: minutesAgo(0.2), heartbeatAgeSeconds: 12, stale: false, items: held('dev-1'),
      ...live(1, 4) },
    ...lostNow(state).map(machine => ({ id: machine.id, operator: 'usr_chen', role: 'interactive', launcher: 'workstation', version: '0.3.0-dev.29',
      heartbeatAt: machine.heartbeatAt, heartbeatAgeSeconds: machine.minutes * 60, stale: true, items: reportedBy(state, machine).map(row => row.slug) })),
    ...['ci-1', 'ci-2', 'gcp-a'].map((id, index) => ({ id, operator: 'usr_wang', role: 'runner', launcher: 'daemon', version: '0.3.0-dev.31', heartbeatAt: minutesAgo(0.4), heartbeatAgeSeconds: 25,
      stale: false, items: held(id), ...live(index === 0 ? 28 : 27, index === 0 ? 28 : 40, index === 2 ? 'upgrade' : '') })),
  ] };
}

function liveOfState(state: DashState, url: URL): DashboardLive {
  const profile = url.searchParams.get('profile')!;
  const lens = url.searchParams.get('lens') === 'mine' ? 'mine' : 'ops';
  const base = { profile, lens, readAt: new Date().toISOString(), machines: [], jobs: [] } as DashboardLive;
  const jobs = state.rows.running.filter(row => row.live && (lens === 'ops' || mine(row)))
    .map(row => ({ ...row.live!, wi: row.id, slug: row.slug, project: row.project, machine: row.machine! }));
  return { ...base, asOf: new Date().toISOString(), admin: state.admin, staleAfter: 120, jobs,
    machines: [...new Set(jobs.map(job => job.machine))].map(id => ({ id, ageSeconds: 10, stale: false })) };
}

const steps = (wi: string, slug: string, local: boolean) => ({ status: { wi, slug, profile: 'default', workflowStatus: 'running', currentStep: local ? 'review' : 'verify',
  declared_steps: [{ id: 'build' }, { id: local ? 'review' : 'verify' }, { id: 'merge' }],
  steps: [{ name: 'build', status: 'done' }, { name: local ? 'review' : 'verify', status: 'running' }] } });

export type DashRequest = { method: string; path: string; params: Record<string, string>; body?: unknown };

export async function routeDashboard(page: Page, state: DashState) {
  const requests: DashRequest[] = [];
  await page.route(/\/api\/dashboard(\/[a-z]+)?(\?.*)?$/, async route => {
    const request = route.request();
    const url = new URL(request.url());
    requests.push({ method: request.method(), path: url.pathname, params: Object.fromEntries(url.searchParams) });
    if (request.method() !== 'GET') return route.fulfill({ status: 405, json: { error: 'GET only' } });
    const all = [...Object.values(state.rows).flat()];
    const send = (json: unknown) => route.fulfill({ json });
    switch (url.pathname) {
      case '/api/dashboard': return send(overview(state, url));
      case '/api/dashboard/active': return send(active(state, url));
      case '/api/dashboard/machines': return send(machinesOf(state, url));
      case '/api/dashboard/agents': return send({ profile: url.searchParams.get('profile')!, readAt: new Date().toISOString(), me: me.id,
        agents: state.agents, ...(state.agentsCapped && { capped: true }) } satisfies DashboardAgents);
      case '/api/dashboard/live': return send(liveOfState(state, url));
      case '/api/dashboard/item': {
        const row = all.find(item => item.id === url.searchParams.get('wi'));
        return row ? send({ profile: 'default', readAt: new Date().toISOString(), item: { ...row, content: `「${row.goal}」的工单正文。`, ...state.jira && { jira: state.jira } } })
          : route.fulfill({ status: 404, json: { error: '此密钥不能读取这张工单。' } });
      }
      case '/api/dashboard/progress': {
        const row = all.find(item => item.id === url.searchParams.get('wi'));
        return send(row ? steps(row.id, row.slug, Boolean(row.local)) : { status: null, note: '暂无执行步骤' });
      }
      case '/api/dashboard/project': {
        const name = url.searchParams.get('project')!;
        const project = projectRows(state).find(row => row.name === name)!;
        return send({ profile: 'default', readAt: new Date().toISOString(), project,
          members: [{ id: 'usr_lin', displayName: '林', kind: 'human', role: 'maintainer', me: true }, { id: 'usr_wang', displayName: '王', kind: 'human', role: 'writer', me: false }],
          repos: [{ name: name, url: `https://git.example.test/${name}.git`, description: '主仓库' }],
          recent: all.filter(row => row.project === name).slice(0, 3) });
      }
    }
    return route.fulfill({ status: 404, json: { error: 'no such route' } });
  });
  await page.route('**/api/settings/users', async route => {
    const request = route.request();
    const body = request.method() === 'POST' ? request.postDataJSON() : undefined;
    if (body?.action !== 'machine-remove') return route.fallback();
    requests.push({ method: 'POST', path: '/api/settings/users', params: {}, body });
    if (state.removal) return route.fulfill(state.removal);
    state.keptLost = state.lost;
    state.lost = state.lost.filter(machine => machine.id !== body.machine);
    return route.fulfill({ json: { ok: true } });
  });
  return requests;
}
