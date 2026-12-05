// The host's /api/dashboard* routes for the AIHub 大盘 specs (apps/workstation/service/README.md「AIHub 大盘」, the wire
// shapes of @polyforge/shared dashboard.ts), answered from fixed data in the page's own routes; everything else is the browser
// fixture (fixture.mjs). Ten machines' worth of work: 112 running, 3 paused, 6 blocked, 37 queued on AIHub `default`;
// 只看我的 keeps what the AIHub's mine=any would (filed by or assigned to 林): 40 running, 1 paused, 1 blocked, 8 queued.
// dev.31: every running row on a reporting machine carries its live summary (ci-1, ci-2, gcp-a and this host's dev-1);
// mac-test runs dev.29 and reports none. `oldHub` is an AIHub before the live view.
import type { Page } from '@playwright/test';
import type {
  AttentionRow, DashboardActive, DashboardGap, DashboardIssue, DashboardLive, DashboardMachines, DashboardOverview, DashboardProject, DashboardStatus, Row,
  RowLive,
} from '@polyforge/shared';

export const me = { id: 'usr_lin', displayName: '林', kind: 'human' as const };
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const projects = ['polyforge', 'web', 'sandbox'];
const bundles = ['develop', 'micro', 'release'];
const machines = ['ci-1', 'ci-2', 'mac-test', 'gcp-a'];
const titles = ['设置页回归清单', '模型清单重构', '安装脚本修复超时', '发布清单修复超时', '连接状态条补测试', '周报导出回归', '价格表修复超时'];

/** This host's own job, waiting for the owner's answer: the one 本机待答 of the fixture. */
export const localRow: Row = {
  id: 'wi_286', slug: 'polyforge#286', project: 'polyforge', goal: '新 App 首期架构与最小闭环', status: 'running', bundle: 'develop', priority: 'P1',
  createdAt: minutesAgo(600), updatedAt: minutesAgo(2), reporter: 'usr_lin', assignee: 'usr_lin', machine: 'dev-1', startedAt: minutesAgo(9),
  local: { awaiting: true },
  live: { state: 'needs_input', step: 'review', round: 1, harness: 'claude', model: 'claude-opus-5-5', effort: 'high', stepStartedAt: minutesAgo(4),
    throttled: false, question: '确认首期支持平台？' },
};

/** The live summary a reporting machine sends of running row `index`: steps, harnesses and models in turn; some rate-limited, one asking. */
function liveOf(index: number): RowLive {
  const claude = index % 2 === 0;
  return { state: index === 5 ? 'needs_input' : 'running', step: ['build', 'verify', 'review'][index % 3]!, round: index % 5 === 0 ? 2 : 1,
    harness: claude ? 'claude' : 'pi', model: claude ? 'claude-opus-5-5' : 'glm-5.3', stepStartedAt: minutesAgo(3 + index % 40),
    throttled: index % 13 === 0, ...(index === 5 ? { question: '这个接口要不要兼容旧客户端？' } : {}) };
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
      ...(machines[index % 4] === 'mac-test' ? { unreported: { version: '0.3.0-dev.29' } } : { live: liveOf(index) }) });
  }
  return rows;
}
const full = (status: DashboardStatus, count: number, from: number): Row[] => Array.from({ length: count }, (_, index) => ({
  id: `wi_${status}${from + index}`, slug: `sandbox#${from + index}`, project: 'sandbox', goal: `${status === 'paused' ? '暂停的' : '受阻的'}工单 ${from + index}`,
  status, bundle: 'develop', createdAt: minutesAgo(900), updatedAt: minutesAgo(30), reporter: index === 0 ? 'usr_lin' : 'usr_wang',
  assignee: 'usr_zhou', machine: 'ci-2', startedAt: minutesAgo(120 + index),
}));
const queued = (): Row[] => Array.from({ length: 37 }, (_, index) => ({
  id: `wi_q${500 + index}`, slug: `web#${500 + index}`, project: 'web', goal: `等待认领的工单 ${500 + index}`, status: 'queued',
  bundle: bundles[index % 3], createdAt: minutesAgo(200 + index), updatedAt: minutesAgo(10 + index * 4), reporter: index % 5 === 0 ? 'usr_lin' : 'usr_wang',
  ...(index === 0 ? { waitingFor: [{ slug: 'web#499', status: 'running' }] } : {}),
  ...(index === 1 ? { landingLock: { state: 'waiting', positions: [{ repo: 'web', branch: 'main', position: 2 }] } } : {}),
}));

/**
 * Running rows whose current step started at a known moment relative to `at` (ms): over 60 minutes, exactly 60, the
 * heartbeat's live face past 60 (FLEET), and one whose step start is unknown though its session runs for 5 hours.
 */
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

export type DashState = {
  admin: boolean;
  projectScope?: string;
  /** The overview's whole-read failure. */
  issue?: DashboardIssue;
  /** A part of the overview that could not be read. */
  gap?: DashboardGap;
  /** The key reads no project (a member of none). */
  noProjects?: boolean;
  /** An AIHub before the live view (dev.31): no live summaries, the live parts unsupported. */
  oldHub?: boolean;
  rows: Record<DashboardStatus, Row[]>;
};

export function dashState(options: Partial<DashState> = {}): DashState {
  return { admin: true, rows: { running: running(), paused: full('paused', 3, 700), blocked: full('blocked', 6, 420), queued: queued() }, ...options };
}

const projectRows = (state: DashState): DashboardProject[] => [
  { id: 'prj_polyforge', name: 'polyforge', status: 'active', description: '主仓库', myRole: 'maintainer', memberCount: 3, repoCount: 2, canManage: true,
    bound: ['/fixture/work'] },
  { id: 'prj_web', name: 'web', status: 'active', myRole: 'writer', memberCount: 4, repoCount: 1, canManage: false, bound: [] },
  { id: 'prj_sandbox', name: 'sandbox', status: 'active', myRole: state.admin ? null : 'viewer', memberCount: 2, repoCount: 0, canManage: state.admin,
    bound: ['/fixture/sandbox'] },
  { id: 'prj_legacy', name: 'legacy', status: 'deactivated', myRole: null, memberCount: 1, repoCount: 0, canManage: state.admin, bound: [] },
].filter(project => !state.noProjects && (!state.projectScope || project.name === state.projectScope)) as DashboardProject[];

/** The AIHub's mine=any for 林: filed by or assigned to me (a claim assigns the machine's operator, so my machines' too). */
const mine = (row: Row) => row.reporter === me.id || row.assignee === me.id;
const staleMachines = ['mac-test'];

function overview(state: DashState, url: URL): DashboardOverview {
  const profile = url.searchParams.get('profile')!;
  const lens = url.searchParams.get('lens') === 'mine' ? 'mine' : 'ops';
  const project = url.searchParams.get('project');
  const readAt = new Date().toISOString();
  const answerMe = { ...me, admin: state.admin, ...(state.projectScope ? { projectScope: state.projectScope } : {}) };
  if (state.issue) return { profile, lens, readAt, issue: state.issue, counts: { running: null, paused: null, blocked: null, queued: null, awaitingLocal: null,
    awaitingElsewhere: null, throttled: null, capped: [] }, byProject: {}, attention: [], attentionTotal: 0 };
  const keep = (row: Row) => (!project || row.project === project) && (!state.projectScope || row.project === state.projectScope)
    && (lens === 'ops' || mine(row));
  const of = (status: DashboardStatus) => state.rows[status].filter(keep);
  const byProject: DashboardOverview['byProject'] = {};
  for (const name of projectRows(state).map(row => row.name)) {
    byProject[name] = { running: of('running').filter(row => row.project === name).length, paused: of('paused').filter(row => row.project === name).length,
      blocked: of('blocked').filter(row => row.project === name).length, queued: of('queued').filter(row => row.project === name).length };
  }
  const rows = state.rows.running;
  const live = state.oldHub ? [] : of('running').filter(row => row.live);
  const attention = ([
    { ...localRow, reasons: ['awaiting'] },
    { ...rows[2], goal: '团队指标周报导出', reasons: ['stale'] },
    { ...state.rows.paused[0], machine: 'mac-test', reasons: ['stale', 'paused'] },
    { ...state.rows.blocked[0], reasons: ['blocked'] },
    ...state.oldHub || rows.length < 14 ? [] : [{ ...rows[13]!, reasons: ['throttled'] }, { ...rows[5]!, reasons: ['awaitingElsewhere'] }] satisfies AttentionRow[],
    { ...state.rows.paused[1], reasons: ['paused'] },
  ] satisfies AttentionRow[]).filter(keep).map((row): AttentionRow => state.oldHub ? { ...row, live: undefined } : row);
  const stale = state.admin && !state.projectScope ? { machines: staleMachines,
    items: rows.filter(row => staleMachines.includes(row.machine ?? '')).map(row => row.id) } : undefined;
  return {
    profile, lens, readAt, me: answerMe, projects: projectRows(state),
    counts: { running: of('running').length, paused: of('paused').length, blocked: of('blocked').length, queued: of('queued').length,
      awaitingLocal: 1, awaitingElsewhere: state.oldHub ? null : live.filter(row => row.live?.question && !row.local).length,
      throttled: state.oldHub ? null : live.filter(row => row.live?.throttled).length, capped: [] },
    ...(state.oldHub ? { live: 'unsupported' as const } : state.admin && !state.projectScope ? { slots: { busy: 98, max: 126, staleJobs: 28 } } : {}),
    ...(lens === 'ops' && of('queued').length ? { queueWait: { p50: 39 * 60, p95: 2 * 3600 + 34 * 60 } } : {}),
    ...(stale ? { stale } : {}), byProject, attention, attentionTotal: attention.length + (lens === 'ops' ? 7 : 0),
    ...(lens === 'mine' ? { recent: of('running').slice(0, 8) } : {}), ...state.gap,
  };
}

/** A page's cursor: deliberately full of characters a URL must escape, so passing it back unchanged is visible. */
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
  // dev.31: running is every running work item at once, with its live summary (none on an AIHub before the view)
  if (status === 'running') return { profile, status, lens, readAt, items: state.oldHub ? rows.map(({ live: _l, unreported: _u, ...row }) => row) : rows,
    ...(state.oldHub ? { live: 'unsupported' as const } : {}) };
  const from = fromCursor(url.searchParams.get('cursor'));
  const items = rows.slice(from, from + 25);
  return { profile, status, lens, readAt, items, ...(from + 25 < rows.length ? { nextCursor: cursorOf(from + 25) } : {}) };
}

function machinesOf(state: DashState, url: URL): DashboardMachines {
  const profile = url.searchParams.get('profile')!;
  const readAt = new Date().toISOString();
  const held = (machine: string) => state.rows.running.filter(row => row.machine === machine).map(row => row.slug);
  if (!state.admin) return { profile, readAt, admin: false, holders: ['ci-1', 'gcp-a'].map(machine => ({ machine, items: held(machine).slice(0, 3) })) };
  const live = (busy: number, max: number, drain = '') => state.oldHub ? {} : { live: { slots: { busy, max, pending: busy === max ? 2 : 0, tasksBusy: 0, tasksMax: 2 }, drain } };
  return { profile, readAt, admin: true, staleAfter: 300, ...(state.oldHub ? { live: 'unsupported' as const } : {}), machines: [
    { id: 'dev-1', operator: 'usr_lin', role: 'interactive', launcher: 'workstation', version: '0.3.0-dev.31', heartbeatAgeSeconds: 12, stale: false, items: held('dev-1'),
      ...live(1, 4) },
    { id: 'mac-test', operator: 'usr_chen', role: 'interactive', launcher: 'workstation', version: '0.3.0-dev.29', heartbeatAgeSeconds: 18 * 60, stale: true, items: held('mac-test') },
    ...['ci-1', 'ci-2', 'gcp-a'].map((id, index) => ({ id, operator: 'usr_wang', role: 'runner', launcher: 'daemon', version: '0.3.0-dev.31', heartbeatAgeSeconds: 25,
      stale: false, items: held(id), ...live(index === 0 ? 28 : 27, index === 0 ? 28 : 40, index === 2 ? 'upgrade' : '') })),
  ] };
}

/** GET /api/dashboard/live: the running rows' live summaries, and (an admin) the reporting machines. */
function liveOfState(state: DashState, url: URL): DashboardLive {
  const profile = url.searchParams.get('profile')!;
  const lens = url.searchParams.get('lens') === 'mine' ? 'mine' : 'ops';
  const base = { profile, lens, readAt: new Date().toISOString(), machines: [], jobs: [] } as DashboardLive;
  if (state.oldHub) return { ...base, unsupported: true };
  const jobs = state.rows.running.filter(row => row.live && (lens === 'ops' || mine(row)))
    .map(row => ({ ...row.live!, wi: row.id, slug: row.slug, project: row.project, machine: row.machine! }));
  return { ...base, asOf: new Date().toISOString(), admin: state.admin, staleAfter: 120, jobs,
    machines: [...new Set(jobs.map(job => job.machine))].map(id => ({ id, ageSeconds: 10, stale: false })) };
}

const steps = (wi: string, slug: string, local: boolean) => ({ status: { wi, slug, profile: 'default', workflowStatus: 'running', currentStep: local ? 'review' : 'verify',
  declared_steps: [{ id: 'build' }, { id: local ? 'review' : 'verify' }, { id: 'merge' }],
  steps: [{ name: 'build', status: 'done' }, { name: local ? 'review' : 'verify', status: local ? 'needs_input' : 'running' }],
  ...(local ? { pendingQuestion: { id: 'q_1', step: 'review', question: '确认首期支持平台？', askedAt: minutesAgo(3) } } : {}) } });

export type DashRequest = { method: string; path: string; params: Record<string, string> };

/** Answers /api/dashboard* from `state` (change it to change the next answer); `requests` lists every call in order. */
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
      case '/api/dashboard/live': return send(liveOfState(state, url));
      case '/api/dashboard/item': {
        const row = all.find(item => item.id === url.searchParams.get('wi'));
        return row ? send({ profile: 'default', readAt: new Date().toISOString(), item: { ...row, content: `「${row.goal}」的工单正文。` } })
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
  return requests;
}
