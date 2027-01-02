// carries: packages/ui/src/kit/library/*, packages/ui/src/workitem/WorkItemsView.tsx, packages/ui/src/workitem/find/index.ts, packages/ui/src/kit/session-opening.*, packages/ui/src/workitem/WorkDetails.tsx, packages/ui/src/kit/CommentThread.tsx, packages/ui/src/kit/comment-thread.css, packages/ui/src/kit/feedback/context.ts, packages/ui/src/workitem/work-items-view.css, packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/RunFlyout.tsx, packages/ui/src/execution/jobs-pane.css, packages/ui/src/memory/MemoryView.tsx, packages/ui/src/memory/memory-view.css, packages/ui/src/kit/ScopePicker.tsx, packages/ui/src/kit/scope-picker.css, packages/ui/src/kit/ReadFailure.tsx, packages/ui/src/kit/read-failure.css, packages/ui/src/kit/markdown-list-continuation.ts, packages/ui/src/kit/mobile-shell.ts, packages/ui/src/workitem/WorkItemParts.tsx, packages/ui/src/execution/**
import { expect, test } from '@playwright/test';
import { conversation, stepCell, stepFlyout } from './run-world.ts';
import type { Locator, Page } from '@playwright/test';
import { bare, button, expectFinger, iconButton, ink } from './finger-target.ts';
import { expectSettingsPage, goToSettings } from './settings-nav.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { signIn } from './page-fixture.ts';
import { pickScope, scopeButton, scopeChoices, scopeGroup, scopeMenu } from './scope-picker.ts';
import { viteHarness } from './vite-harness.ts';

type ListRow = { id: string; slug: string; project: string; goal: string; status: string; profile: string; bundle_name?: string;
  currentStep?: string; readonly updatedAt?: string; displayStatus?: string; displayReason?: string;
  childCount?: number; jira?: { key: string; url: string; error: string };
  brief?: { what: string; why: string; after: string }; review?: { verdict: string; text: string } };
type ThreadComment = { id: string; author: string; body: string; createdAt: string; aiDrafted?: true; replyTo?: string };
const items: ListRow[] = [
  { id: 'wi_286', slug: 'polyforge#286', project: 'polyforge', goal: '新 App 首期架构与最小闭环', status: 'running', profile: 'public', bundle_name: 'develop',
    currentStep: 'review', get updatedAt() { return new Date(Date.now() - 120_000).toISOString(); } },
  { id: 'wi_280', slug: 'polyforge#280', project: 'polyforge', goal: '自动应用步骤能力档', status: 'running', profile: 'public', bundle_name: 'epic', childCount: 4 },
  { id: 'wi_285', slug: 'sandbox#285', project: 'sandbox', goal: '干净环境部署验证', status: 'done', profile: 'lab', bundle_name: 'release' },
  { id: 'wi_284', slug: 'sandbox#284', project: 'sandbox', goal: '核对附件交付', status: 'draft', profile: 'lab' },
];
const tasks = [
  { id: 'task_0000000000002d81', project: 'polyforge', goal: '分析会话工作台的导航', status: 'running', profile: 'public' },
  { id: 'task_000000000000782b', project: 'polyforge', goal: '核对 #286 的实施范围', status: 'completed', profile: 'public', summary: '正在核对实施范围。' },
  { id: 'task_0000000000009e13', project: 'sandbox', goal: '收集首次启动的验收日志', status: 'completed', profile: 'lab', summary: '已整理首次启动的检查结果。',
    model: 'pi:polyforge-4d6e27dc-0b1c-4a7e-9a55-2f1d0c9e8b7a/glm-5.3:high', wallMs: 69_000 },
];
const report = '已核对 Client App 与 AIHub 的边界，实施范围已整理回 #286 的分析。';
const at = '2026-11-29T09:39:00Z';
const checkReason = '已经做完，等你核对；核对通过后关票';
const passed = { verdict: 'pass', text: '结论：通过\n\n审查方式：子代理\n\n- 改动范围和验收对得上。' };
const longBody = `# 实施范围\n${'逐项核对服务边界和验收范围。\n'.repeat(60)}\n工单正文末尾。`;
const workflow = ['build', 'review', 'sync', 'verification', 'publish', 'merge'].map(id => ({ id }));
const runHeader = { format: 1, lane: 'develop', summary: '开发', steps: workflow.map(({ id }) => ({ id,
  run: id === 'publish' ? 'tool:publish' : id === 'merge' ? 'tool:merge' : id === 'sync' ? 'tool:sync' : 'session',
  ...(['build', 'review', 'verification'].includes(id) ? { budget: '60m' } : {}) })) };
const catalogs = {
  pi: [{ id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', provider: 'gateway', reasoning: true, efforts: ['off', 'low', 'medium', 'high'] },
    { id: 'plain-chat', name: 'Plain Chat', provider: 'gateway', reasoning: false, efforts: ['off'] }],
  claude: [{ id: 'claude-sonnet-5', name: 'Claude Sonnet 5', efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'claude-haiku-5', name: 'Claude Haiku 5', efforts: [] }, { id: 'sonnet[1m]', name: 'Sonnet 1M', efforts: ['high'] }],
  antigravity: [{ id: 'gemini-4-neon-low', name: 'Gemini 4 Neon Low', efforts: [] }],
};
const memories = [
  { id: 'review', title: '首期平台评审', project: 'polyforge', type: '设计笔记', updatedAt: new Date().toISOString(), text: '本轮评审记录。' },
  { id: 'identity #2', title: '连接名称和标识分开', project: 'polyforge', type: '交互约定', updatedAt: new Date(Date.now() - 86_400_000).toISOString(),
    text: '连接的显示名称可以修改。原有模型引用仍用稳定标识。会话设置与工作机任务认证分别标明作用范围。' },
  { id: 'checklist', title: '干净环境验收清单', project: 'sandbox', type: '验收笔记', updatedAt: new Date(Date.now() - 86_400_000).toISOString(), text: '检查首次启动的状态。' },
];
const home = '/workspace/polyforge';
const index = {
  root: '/workspace', hostRoot: null, unregistered: [], cells: [],
  workspaces: [
    { path: home, name: 'polyforge', bindings: [{ profile: 'public', projects: ['polyforge'] }, { profile: 'lab', projects: ['sandbox'] }] },
    { path: '/workspace/web', name: 'web', bindings: [{ profile: 'public', projects: ['web'] }] },
  ],
};
const scoped = (values: Record<string, string> = {}) => `?${new URLSearchParams({ workspace: home, ...values })}`;
const reviewTranscript = [
  { seq: 1, spawn: 2, at: '2026-11-29T09:30:00Z', role: 'user', kind: 'text', text: '# 审查 polyforge#286', truncated: true, full_chars: 9120 },
  { seq: 2, spawn: 2, at: '2026-11-29T09:30:05Z', role: 'assistant', kind: 'thinking', text: '先核对构建交接。' },
  { seq: 3, spawn: 2, at: '2026-11-29T09:30:06Z', role: 'assistant', kind: 'tool_call', tool: 'bash', tool_call_id: 'call_1',
    input: '{"command":"go test ./..."}' },
  { seq: 4, spawn: 2, at: '2026-11-29T09:30:40Z', role: 'tool', kind: 'tool_result', tool: 'bash', tool_call_id: 'call_1', text: '--- FAIL: TestX', is_error: true },
  { seq: 5, spawn: 2, at: '2026-11-29T09:31:00Z', role: 'assistant', kind: 'text', text: '测试失败，需要确认首期支持平台。' },
];

let vite: Awaited<ReturnType<typeof viteHarness>>;
let url: string;
test.use({ viewport: { width: 1440, height: 980 } });
test.beforeAll(async ({}, testInfo) => {
  vite = await viteHarness('test/work-items-fixture.tsx', join(testInfo.project.outputDir, 'work-vite-cache'));
  url = `${vite.origin}/test/work-items-fixture.html`;
});
test.afterAll(async () => { await vite?.close(); });

const terminalDisplay = ['done', 'canceled', 'failed'];
const displayOf = (row: ListRow) => row.displayStatus ?? (row.status === 'needs_owner' ? 'awaiting_analysis' : row.status);
const inView = (view: string, row: ListRow) => {
  const status = displayOf(row);
  return view === 'all' || (view === 'active' ? !terminalDisplay.includes(status) : view.split(',').includes(status));
};
const longProject = 'polyforge-client-desktop-and-workstation-shell';
const longGoal = '把工作站客户端的工单页、记忆页与右侧运行工单栏统一到同一套筛选条与列表布局，并核对窄屏、深色主题和读屏的表现，' +
  '确认长标题在列表行里最多显示两行，其余以省略号收尾，完整标题仍可在悬停提示中读到';
const longRow: ListRow = { id: 'wi_77', slug: `${longProject}#77`, project: longProject, goal: longGoal, status: 'ready', profile: 'public',
  bundle_name: 'develop' };
const longIndex = { ...index, workspaces: [{ ...index.workspaces[0], bindings: [...index.workspaces[0].bindings,
  { profile: 'public', projects: [longProject] }] }, index.workspaces[1]] };
const extraRows = (count: number): ListRow[] => Array.from({ length: count }, (_, index) => ({
  id: `wi_${1000 - index}`, slug: `polyforge#${1000 - index}`, project: 'polyforge', goal: `批量工单 ${1000 - index}`, status: 'ready', profile: 'public',
  bundle_name: 'develop',
}));

async function mock(page: Page, options: {
  failList?: boolean; tasksUnavailable?: boolean; partialList?: boolean;
  more?: number; pageSize?: number; failPage?: number;
  job?: boolean; unbound?: boolean; longDetail?: boolean;
  long?: boolean;
  overrideRefusal?: string; create?: 'ok' | 'refused' | 'unknown' | 'garbled'; refuseRegister?: boolean; pane?: boolean; currentStep?: string;
  createGates?: Promise<void>[];
  projectSettings?: Record<string, Record<string, unknown>>;
  settingsError?: Record<string, string>;
  settingsGates?: Record<string, Promise<void>>;
  workflowsFail?: boolean;
  noLanes?: boolean;
  customizedDevelop?: boolean;
  sharedLane?: boolean;
  team?: { aboutWi: string; text: string }; transcript?: 'ready' | 'running' | 'not-found' | 'unrounded' | 'starting';
  prep?: 'human' | 'ai' | 'butler-claim';
  prepStatus?: 'draft' | 'ready'; review?: { verdict: string; text: string } | null; noLane?: boolean;
  noBrief?: boolean; longBrief?: boolean;
  prepRefusals?: { status?: number; error: string; stage?: 'before_ready' | 'after_ready';
    left?: string }[];
  prepGate?: Promise<void>;
  queuedReason?: string;
  parkedBlocker?: boolean;
  legacyRelease?: boolean;
  bodies?: Record<string, string>;
  comments?: Record<string, unknown[]>;
  thread?: Record<string, ThreadComment[]>;
  commentAnswers?: { status: number; body: unknown }[];
  commentGate?: Promise<void>;
  notes?: Record<string, unknown[] | string>;
  ownerAsk?: boolean;
  ticketButler?: boolean;
  elsewhere?: boolean;
  displayStatuses?: boolean;
  stepAccess?: Record<string, { network?: string }>;
} = {}) {
  const header = options.stepAccess
    ? { ...runHeader, steps: runHeader.steps.map(step => options.stepAccess?.[step.id] ? { ...step, access: options.stepAccess[step.id] } : step) }
    : runHeader;
  const watches = new Map<string, unknown>();
  const requests: string[] = [];
  const overrides: unknown[] = [];
  const queue = [...items, ...(options.elsewhere ? [{ id: 'wi_9', slug: 'web#9', project: 'web', goal: '官网改版', status: 'draft', profile: 'public' }] : []),
    ...(options.long ? [longRow] : []), ...extraRows(options.more ?? 0),
    ...(options.prep ? [{ id: 'wi_291', slug: 'polyforge#291', project: 'polyforge', profile: 'public', status: 'needs_owner', goal: '默认关闭遥测',
      updatedAt: at, ...(options.prepStatus ? { status: options.prepStatus } : {}),
      ...(options.noBrief ? {} : { brief: { what: options.longBrief ? `${'先把涉及的每个仓库拉到最新再读代码，'.repeat(4)}https://example.com/${'a'.repeat(80)}` : '关闭遥测上报', why: '现在默认打开', after: '不再上报使用数据' } }),
      ...(options.review === null ? {} : { review: options.review ?? passed }),
      ...(options.noLane ? {} : { bundle_name: 'develop' }), source: options.prep === 'butler-claim' ? 'butler' : options.prep,
      ...(options.prep === 'ai' ? { approval: true } : {}) }] : []),
    ...(options.legacyRelease ? [
      { id: 'wi_293', slug: 'polyforge#293', project: 'polyforge', profile: 'public', status: 'draft', goal: '旧版本工单草稿', updatedAt: at },
      { id: 'wi_294', slug: 'polyforge#294', project: 'polyforge', profile: 'public', status: 'needs_owner', goal: '旧版本工单等你确认', updatedAt: at },
      { id: 'wi_295', slug: 'polyforge#295', project: 'polyforge', profile: 'public', status: 'done', goal: '旧版本工单已结束', updatedAt: at },
    ] : []),
    ...(options.parkedBlocker ? [{ id: 'wi_292', slug: 'polyforge#292', project: 'polyforge', profile: 'public', status: 'ready', goal: '接着做发布说明',
      bundle_name: 'develop', updatedAt: at, blockerParked: ['polyforge#290'] }] : []),
    ...(options.displayStatuses ? [
      { id: 'wi_301', slug: 'polyforge#301', project: 'polyforge', profile: 'public', status: 'paused', displayStatus: 'awaiting_answer', goal: '等你回答的票', bundle_name: 'develop' },
      { id: 'wi_302', slug: 'polyforge#302', project: 'polyforge', profile: 'public', status: 'paused', displayStatus: 'paused', goal: '手动暂停的票', bundle_name: 'develop' },
      { id: 'wi_303', slug: 'polyforge#303', project: 'polyforge', profile: 'public', status: 'running', displayStatus: 'wrapping', goal: '收尾中的票', bundle_name: 'develop' },
      { id: 'wi_304', slug: 'polyforge#304', project: 'polyforge', profile: 'public', status: 'wrapping', displayStatus: 'running', goal: '收尾中仍运行的票', bundle_name: 'develop' },
      { id: 'wi_305', slug: 'polyforge#305', project: 'polyforge', profile: 'public', status: 'ready', displayStatus: 'awaiting_check', displayReason: checkReason, goal: '做完等核对的票' },
      { id: 'wi_306', slug: 'polyforge#306', project: 'polyforge', profile: 'public', status: 'needs_owner', displayStatus: 'awaiting_analysis', goal: '等你确认的票', bundle_name: 'develop' },
      { id: 'wi_308', slug: 'polyforge#308', project: 'polyforge', profile: 'public', status: 'ready', displayStatus: 'queued', goal: '排队中的票', bundle_name: 'develop' },
      { id: 'wi_309', slug: 'polyforge#309', project: 'polyforge', profile: 'public', status: 'ready', displayStatus: 'ready', goal: '就绪的票', bundle_name: 'develop' },
      { id: 'wi_310', slug: 'polyforge#310', project: 'polyforge', profile: 'public', status: 'parked', displayStatus: 'parked', goal: '出错搁置的票', bundle_name: 'develop' },
      { id: 'wi_311', slug: 'polyforge#311', project: 'polyforge', profile: 'public', status: 'draft', displayStatus: 'draft', goal: '草稿的票', bundle_name: 'develop' },
      { id: 'wi_312', slug: 'polyforge#312', project: 'polyforge', profile: 'public', status: 'done', displayStatus: 'done', goal: '完成的票', bundle_name: 'develop' },
      { id: 'wi_313', slug: 'polyforge#313', project: 'polyforge', profile: 'public', status: 'canceled', displayStatus: 'canceled', goal: '取消的票', bundle_name: 'develop' },
      { id: 'wi_314', slug: 'polyforge#314', project: 'polyforge', profile: 'public', status: 'failed', displayStatus: 'failed', goal: '失败的票', bundle_name: 'develop' },
    ] : [])];
  const preps: unknown[] = [];
  const said: unknown[] = [];
  const acks: unknown[] = [];
  const restarts: unknown[] = [];
  let inbox = options.ownerAsk ? [{ id: 'q1', at, hub: 'public', project: 'polyforge', from: 'butler:public/polyforge',
    text: '发布前要跑冒烟测试吗？', body: '步骤搁置并留言：请确认是否跑冒烟测试。', ref: { wi: 'wi_286', step: 'review' }, read: false,
    options: [{ id: 'yes', label: '跑一遍', recommended: true }, { id: 'no', label: '直接发布' }] }] : [];
  const workspaces = options.long ? longIndex : index;
  const pageSize = options.pageSize ?? 50;
  let failPage = options.failPage;
  let pageGate: Promise<void> | undefined;
  const created: unknown[] = [];
  const transcripts: string[] = [];
  const timeline = [...reviewTranscript];
  const transcriptMode = options.transcript ?? 'ready';
  let transcriptRunning = transcriptMode === 'running';
  let syncStarted = false;
  const dispatch = new Map(workflow.map(({ id }) => [id, {
    id, skippable: id === 'merge', canOverrideModels: id !== 'build', ...(id === 'build' ? { status: 'done', modelOverrideReason: 'build 已完成且不会再次派发' } : {}),
    ...(id === 'review' ? { status: 'in_progress', effective: ['claude:claude-opus-5-5:high'], source: 'pf submit --models' } : {}),
  } as Record<string, unknown>]));
  let failList = options.failList;
  let overrideGate: Promise<void> | undefined;
  const inScope = (params: URLSearchParams, row: { profile?: string; project: string }) => {
    const workspace = params.get('workspace');
    const bindings = workspaces.workspaces.filter(item => !workspace || item.path === workspace).flatMap(item => item.bindings);
    return bindings.some(({ profile, projects }) => profile === row.profile && projects.includes(row.project)) &&
      (!params.get('profile') || params.get('profile') === row.profile) && (!params.get('project') || params.get('project') === row.project);
  };
  await page.route('**/api/**', async route => {
    const request = route.request();
    const { pathname, search, searchParams } = new URL(request.url());
    const send = (json: unknown, status = 200) => route.fulfill({ json, status });
    if (pathname === '/api/workspaces') return send(options.unbound
      ? { ...index, workspaces: [{ path: home, name: 'polyforge', bindings: [] }] } : workspaces);
    if (pathname === '/api/client-state') return send({ state: {} });
    if (pathname === '/api/polyforge/transcript') transcripts.push(search);
    else requests.push(`${request.method()} ${pathname}${search}`);
    if (pathname === '/api/polyforge/override' && request.method() === 'POST') {
      const input = request.postDataJSON();
      overrides.push(input);
      if (options.overrideRefusal) return send({ ok: false, outcome: 'refused', error: options.overrideRefusal }, 409);
      const row = { ...dispatch.get(input.step)! };
      if (input.action === 'skip' || input.action === 'unskip') row.skip = input.action === 'skip';
      if (input.action === 'models') row.models = input.models.map(({ harness, model, effort }: Record<string, string>) =>
        [harness, model, effort].filter(Boolean).join(':'));
      if (input.action === 'clear-models') delete row.models;
      if (row.models) row.effective = row.models;
      dispatch.set(input.step, row);
      return send({ ok: true, result: { changed: true, posture: 'running', published: true, step: row } });
    }
    if (pathname === '/api/polyforge/prep' && request.method() === 'POST') {
      const input = request.postDataJSON();
      preps.push(input);
      await options.prepGate;
      const row = queue.find(item => item.id === input.wi);
      const refusal = options.prepRefusals?.shift();
      if (refusal) {
        if (row && refusal.stage === 'after_ready') row.status = 'ready';
        if (row && refusal.left) row.status = refusal.left;
        return send({ ok: false, outcome: 'refused', error: refusal.error, ...(refusal.stage ? { stage: refusal.stage } : {}) }, refusal.status ?? 409);
      }
      if (input.action === 'close') {
        if (row) Object.assign(row, { status: 'done', displayStatus: 'done', displayReason: undefined });
        return send({ ok: true, action: 'close' });
      }
      if (row) Object.assign(row, { status: 'ready', displayStatus: options.queuedReason ? 'queued' : 'running' });
      return send({ ok: true, action: 'submit',
        ...(options.queuedReason ? { state: 'queued', queuedReason: options.queuedReason } : { state: 'claimed' }) });
    }
    if (pathname === '/api/polyforge/work-items' && request.method() === 'POST') {
      const input = request.postDataJSON();
      created.push(input);
      await options.createGates?.shift();
      if (options.create === 'refused' && (input.bundle === 'nope' || (options.refuseRegister && !input.bundle))) {
        return send({ ok: false, outcome: 'refused', error: input.bundle === 'nope'
          ? 'CORE-400: bundle "nope" is not a lane of project polyforge' : '项目暂不接受登记票。' }, 409);
      }
      const item = { id: 'wi_287', slug: `${input.project}#287`, project: input.project, profile: input.profile, status: 'draft',
        displayStatus: 'draft', goal: input.goal, bundle_name: input.bundle };
      queue.unshift(item);
      if (options.create === 'unknown') return send({ ok: false, outcome: 'unknown', error: '无法确认工单是否已创建，请刷新核对，勿重复提交。' }, 502);
      if (options.create === 'garbled') return send({ ok: true });
      return send({ ok: true, item });
    }
    const commented = /^\/api\/polyforge\/work-items\/(\w+)\/comments$/.exec(pathname);
    if (commented && request.method() === 'POST') {
      const input = request.postDataJSON();
      said.push({ wi: commented[1], ...input });
      await options.commentGate;
      const answer = options.commentAnswers?.shift();
      if (answer) return send(answer.body, answer.status);
      const comment = { id: `tc_new_${said.length}`, author: '林晓', body: input.body, createdAt: at, ...(input.replyTo ? { replyTo: input.replyTo } : {}) };
      ((options.thread ??= {})[commented[1]!] ??= []).push(comment);
      return send({ ok: true, comment });
    }
    if (pathname === '/api/inbox/ack' && request.method() === 'POST') {
      const input = request.postDataJSON();
      acks.push(input);
      inbox = inbox.map(item => item.id === input.id ? { ...item, read: true } : item);
      return send({ ok: true });
    }
    if (pathname === '/api/butler/public/polyforge/restart' && request.method() === 'POST') {
      const input = request.postDataJSON();
      restarts.push(input);
      return send({ row: { cell: 'public', project: 'polyforge', state: 'starting', generation: 2, pending: [], cwd: home } });
    }
    if (request.method() !== 'GET') return route.fulfill({ status: 405 });
    const settingsMatch = /^\/api\/projects\/([^/]+)\/([^/]+)\/settings$/.exec(pathname);
    if (settingsMatch) {
      const key = `${decodeURIComponent(settingsMatch[1])}.${decodeURIComponent(settingsMatch[2])}`;
      await options.settingsGates?.[key];
      if (options.settingsError?.[key]) return send({ error: options.settingsError[key] }, 503);
      return send({ settings: options.projectSettings?.[key] ?? {}, settings_rev: '1' });
    }
    if (pathname === '/api/settings') return send({ harnessCatalogs: catalogs });
    if (pathname === '/api/lanes') {
      if (options.workflowsFail) return send({ error: 'pf 不可用。' }, 503);
      return send({ lanes: options.noLanes ? [] : [
        ...(options.customizedDevelop
          ? [{ name: 'develop', source: 'workspace', version: 0, builtin: false, customized: true }]
          : [{ name: 'develop', source: 'factory', version: 1, builtin: true }]),
        ...['epic', 'integrate', 'release'].map(name => ({ name, source: 'factory', version: 1, builtin: true })),
        ...(options.sharedLane ? [{
          name: 'shared-review',
          source: 'workspace',
          version: 0,
          builtin: false,
          versionLabel: 'AIHub 20261230.1',
          origin: { hub: 'team', user: 'usr_xiaoman', item: 'shared-review', by: '小满', version: '20261230.1', at: '2026-12-30T10:00:00Z', hash: 'h1' },
        }] : []),
        ...['docs-review', 'nope'].map(name => ({ name, source: 'workspace', version: 1, builtin: false })),
        { name: 'not-installed', source: 'registry', version: 1 },
      ] });
    }
    if (options.team && pathname === '/api/team-messages') return send({ owner: 'me', contacts: [{ id: 'zhou', name: '周遥' }],
      projects: [{ name: 'polyforge', members: ['zhou'] }], conversations: [{ id: 'conv-zhou', kind: 'direct', peer: 'zhou', name: '周遥', unread: 0 }] });
    if (options.team && pathname === '/api/team-messages/conv-zhou') return send({ unread: 0, messages: [
      { id: 'team-1', text: options.team.text, createdAt: at, mine: false, aboutWi: options.team.aboutWi }] });
    if (pathname === '/api/polyforge/override') {
      await overrideGate;
      if (searchParams.get('wi') !== 'wi_286') return send({ ok: false, error: `DAEMON-404: ${searchParams.get('wi')} is not running on this daemon` }, 409);
      return send({ view: { wi: 'wi_286', posture: 'running', steps: [...dispatch.values()] } });
    }
    if (pathname === '/api/polyforge/transcript') {
      if (searchParams.get('profile') !== 'public' || (searchParams.has('workspace') && searchParams.get('workspace') !== home)) return send({}, 403);
      if (transcriptMode === 'not-found') return send({ transcript: null, unavailable: '此主机无此工单的步骤记录' });
      const spawn = searchParams.get('spawn');
      if ((spawn && (searchParams.has('step') || searchParams.has('round'))) || searchParams.get('round') === '0') return send({ error: 'bad selection' }, 400);
      const step = searchParams.get('step') ?? 'review';
      const after = Number(searchParams.get('after') ?? 0);
      const unrounded = transcriptMode === 'unrounded';
      const entries = spawn === '2' ? [{ seq: 1, spawn: 2, role: 'assistant', kind: 'text', text: '旧派发的记录。' }]
        : step === 'review' ? timeline : step === 'build' ? [{ seq: 1, spawn: 1, role: 'assistant', kind: 'text', text: '构建完成。' }]
          : step === 'sync' && syncStarted ? [{ seq: 1, spawn: 3, role: 'assistant', kind: 'text', text: '同步开始。' }] : [];
      const page = entries.filter(entry => entry.seq > after).slice(0, 3);
      const reviewSpawn = unrounded ? 4 : 2;
      return send({ transcript: {
        work_item: searchParams.get('wi'),
        dispatches: [{ spawn: 1, step: 'build', round: 1, harness: 'pi', started_at: '2026-11-29T09:00:00Z' },
          ...(unrounded ? [{ spawn: 2, step: 'review', harness: 'claude', started_at: '2026-11-29T09:10:00Z' }] : []),
          { spawn: reviewSpawn, step: 'review', round: 1, harness: 'claude', started_at: '2026-11-29T09:30:00Z', ...(transcriptRunning ? { running: true } : {}) },
          ...(syncStarted ? [{ spawn: 3, step: 'sync', round: 1, harness: 'pi', running: true }] : [])],
        selection: spawn ? { spawn: Number(spawn), spawns: [Number(spawn)] } : { step, round: 1,
          spawns: step === 'review' ? [reviewSpawn] : step === 'build' ? [1] : step === 'sync' && syncStarted ? [3] : [] },
        entries: page, total: entries.length, after, next_after: page.at(-1)?.seq ?? after, more: entries.some(entry => entry.seq > (page.at(-1)?.seq ?? after)),
      } });
    }
    if (pathname === '/api/web-auth') return send({ enabled: true, authenticated: true });
    if (pathname === '/api/inbox') return send(inbox);
    if (pathname === '/api/polyforge/runs/wi_286') return send({run:{wi:'wi_286',lane:{project:'polyforge',header},step:'review',round:1,
      status: options.ownerAsk ? 'needs_owner' : 'active', ...(options.ownerAsk ? { awaiting: 'owner' } : {})},
      ledger:[
        {seq:1,at,change:{kind:'run.opened',lane:{project:'polyforge',header},settings:{}}},
        {seq:2,at,change:{kind:'step.started',session:'step-review',step:'review',model:'claude:claude-opus-5-5:high'}},
      ]});
    if (pathname === '/api/sessions/step-review') return send({sessionId:'step-review',context:{entryIds:['msg'],messages:[{role:'assistant',content:[{type:'text',text:'步骤正在审查'}]}]}});
    if (pathname === '/api/agent/step-review/lease' && request.method() === 'POST') return send({ success: true, running: false, awaitingInput: false });
    if (pathname === '/api/sessions/ticket-archive') return send({ sessionId: 'ticket-archive',
      context: { entryIds: ['msg'], messages: [{ role: 'assistant', content: [{ type: 'text', text: '票管家已经收尾。' }] }] } });
    if (pathname === '/api/agent/ticket-archive/lease' && request.method() === 'POST') return send({ success: true, running: false, awaitingInput: false });
    if (pathname === '/api/sessions/butler-286') return send({ sessionId: 'butler-286',
      context: { entryIds: ['msg'], messages: [{ role: 'assistant', content: [{ type: 'text', text: '票管家正在推进。' }] }] } });
    if (pathname === '/api/agent/butler-286/lease' && request.method() === 'POST') return send({ success: true, running: false, awaitingInput: false });
    if (pathname === '/api/butler') {
      const wanted = searchParams.get('wi');
      const butler = options.ticketButler && {
        cell: 'public', project: 'polyforge', state: 'running', generation: 2, pending: [], cwd: home,
        ...(wanted === 'wi_286' && {
          ticket: { wi: 'wi_286', cell: 'public', project: 'polyforge', state: 'running', generation: 2,
            sessionId: 'butler-286', harness: 'claude', cwd: home },
          ended: [{ wi: 'wi_286', sessionId: 'ticket-archive', harness: 'claude', cwd: home }],
        }),
      };
      return send({ rows: butler ? [butler] : options.ownerAsk
        ? [{ cell: 'public', project: 'polyforge', state: 'running', generation: 1, pending: [] }] : [], handoverThreshold: 600_000 });
    }
    if (pathname === '/api/sessions') return send({ sessions: [] });
    if (pathname === '/api/harnesses') return send({ harnesses: [{ id: 'pi', state: 'ready' }, { id: 'claude', state: 'missing' }] });
    if (pathname === '/api/polyforge/cards') {
      const rows = [];
      if (options.job || options.pane || options.ownerAsk) rows.push({
        key: 'wi:public:wi_286', wi: 'wi_286', profile: 'public', workspace: home, project: 'polyforge', slug: 'polyforge#286',
        status: 'running', group: 'running', step: options.currentStep ?? 'review', goal: items[0].goal, model: 'claude:claude-opus-5-5:high',
      });
      if (options.job || options.pane) for (const task of tasks) if (task.status === 'running') rows.push({
        key: `task:${task.profile}:${task.id}`, taskId: task.id, profile: task.profile, workspace: home, project: task.project,
        goal: task.goal, status: 'running', group: 'running', ...(task.model ? { model: task.model } : {}),
      });
      return send({ cards: rows, failures: [] });
    }
    if (pathname === '/api/polyforge/work-items') {
      if (failList) { failList = false; return send({}, 503); }
      const view = searchParams.get('status') ?? 'active';
      const listed = queue.filter(row => inScope(searchParams, row) && inView(view, row) && (!options.partialList || row.profile === 'public'));
      const from = Number(searchParams.get('cursor')?.slice(1) ?? 0);
      if (from) await pageGate;
      if (from && from === failPage) {
        failPage = undefined;
        return send({ items: [], pairs: [], unavailable: '无法读取工单。', reason: 'public·polyforge：pf 未在 65 秒内返回。', detail: 'public·polyforge' });
      }
      const next = from + pageSize < listed.length ? { nextCursor: `p${from + pageSize}` } : {};
      const pageRows = listed.slice(from, from + pageSize).map(row => ({ ...row, displayStatus: displayOf(row) }));
      if (options.partialList) return send({ items: pageRows, pairs: [], ...next, unavailable: '无法读取 lab · sandbox 的工单。' });
      return send({ items: pageRows, pairs: [], ...next });
    }
    if (pathname === '/api/polyforge/tasks') return send(options.tasksUnavailable
      ? { tasks: [], unavailable: '无法读取任务。' } : { tasks: tasks.filter(row => inScope(searchParams, row)), pairs: [] });
    if (pathname === '/api/polyforge/watch') {
      const wi = searchParams.get('wi');
      if (wi !== 'wi_286') return send(watches.get(wi!) ?? { status: null });
      if (searchParams.get('profile') !== 'public') return send({}, 403);
      return send({ status: { wi, slug: 'polyforge#286', workflowStatus: 'running', currentStep: 'review', updatedAt: at,
        declared_steps: workflow.map(({ id }) => ({ id, skippable: id === 'merge' })),
        context: { usedTokens: 68_600, contextWindow: 272_000, stats: { model: 'gpt-6.1-sol' } },
        steps: [{ name: 'build', status: 'done' }, { name: 'review', status: 'running' }],
        events: [{ at, step: 'build', kind: 'step_completed' }, { at, step: 'review', kind: 'step_started' },
          ...(options.longDetail ? Array.from({ length: 24 }, (_, i) => ({ at: new Date(Date.parse(at) + (i + 1) * 1000).toISOString(),
            step: 'review', kind: 'step_retry_wait' })) : [])],
      } });
    }
    if (pathname === '/api/memory') {
      const project = searchParams.get('project');
      const q = searchParams.get('q');
      if (!project || !searchParams.get('profile')) return send({ error: '记忆请求需要 profile 与 project。' }, 400);
      return send({ items: memories.filter(memory => memory.project === project &&
        (!q || `${memory.title} ${memory.text}`.includes(q))).map(({ text, ...row }) => row) });
    }
    const id = decodeURIComponent(pathname.split('/').at(-1)!);
    if (pathname.startsWith('/api/memory/')) {
      const memory = memories.find(row => id === row.id && searchParams.get('project') === row.project);
      return memory ? send({ memory }) : send({}, 404);
    }
    if (pathname.startsWith('/api/polyforge/work-items/')) {
      const row = queue.find(item => item.id === id || item.slug === id);
      return row && row.profile === searchParams.get('profile') && inScope(searchParams, row)
        ? send({ item: { ...row, displayStatus: displayOf(row), content: options.bodies?.[row.id] ?? (options.longDetail ? longBody : '工单正文由主机返回。'),
          ...(options.comments?.[row.id] ? { comments: options.comments[row.id] } : {}), thread: options.thread?.[row.id] ?? [],
          ...(typeof options.notes?.[row.id] === 'string' ? { notesError: options.notes[row.id] } : options.notes?.[row.id] ? { notes: options.notes[row.id] } : {}) } })
        : send({}, 404);
    }
    if (pathname.startsWith('/api/polyforge/tasks/')) {
      const row = tasks.find(task => task.id === id);
      return row && row.profile === searchParams.get('profile')
        ? send({ task: { ...row, ...(row === tasks[1] ? { content: report } : {}) } }) : send({}, 404);
    }
    return send({}, 404);
  });
  return { requests, transcripts, overrides, created, preps, said, acks, restarts, setWatch(wi: string, answer: unknown) {
    watches.set(wi, answer);
  }, setRow(wi: string, change: Partial<ListRow>) {
    Object.assign(queue.find(item => item.id === wi)!, change);
  }, setOverlay(step: string, models: string[]) {
    dispatch.set(step, { ...dispatch.get(step), models, effective: models });
  }, holdDispatchReads() {
    let release!: () => void;
    overrideGate = new Promise(resolve => { release = resolve; });
    return () => { overrideGate = undefined; release(); };
  }, appendTranscript(text: string) {
    timeline.push({ seq: timeline.length + 1, spawn: 2, at: '2026-11-29T09:32:00Z', role: 'assistant', kind: 'text', text });
  }, finishTranscript() {
    transcriptRunning = false;
  }, startSync() {
    syncStarted = true;
  }, holdPages() {
    let release!: () => void;
    pageGate = new Promise(resolve => { release = resolve; });
    return () => { pageGate = undefined; release(); };
  } };
}

const list = (page: Page, name = '工单') => page.getByRole('region', { name: `${name}列表`, exact: true });
const detail = (page: Page, name = '工单') => page.getByRole('region', { name: `${name}详情`, exact: true });
const subpage = (page: Page, name: string) => page.getByRole('navigation', { name: '工作分类' }).getByRole('button', { name, exact: true });
const pairKey = (profile: string, project: string) => JSON.stringify([profile, project]);

async function box(page: Page, selector: string) {
  const value = await page.locator(selector).boundingBox();
  expect(value, selector).not.toBeNull();
  return value!;
}

async function noOverflow(page: Page, selector: string) {
  expect(await page.locator(selector).evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
}


test('任务报告、项目搜索和紧凑布局按设计切换列表详情', async ({ page }, testInfo) => {
  const { requests } = await mock(page);
  await page.goto(url);
  await subpage(page, '任务').click();
  await list(page, '任务').getByRole('button', { name: /核对 #286/ }).click();
  await expect(detail(page, '任务')).toContainText(report);
  await expect(detail(page, '任务')).toContainText('public');
  await expect(detail(page, '任务').getByText('执行步骤', { exact: true })).toHaveCount(0);
  await expect(detail(page, '任务').getByText('用时', { exact: true })).toHaveCount(0);
  const [toolbarRect, listRect, detailRect] = await Promise.all([box(page, '.work-toolbar'), box(page, '.work-list'), box(page, '.work-detail')]);
  expect(listRect.x).toBe(244);
  expect(listRect.width).toBeCloseTo(376.27, 1);
  expect(detailRect.x).toBeCloseTo(634.27, 1);
  expect(toolbarRect.y).toBeCloseTo(106, 0);
  expect(toolbarRect.x).toBe(listRect.x);
  expect(detailRect.y).toBe(toolbarRect.y);
  expect(listRect.y - toolbarRect.y).toBe(46);
  await page.screenshot({ path: testInfo.outputPath('client-task-detail-1440x980.png') });
  await page.setViewportSize({ width: 900, height: 844 });
  await expect(list(page, '任务')).toBeVisible();
  await page.setViewportSize({ width: 520, height: 844 });
  await expect(list(page, '任务')).toBeVisible();
  await page.setViewportSize({ width: 499, height: 844 });
  await expect(list(page, '任务')).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(list(page, '任务')).toBeHidden();
  await expect(page.locator('.work-toolbar')).toBeHidden();
  await page.screenshot({ path: testInfo.outputPath('client-phone-task-detail-390x844.png') });
  await detail(page, '任务').getByRole('button', { name: '返回列表' }).click();
  await expect(list(page, '任务').getByRole('button', { name: /核对 #286/ })).toBeFocused();
  await pickProject(page, 'lab.sandbox', 'polyforge');
  await page.getByRole('searchbox', { name: '搜索任务或项目' }).fill('收集');
  await expect(list(page, '任务').getByRole('button')).toHaveCount(1);
  await list(page, '任务').getByRole('button', { name: /收集首次启动/ }).click();
  await expect(detail(page, '任务')).toContainText(tasks[2].summary!);
  expect(requests.some(request => request.includes('/watch'))).toBe(false);
  await subpage(page, '工单').click();
  await expect(projectButton(page)).toHaveText('sandbox');
  await expect(list(page).getByRole('button')).toHaveCount(2);
});



async function openRunningItem(page: Page) {
  await page.goto(url + '?app=1');
  if ((page.viewportSize()?.width ?? 0) <= 760) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('button', { name: '工单入口' }).click();
  await list(page).getByRole('button', { name: /#286/ }).click();
  return detail(page);
}



test('实际工单页的步骤设置读取 Antigravity 目录并保存下次派发', async ({ page }) => {
  const { overrides, requests } = await mock(page, { stepAccess: { review: { network: 'open' } } });
  await openRunningItem(page);
  const execution = detail(page).getByRole('region', { name: '执行步骤', exact: true });
  const settings = execution.getByRole('region', { name: '步骤设置', exact: true });
  const review = settings.locator('[data-step="review"]');
  await expect(review).toBeVisible();
  await review.getByRole('button', { name: /^下一轮/ }).click();
  await review.getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: 'Antigravity', exact: true }).click();
  await review.getByRole('button', { name: '选择模型', exact: true }).click();
  await page.getByRole('option', { name: /Gemini 4 Neon Low/ }).click();
  await expect.poll(() => overrides).toEqual([{ wi: 'wi_286', profile: 'public', workspace: home, step: 'review', action: 'models',
    models: [{ harness: 'antigravity', model: 'gemini-4-neon-low' }] }]);
  await expect(review.getByRole('button', { name: /^下一轮/ })).toHaveText('下一轮 Gemini 4 Neon Low');
  await expect(review.getByRole('status')).toHaveText('已保存，下一次派发起生效');
  await expect(review.getByRole('button', { name: '选择 Effort', exact: true })).toHaveCount(0);
  expect(requests).toContain('GET /api/settings');
});

test('连接后同一主机的设置读取不超过两次：在跑的工作流复用桌面已读的设置', async ({ page }) => {
  const { requests } = await mock(page);
  await openRunningItem(page);
  const reads = requests.filter(request => request === 'GET /api/settings');
  expect(reads.length).toBeGreaterThan(0);
  expect(reads.length).toBeLessThanOrEqual(2);
});

test('手机上的实际工单页步骤设置仍是只读', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await mock(page);
  await openRunningItem(page);
  const execution = detail(page).getByRole('region', { name: '执行步骤', exact: true });
  const review = execution.getByRole('region', { name: '步骤设置', exact: true }).locator('[data-step="review"]');
  await expect(review).toBeVisible();
  await review.getByRole('button', { name: /^下一轮/ }).tap();
  const panel = review.getByRole('dialog', { name: '下一轮设置' });
  await expect(panel).toContainText('手机上的工单页为只读，如需修改请到「运行中的工作流」中打开这一步');
  await expect(panel.getByRole('button')).toHaveCount(0);
  await expect(panel.getByRole('switch')).toBeDisabled();
  await expect(review).toContainText('未在已配置的模型中');
  await expect(review).toContainText('思考 高');
  await context.close();
});

test('手机上工单的字段名和值总在同一行，哪种宽度都不拆开', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await mock(page);
  await openRunningItem(page);
  const fields = detail(page).locator('.work-fields');
  await expect(fields.locator('dt')).toHaveText(['项目', 'AIHub', '工作流', '当前步骤', '最近更新']);
  for (let width = 340; width <= 430; width += 10) {
    await page.setViewportSize({ width, height: 844 });
    const tops = await fields.locator('dt').evaluateAll(names => names.map(name =>
      [name, name.nextElementSibling!].map(part => Math.round(part.getBoundingClientRect().top))));
    for (const [name, value] of tops) expect(value, `${width} wide`).toBe(name);
  }
  await context.close();
});

test('手机上的实际工单页能点开看会话，步骤浮框关闭按钮能点到 44 像素', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await mock(page);
  await openRunningItem(page);
  const execution = detail(page).getByRole('region', { name: '执行步骤', exact: true });
  const card = execution.locator('.run-step-card');
  const open = execution.getByRole('button', { name: '查看会话', exact: true });
  await expect(open).toBeVisible();
  const [cardBox, openBox] = await Promise.all([card.boundingBox(), open.boundingBox()]);
  expect(openBox!.x + openBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width + 1);
  await open.click();
  const popover = page.locator('.run-step-popover:visible');
  await expect(popover).toBeVisible();
  const close = popover.getByRole('button', { name: '关闭步骤会话' });
  await expectFinger(close, iconButton);
  await expect(popover.getByRole('region', { name: '步骤记录', exact: true })).toContainText('步骤正在审查');
  await context.close();
});

test('待人确认的运行：工单页写出问题，没有会话可发时写明到哪台主机上说', async ({ page }) => {
  const { acks } = await mock(page, { ownerAsk: true, pane: true });
  await openRunningItem(page);
  const execution = detail(page).getByRole('region', { name: '执行步骤', exact: true });
  const ask = execution.getByRole('article', { name: /^待你确认：发布前要跑冒烟测试吗/ });
  await expect(ask).toBeVisible();
  await execution.getByRole('button', { name: '查看会话', exact: true }).click();
  await expect(page.locator('.run-step-popover:visible').getByRole('region', { name: '步骤记录' })).toContainText('步骤正在审查');
  await page.keyboard.press('Escape');
  await expect(ask).toContainText('需到运行它的主机上对启动智能体回复。');
  await expect(ask.getByRole('button')).toHaveCount(0);
  expect(acks).toEqual([]);
});

test('工作空间未配置 AIHub·项目时只显示提示与设置入口，不读取工单', async ({ page }, testInfo) => {
  const { requests } = await mock(page, { unbound: true });
  await page.goto(url);
  await expect(page.getByText('工作空间「polyforge」未配置 AIHub · 项目')).toBeVisible();
  await expect(detail(page)).toHaveCount(0);
  await expect(page.getByRole('searchbox')).toHaveCount(0);
  await expect(subpage(page, '任务')).toBeVisible();
  await expect(projectButton(page)).toHaveText('未配置 AIHub · 项目');
  await expect(projectButton(page)).toBeDisabled();
  await page.getByRole('button', { name: '设置 Polyforge', exact: true }).click();
  await expect(page.getByLabel('打开的运行工单')).toHaveText('settings');
  expect(requests).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('client-work-scope-unconfigured-1440x980.png') });
});

test('工单页从未配置提示直达 Polyforge AIHub', async ({ page }) => {
  await mock(page, { unbound: true, job: true });
  await page.goto(url + '?app=1');
  await page.getByRole('button', { name: '工单入口' }).click();
  await page.getByRole('button', { name: '设置 Polyforge', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await expect(settings).toBeVisible();
  await expectSettingsPage(page, '连接');
});

test('部分 AIHub·项目读取失败时列出其余工单并点名失败者', async ({ page }) => {
  await mock(page, { partialList: true, tasksUnavailable: true });
  await page.goto(url);
  await expect(list(page).getByRole('button')).toHaveCount(2);
  await expect(page.locator('.work-notice').getByRole('alert')).toHaveText('无法读取 lab · sandbox 的工单。');
  await expect(page.locator('.work-navigation').getByRole('button', { name: '建工单' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: '工单', exact: true })).toBeAttached();
  await expect(page.getByText('工单的进度与交付。')).toHaveCount(0);
  await subpage(page, '任务').click();
  await expect(page.getByRole('heading', { level: 1, name: '任务', exact: true })).toBeAttached();
  await expect(page.getByText('一次性任务的状态与报告。')).toHaveCount(0);
  await expect(page.getByText('无法读取任务。')).toBeVisible();
  await expect(list(page, '任务')).toHaveCount(0);
});

test('记忆在 1440 与 2200 维持列宽（与工单页同一比例），并在窄屏堆叠', async ({ page }, testInfo) => {
  const { requests } = await mock(page);
  await page.goto(url + '?view=memory');
  await list(page, '记忆').getByRole('button', { name: /连接名称和标识分开/ }).click();
  await expect(detail(page, '记忆').getByRole('heading', { name: memories[1].title })).toBeFocused();
  await expect(detail(page, '记忆')).toContainText(memories[1].text);
  await expect(detail(page, '记忆').getByRole('button', { name: '引用到当前会话' })).toBeEnabled();
  for (const [width, x, leftWidth, rightWidth] of [[1440, 244, 376.27, 785.73], [2200, 332, 565.37, 1180.63]]) {
    await page.setViewportSize({ width, height: 980 });
    const [left, right, thread] = await Promise.all([box(page, '.memory-list'), box(page, '.memory-detail'), box(page, '.memory-detail > .comment-thread')]);
    expect(left.x).toBeCloseTo(x, 1);
    expect(left.width).toBeCloseTo(leftWidth, 1);
    expect(right.width).toBeCloseTo(rightWidth, 1);
    expect(right.y).toBeCloseTo(96, 0);
    expect(left.y - right.y).toBe(46);
    expect(right.x - left.x - left.width).toBe(14);
    expect(right.y + right.height - thread.y - thread.height).toBeCloseTo(1, 0);
    await page.screenshot({ path: testInfo.outputPath(`client-memory-columns-${width}x980.png`) });
  }
  await page.setViewportSize({ width: 721, height: 844 });
  expect((await box(page, '.memory-detail')).x).toBeGreaterThan((await box(page, '.memory-list')).x);
  await page.setViewportSize({ width: 720, height: 844 });
  expect((await box(page, '.memory-detail')).x).toBe((await box(page, '.memory-list')).x);
  await page.setViewportSize({ width: 390, height: 844 });
  const [left, right] = await Promise.all([box(page, '.memory-list'), box(page, '.memory-detail')]);
  expect(left.x).toBe(12);
  expect(right.x).toBe(left.x);
  expect(right.width).toBe(left.width);
  expect(right.y - left.y - left.height).toBe(8);
  await noOverflow(page, '.memory-workspace');
  await expect(projectButton(page)).toHaveText('polyforge');
  await page.getByRole('searchbox', { name: '搜索记忆标题或正文' }).fill('稳定标识');
  await expect(list(page, '记忆').getByRole('button')).toHaveCount(1);
  const memoryPair = { workspace: home, profile: 'public', project: 'polyforge' };
  expect(requests).toContain(`GET /api/memory/identity%20%232?${new URLSearchParams(memoryPair)}`);
  expect(requests).toContain(`GET /api/memory?${new URLSearchParams({ ...memoryPair, q: '稳定标识' })}`);
});

const theme = (page: Page, value: 'light' | 'dark') => page.locator('.app-shell').evaluate((node, next) => node.setAttribute('data-theme', next), value);


test('工单行标题前显示类型（普通不标），类型下拉在状态下拉之前；只读到部分页时继续加载直到列表填满或「已全部加载」', async ({ page }, testInfo) => {
  const { requests } = await mock(page, { more: 120 });
  await page.goto(url);
  const rows = list(page).getByRole('button', { name: /#\d+/ });
  await expect(rows.first()).toBeVisible();
  await expect(list(page).getByRole('button', { name: /#280/ }).locator('.work-type')).toHaveText('Epic');
  await expect(list(page).getByRole('button', { name: /#284/ }).locator('.work-type')).toHaveText('登记');
  await expect(list(page).getByRole('button', { name: /#286/ }).locator('.work-type')).toHaveCount(0);
  await expect(list(page).getByRole('button', { name: /#1000/ }).locator('.work-type')).toHaveCount(0);
  const select = workTypeButton(page);
  await select.click();
  await expect(page.getByRole('group', { name: '工单类型' }).locator('label')).toHaveText(['全部类型', '普通', 'Epic', '登记']);
  await page.keyboard.press('Escape');
  const [toolbarBox, selectBox, statusBox] = await Promise.all([box(page, '.work-toolbar'), select.boundingBox(), statusButton(page).boundingBox()]);
  expect(Math.abs(centerY(selectBox!) - centerY(statusBox!))).toBeLessThan(2);
  expect(right(selectBox!)).toBeLessThanOrEqual(statusBox!.x + 0.5);
  expect(right(selectBox!)).toBeLessThanOrEqual(right(toolbarBox) + 0.5);
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-work-types-1440x980.png') });
  await theme(page, 'dark');
  await page.screenshot({ path: testInfo.outputPath('client-work-types-dark-1440x980.png') });
  await theme(page, 'light');

  const pages = () => requests.filter(line => line.startsWith('GET /api/polyforge/work-items?') && line.includes('cursor=')).length;
  await pickChoice(select, '工单类型', 'Epic');
  await expect(rows).toHaveCount(1);
  await expect(list(page).locator('.list-end')).toHaveText('已全部加载');
  expect(pages()).toBe(2);
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-work-type-filter-epic-1440x980.png') });
  await pickChoice(select, '工单类型', '普通');
  await expect(rows).toHaveCount(122);
  await pickChoice(select, '工单类型', '登记');
  await expect(rows).toHaveCount(1);
  await expect(list(page)).toContainText('核对附件交付');
  await pickStatuses(page, ['已完成']);
  await expect(list(page)).toContainText('没有匹配的工单');
  await expect(list(page).locator('.list-end')).toHaveCount(0);
  await pickChoice(select, '工单类型', '普通');
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator('.work-type')).toHaveCount(0);
  await pickChoice(select, '工单类型', '全部类型');
  await expect(rows).toHaveCount(1);

  await pickPreset(page, '进行中');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(select).toBeVisible();
  await noOverflow(page, '.work-toolbar');
  await noOverflow(page, '.work-workspace');
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-phone-work-types-390x844.png') });
  await theme(page, 'dark');
  await page.screenshot({ path: testInfo.outputPath('client-phone-work-types-dark-390x844.png') });
});

test('工单与记忆页没有「返回会话」：进页时焦点落在页面上，Tab 到页内首个控件，由侧栏离开', async ({ page }, testInfo) => {
  await mock(page);
  await page.goto(url);
  await expect(list(page).getByRole('button', { name: /#\d+/ })).toHaveCount(4);
  await expect(page.getByRole('button', { name: '返回会话' })).toHaveCount(0);
  const workMain = page.getByRole('main', { name: '工作' });
  await expect(workMain).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('navigation', { name: '工作分类' }).getByRole('button', { name: '工单', exact: true })).toBeFocused();
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-work-no-back-1440x980.png') });
  await theme(page, 'dark');
  await page.screenshot({ path: testInfo.outputPath('client-work-no-back-dark-1440x980.png') });
  await theme(page, 'light');
  const nav = page.getByRole('navigation', { name: 'Fixture 导航' });
  await nav.getByRole('button', { name: '记忆' }).click();
  await expect(page.getByRole('heading', { name: '记忆', exact: true })).toBeFocused();
  await expect(page.getByRole('button', { name: '返回会话' })).toHaveCount(0);
  await expect(detail(page, '记忆').getByRole('heading')).not.toHaveCount(0);
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-memory-no-back-1440x980.png') });
  await theme(page, 'dark');
  await page.screenshot({ path: testInfo.outputPath('client-memory-no-back-dark-1440x980.png') });
  await theme(page, 'light');
  const session = nav.getByRole('button', { name: '当前会话' });
  await session.click();
  await expect(page.getByRole('heading', { name: '会话', exact: true })).toBeVisible();
  await expect(session).toBeFocused();
  await nav.getByRole('button', { name: '工单' }).click();
  await expect(workMain).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(list(page).getByRole('button', { name: /#\d+/ })).toHaveCount(4);
  await noOverflow(page, '.work-workspace');
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-phone-work-no-back-390x844.png') });
});


test('工单页与在跑的工作流显示模型名称：目录列出的模型显示名称而不是原始 id', async ({ page }) => {
  await mock(page, { pane: true });
  await page.route(url => ['/api/settings', '/api/polyforge/tasks'].includes(url.pathname) || url.pathname.startsWith('/api/polyforge/tasks/'), route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/settings') return route.fulfill({ json: { harnessCatalogs: {
      pi: [{ id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', provider: 'gateway', efforts: ['high'] }],
      claude: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['high'] }],
    } } });
    const task = { id: 'task_0000000000009e13', project: 'sandbox', goal: '收集首次启动的验收日志', status: 'completed', profile: 'lab',
      model: 'pi:gateway/gpt-6.1-sol:high', wallMs: 69_000 };
    if (pathname === '/api/polyforge/tasks') return route.fulfill({ json: { tasks: [task], pairs: [] } });
    return route.fulfill({ json: { task } });
  });
  await page.goto(url + '?app=1');
  await page.getByRole('button', { name: '工单入口' }).click();
  await subpage(page, '任务').click();
  await list(page, '任务').getByRole('button', { name: /收集首次启动/ }).click();
  await expect(detail(page, '任务').locator('.work-fields')).toContainText('模型GPT 6.1 Sol · gateway · 思考 高');
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行中的工作流', exact: true }).click();
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  await jobs.getByRole('button', { name: /polyforge#286/ }).click();
  await stepCell(page, '审查').click();
  const flyout = stepFlyout(page);
  await expect(flyout.locator('.step-flyout-used')).toHaveText('本轮 Opus 5.5 · 思考 高');
  await expect(flyout.getByRole('button', { name: /^下一轮/ })).toContainText('Opus 5.5 · 思考 高');
});

test('任务行与详情显示模型和用时', async ({ page }) => {
  await mock(page);
  await page.goto(url);
  await subpage(page, '任务').click();
  const row = list(page, '任务').getByRole('button', { name: /收集首次启动/ });
  await expect(row).toContainText('sandbox · lab · 1 分 9 秒');
  await row.click();
  const fields = detail(page, '任务').locator('.work-fields');
  await expect(fields).toContainText('模型glm-5.3 · 思考 高');
  await expect(fields).not.toContainText('polyforge-');
  await expect(fields).toContainText('用时1 分 9 秒');
});




async function openCreate(page: Page) {
  await page.getByRole('button', { name: '建工单' }).click();
  const dialog = page.getByRole('dialog', { name: '建工单' });
  await dialog.getByRole('combobox', { name: 'AIHub · 项目' }).selectOption({ label: 'public.polyforge' });
  return dialog;
}

test('a new ticket asks for its project, unless one is filtered', async ({ page }) => {
  const { created, requests } = await mock(page, { create: 'ok' });
  await page.goto(url);
  await page.getByRole('button', { name: '建工单' }).click();
  const dialog = page.getByRole('dialog', { name: '建工单' }), place = dialog.getByRole('combobox', { name: 'AIHub · 项目' });
  await expect(place).toHaveValue('');
  await expect(place.locator('option')).toHaveText(['选一个项目', 'public.polyforge', 'lab.sandbox']);
  await expect(place.locator('option').first()).toHaveJSProperty('disabled', true);
  await dialog.getByRole('textbox', { name: '标题' }).fill('检查发布说明');
  await dialog.getByRole('textbox', { name: '目标' }).fill('核对升级章节。');
  await expect(dialog.getByRole('button', { name: '存为草稿', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '在会话里建', exact: true })).toBeDisabled();
  expect(requests.filter(request => /^GET \/api\/projects\/.*\/settings/.test(request))).toEqual([]);
  await place.selectOption({ label: 'lab.sandbox' });
  await expect(place.locator('option')).toHaveText(['public.polyforge', 'lab.sandbox']);
  await dialog.getByRole('button', { name: '建工单', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(created).toMatchObject([{ profile: 'lab', project: 'sandbox', goal: '检查发布说明' }]);
  await pickScope(page, 'public.polyforge');
  await page.getByRole('button', { name: '建工单' }).click();
  await expect(place).toHaveValue(pairKey('public', 'polyforge'));
});

test('the built-in AIHub goes by one name in a ticket, a task and a new ticket; the words for the AI keep default', async ({ page }) => {
  await page.request.post('/__fixture/reset', { data: { workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1', builtin: 'unknown' }] } } });
  const task = { id: 'task_1', project: 'polyforge', profile: 'default', goal: '收集日志', status: 'completed', wallMs: 69_000 };
  await page.route(/\/api\/polyforge\/tasks/, route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('task_1') ? { task } : { tasks: [task], pairs: [] } }));
  await signIn(page);
  await page.getByRole('button', { name: '工单入口' }).click();
  const hub = (label: string) => detail(page, label).locator('.work-fields div').filter({ hasText: /^AIHub/ }).locator('dd');
  await list(page).getByRole('button', { name: /#10/ }).click();
  await expect(hub('工单')).toHaveText('内置');
  await subpage(page, '任务').click();
  const row = list(page, '任务').getByRole('button', { name: /收集日志/ });
  await expect(row).toContainText('polyforge · 内置 · 1 分 9 秒');
  await row.click();
  await expect(hub('任务')).toHaveText('内置');
  await subpage(page, '工单').click();
  await page.getByRole('button', { name: '建工单', exact: true }).click();
  await page.getByRole('dialog', { name: '建工单' }).getByRole('button', { name: '在会话里建', exact: true }).click();
  await expect(page.locator('[data-selected="true"] .session-composer textarea')).toHaveValue(/^我要在项目 polyforge（AIHub default）下建一张工单。/);
});

test('建工单：主机没有工作流时，弹窗说明到哪里加一条，不再有「初始化车道」', async ({ page }) => {
  await mock(page, { noLanes: true });
  await page.goto(url);
  const dialog = await openCreate(page);
  const lane = dialog.getByRole('combobox', { name: '工作流' });
  await expect(lane.locator('option')).toHaveText(['先不选，存为草稿']);
  await expect(lane).toHaveValue('');
  await expect(dialog.getByRole('note').filter({ hasText: '暂无工作流：在「工作流」页新建一条。' })).toBeVisible();
  await expect(dialog.getByRole('note').filter({ hasText: '默认工作流 develop 在此主机不可用。' })).toBeVisible();
});

test('建工单：标题与目标必填，默认选中 develop，没选工作流就「存为草稿」，选了是「建工单」，没有创建后提交', async ({ page }, testInfo) => {
  const { created, requests } = await mock(page, { create: 'ok' });
  await page.goto(url);
  const dialog = await openCreate(page);
  await expect(dialog.getByRole('combobox', { name: 'AIHub · 项目' })).toHaveValue(pairKey('public', 'polyforge'));
  await expect(dialog.getByRole('combobox', { name: 'AIHub · 项目' }).locator('option')).toHaveText(['public.polyforge', 'lab.sandbox']);
  const lane = dialog.getByRole('combobox', { name: '工作流' });
  await expect(lane).toHaveValue('develop');
  await expect(lane.locator('option')).toHaveText(['先不选，存为草稿', 'develop · 内置', 'epic · 内置', 'integrate · 内置',
    'release · 内置', 'docs-review', 'nope']);
  expect(await lane.locator('optgroup').evaluateAll(groups => groups.map(group => group.getAttribute('label')))).toEqual(['已安装', '自定义']);
  await lane.selectOption('epic');
  await expect(dialog.getByText('只在此主机上有', { exact: false })).toHaveCount(0);
  await lane.selectOption('docs-review');
  await expect(dialog.getByText('仅在此主机上存在', { exact: false })).toBeVisible();
  await lane.selectOption('');
  expect(requests.filter(request => request.startsWith('GET /api/lanes'))).toEqual(['GET /api/lanes']);
  expect(requests.filter(request => request.includes('/api/shares'))).toEqual([]);
  await expect(dialog.getByText('只在此主机上有', { exact: false })).toHaveCount(0);
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  const register = dialog.getByRole('button', { name: '存为草稿', exact: true });
  await expect(register).toBeDisabled();
  await dialog.getByRole('textbox', { name: '标题' }).fill('检查发布说明');
  await expect(register).toBeDisabled();
  await dialog.getByRole('textbox', { name: '目标' }).fill('  \n');
  await expect(register).toBeDisabled();
  await dialog.getByRole('textbox', { name: '目标' }).fill('核对升级章节。\n## Acceptance\n- AC1 章节齐全');
  await expect(register).toBeEnabled();
  await lane.selectOption('develop');
  await expect(register).toHaveCount(0);
  const add = dialog.getByRole('button', { name: '建工单', exact: true });
  await expect(add).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('client-work-create-1440x980.png') });
  await add.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText('已创建 #287', { exact: true })).toBeVisible();
  await expect(detail(page).getByRole('heading', { name: '#287 检查发布说明' })).toBeVisible();
  await expect(list(page).getByRole('button', { name: /#287/ })).toContainText('草稿');
  expect(created).toEqual([{ workspace: home, profile: 'public', project: 'polyforge', goal: '检查发布说明',
    content: '核对升级章节。\n## Acceptance\n- AC1 章节齐全', bundle: 'develop' }]);
});

test('建工单：改过的内置 develop 和 AIHub 装来的工作流都在「已安装」并提示只在此主机上有', async ({ page }) => {
  const { requests } = await mock(page, { create: 'ok', customizedDevelop: true, sharedLane: true });
  await page.goto(url);
  const dialog = await openCreate(page);
  const lane = dialog.getByRole('combobox', { name: '工作流' });
  await expect(lane).toHaveValue('develop');
  expect(await lane.locator('optgroup').evaluateAll(groups => groups.map(group => group.getAttribute('label')))).toEqual(['已安装', '自定义']);
  await expect(lane.locator('option')).toHaveText(['先不选，存为草稿', 'develop · 内置 · 已修改', 'epic · 内置', 'integrate · 内置',
    'release · 内置', 'shared-review · AIHub · 小满', 'docs-review', 'nope']);
  await expect(dialog.getByText('修改过的内置工作流仅在此主机上存在', { exact: false })).toBeVisible();
  await lane.selectOption('shared-review');
  await expect(dialog.getByText('仅在此主机上存在', { exact: false })).toBeVisible();
  expect(requests.filter(request => request.includes('/api/shares'))).toEqual([]);
});

test('建工单：默认选中项目绑定的工作流，改选「先不选，存为草稿」后建票不带 bundle', async ({ page }) => {
  const { created } = await mock(page, { create: 'ok', projectSettings: { 'public.polyforge': { default_workflow: 'epic' } } });
  await page.goto(url);
  const dialog = await openCreate(page);
  const lane = dialog.getByRole('combobox', { name: '工作流' });
  await expect(lane).toHaveValue('epic');
  await expect(dialog.getByRole('button', { name: '建工单', exact: true })).toBeDisabled();
  await lane.selectOption('');
  await expect(dialog.getByRole('button', { name: '建工单', exact: true })).toHaveCount(0);
  await dialog.getByRole('textbox', { name: '标题' }).fill('记录想法');
  await dialog.getByRole('textbox', { name: '目标' }).fill('先登记。');
  await dialog.getByRole('button', { name: '存为草稿', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(created).toEqual([{ workspace: home, profile: 'public', project: 'polyforge', goal: '记录想法', content: '先登记。' }]);
});

test('建工单：切换项目按新项目重新取默认工作流，迟到的旧项目设置不覆盖', async ({ page }) => {
  const gate = Promise.withResolvers<void>();
  const { requests } = await mock(page, { create: 'ok',
    projectSettings: { 'public.polyforge': { default_workflow: 'epic' }, 'lab.sandbox': { default_workflow: 'integrate' } },
    settingsGates: { 'public.polyforge': gate.promise } });
  await page.goto(url);
  const dialog = await openCreate(page);
  const lane = dialog.getByRole('combobox', { name: '工作流' });
  await expect.poll(() => requests.some(request => request === 'GET /api/projects/public/polyforge/settings')).toBe(true);
  await lane.selectOption('docs-review');
  await expect(lane).toHaveValue('docs-review');
  await dialog.getByRole('combobox', { name: 'AIHub · 项目' }).selectOption(pairKey('lab', 'sandbox'));
  await expect(lane).toHaveValue('integrate');
  gate.resolve();
  await page.waitForTimeout(100);
  await expect(lane).toHaveValue('integrate');
});

test('建工单：提交中迟到的项目设置不改表单，失败后再点仍是存为草稿', async ({ page }) => {
  const settingsGate = Promise.withResolvers<void>();
  const createGate = Promise.withResolvers<void>();
  const { created, requests } = await mock(page, { create: 'refused', refuseRegister: true, createGates: [createGate.promise],
    projectSettings: { 'public.polyforge': { default_workflow: 'epic' } }, settingsGates: { 'public.polyforge': settingsGate.promise } });
  await page.goto(url);
  const dialog = await openCreate(page);
  const lane = dialog.getByRole('combobox', { name: '工作流' });
  await expect.poll(() => requests.some(request => request === 'GET /api/projects/public/polyforge/settings')).toBe(true);
  await expect(lane).toHaveValue('');
  await dialog.getByRole('textbox', { name: '标题' }).fill('先登记');
  await dialog.getByRole('textbox', { name: '目标' }).fill('等设置。');
  await dialog.getByRole('button', { name: '存为草稿', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '正在创建…' })).toBeDisabled();
  settingsGate.resolve();
  await page.waitForTimeout(100);
  await expect(lane).toHaveValue('');
  createGate.resolve();
  await expect(dialog.getByRole('alert')).toContainText('主机拒绝创建工单');
  await expect(lane).toHaveValue('');
  await expect(dialog.getByRole('button', { name: '存为草稿', exact: true })).toBeEnabled();
  expect(created).toEqual([{ workspace: home, profile: 'public', project: 'polyforge', goal: '先登记', content: '等设置。' }]);
});

test('建工单：用户手动选过工作流后，迟到的项目设置不覆盖选择', async ({ page }) => {
  const gate = Promise.withResolvers<void>();
  const { created, requests } = await mock(page, { create: 'ok',
    projectSettings: { 'public.polyforge': { default_workflow: 'epic' } }, settingsGates: { 'public.polyforge': gate.promise } });
  await page.goto(url);
  const dialog = await openCreate(page);
  const lane = dialog.getByRole('combobox', { name: '工作流' });
  await expect.poll(() => requests.some(request => request === 'GET /api/projects/public/polyforge/settings')).toBe(true);
  await lane.selectOption('docs-review');
  gate.resolve();
  await page.waitForTimeout(100);
  await expect(lane).toHaveValue('docs-review');
  await dialog.getByRole('textbox', { name: '标题' }).fill('本地改动');
  await dialog.getByRole('textbox', { name: '目标' }).fill('只在本机执行。');
  await dialog.getByRole('button', { name: '建工单', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(created).toEqual([{ workspace: home, profile: 'public', project: 'polyforge', goal: '本地改动', content: '只在本机执行。', bundle: 'docs-review' }]);
});

test('建工单：项目设置读取失败时不预选并说明原因，仍可手选或存为草稿', async ({ page }) => {
  const { created } = await mock(page, { create: 'ok', settingsError: { 'public.polyforge': '项目设置读取失败' } });
  await page.goto(url);
  const dialog = await openCreate(page);
  const lane = dialog.getByRole('combobox', { name: '工作流' });
  await expect(dialog.getByRole('note')).toContainText('无法读取项目设置，未预选默认工作流：项目设置读取失败');
  await expect(lane).toHaveValue('');
  await dialog.getByRole('textbox', { name: '标题' }).fill('登记一个想法');
  await dialog.getByRole('textbox', { name: '目标' }).fill('先登记。');
  await expect(dialog.getByRole('button', { name: '存为草稿', exact: true })).toBeEnabled();
  await lane.selectOption('docs-review');
  await expect(dialog.getByRole('button', { name: '建工单', exact: true })).toBeEnabled();
  await lane.selectOption('');
  await expect(dialog.getByRole('button', { name: '建工单', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: '存为草稿', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(created).toEqual([{ workspace: home, profile: 'public', project: 'polyforge', goal: '登记一个想法', content: '先登记。' }]);
});

test('建工单：项目绑定的工作流本机不可用时不预选别的，显示名字，仍可存为草稿', async ({ page }) => {
  const { created } = await mock(page, { create: 'ok', projectSettings: { 'public.polyforge': { default_workflow: 'ghost' } } });
  await page.goto(url);
  const dialog = await openCreate(page);
  const lane = dialog.getByRole('combobox', { name: '工作流' });
  await expect(dialog.getByRole('note')).toHaveText('项目绑定的工作流 ghost 在此主机不可用。');
  await expect(lane).toHaveValue('');
  await dialog.getByRole('textbox', { name: '标题' }).fill('登记一个想法');
  await dialog.getByRole('textbox', { name: '目标' }).fill('先登记。');
  await dialog.getByRole('button', { name: '存为草稿', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(created).toEqual([{ workspace: home, profile: 'public', project: 'polyforge', goal: '登记一个想法', content: '先登记。' }]);
});

const waiting = (page: Page) => detail(page).getByRole('group', { name: '等你确认' });
const openTicket = async (page: Page) => { await page.goto(url); await list(page).getByRole('button', { name: /#291/ }).click(); };
const submitted = { wi: 'wi_291', profile: 'public', workspace: home, action: 'submit' };

test('等你确认的工单显示三句说明和审查结论，没有回答框；点一次「确认并开跑」就提交', async ({ page }) => {
  const { preps } = await mock(page, { prep: 'human' });
  await page.goto(url);
  const row = list(page).getByRole('button', { name: /#291/ });
  await expect(row).toContainText('做什么：关闭遥测上报');
  await expect(row).toContainText('为什么：现在默认打开');
  await expect(row).toContainText('做完后：不再上报使用数据');
  await expect(row.locator('.work-status')).toHaveText('等你确认');
  await row.click();
  await expect(waiting(page).locator('.work-prep-brief')).toHaveText('做什么：关闭遥测上报为什么：现在默认打开做完后：不再上报使用数据');
  await expect(waiting(page).getByRole('region', { name: '审查结论' })).toContainText('改动范围和验收对得上。');
  await expect(waiting(page).getByRole('textbox')).toHaveCount(0);
  await expect(waiting(page).getByRole('checkbox')).toHaveCount(0);
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  await expect(page.getByText('polyforge#291 已开始执行')).toBeVisible();
  expect(preps).toEqual([submitted]);
  await expect(waiting(page)).toHaveCount(0);
  await expect(detail(page).locator('.work-status').first()).toHaveText('运行中');
  await expect(row.locator('.work-status')).toHaveText('运行中');
});

test('等你确认的长工单：「确认并开跑」不滚动就在第一屏，在标题和字段下面、正文上面；没选工单时右边没有框', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mock(page, { prep: 'human', bodies: { wi_291: Array.from({ length: 60 }, (_, line) => `第 ${line + 1} 行正文。`).join('\n\n') } });
  await page.goto(url);
  expect(await bare(page.locator('.work-detail-empty'))).toBe(true);
  await list(page).getByRole('button', { name: /#291/ }).click();
  const confirm = waiting(page).getByRole('button', { name: '确认并执行' });
  await expect(confirm).toBeInViewport({ ratio: 1 });
  const fields = detail(page).locator('.work-fields'), title = await ink(detail(page).getByRole('heading', { name: /默认关闭遥测/ }));
  const row = await ink(fields), group = (await waiting(page).boundingBox())!, body = (await detail(page).locator('.work-body').boundingBox())!;
  expect(row.lines, 'the fields take one line').toBe(1);
  expect(row.top).toBeGreaterThanOrEqual(title.bottom);
  expect(group.y).toBeGreaterThan(row.bottom);
  expect(body.y).toBeGreaterThanOrEqual(group.y + group.height);
  await expect(fields.locator('dt')).toHaveText(['项目', 'AIHub', '工作流', '最近更新']);
  expect(await bare(waiting(page).locator('.work-prep-review-text'))).toBe(true);
});

test('四位数的编号在列表里显示完整；工单还没读完时不说「暂无执行步骤」', async ({ page }) => {
  await mock(page, { more: 2 });
  const gate = Promise.withResolvers<void>();
  await page.route('**/api/polyforge/work-items/wi_1000?*', async route => { await gate.promise; await route.fallback(); });
  await page.goto(url);
  const row = list(page).getByRole('button', { name: /#1000/ }), number = row.locator('.work-ref');
  await expect(number).toHaveText('#1000');
  expect(await number.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
  await row.click();
  await expect(detail(page).getByText('正在读取工单详情…')).toBeVisible();
  await expect(detail(page).getByText('暂无执行步骤')).toHaveCount(0);
  gate.resolve();
  await expect(detail(page).getByText('正在读取工单详情…')).toHaveCount(0);
});

for (const [queuedReason, words] of [['本机已有 3 张票在跑', '排队中：本机已有 3 张票在跑'], ['starting on this host', '正在启动'], ['waiting for a free execution slot', '排队中']] as const) {
  test(`提交后在排队时写明在等什么（${queuedReason}）`, async ({ page }) => {
    await mock(page, { prep: 'human', queuedReason });
    await openTicket(page);
    await waiting(page).getByRole('button', { name: '确认并执行' }).click();
    await expect(page.getByText(`polyforge#291 已提交，${words}`, { exact: true })).toBeVisible();
    await expect(detail(page).locator('.work-status').first()).toHaveText('排队中');
  });
}

test('需要同意立项的票写明点了就是同意，提交时带上同意，不另勾选', async ({ page }) => {
  const { preps } = await mock(page, { prep: 'ai' });
  await openTicket(page);
  await expect(waiting(page)).toContainText('这张工单是 AI 建的，点击「确认并执行」即表示你同意执行。');
  await expect(waiting(page).getByRole('checkbox')).toHaveCount(0);
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  await expect.poll(() => preps).toEqual([{ ...submitted, approve: true }]);
});

test('管家替执行人建的修红票（带 claim_for）免同意，提交不带同意', async ({ page }) => {
  const { preps } = await mock(page, { prep: 'butler-claim' });
  await openTicket(page);
  await expect(waiting(page)).not.toContainText('同意执行');
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  await expect.poll(() => preps).toEqual([submitted]);
});

test('转就绪之前被拒：写明原因，票还在等你确认，再点一次就重试', async ({ page }) => {
  const error = 'polyforge#291 的验收缺 AC2 的命令';
  const { preps } = await mock(page, { prep: 'human', prepRefusals: [{ stage: 'before_ready', error }] });
  await openTicket(page);
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  await expect(waiting(page).getByText('未开始执行，工单未变动。原因见下，处理后可重试。')).toBeVisible();
  const original = waiting(page).locator('.work-prep-ready-original');
  await expect(original).toHaveText(error);
  const [button, reason] = await Promise.all([waiting(page).getByRole('button', { name: '确认并执行' }).boundingBox(), original.boundingBox()]);
  expect(reason!.y).toBeGreaterThan(button!.y + button!.height - 1);
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  await expect(page.getByText('polyforge#291 已开始执行')).toBeVisible();
  expect(preps).toEqual([submitted, submitted]);
});

test('转就绪之后被拒：票已就绪，原因还在，点「开跑」用同一个动作重试', async ({ page }) => {
  const error = '前置票 polyforge#290 还没完成';
  const { preps } = await mock(page, { prep: 'human', prepRefusals: [{ stage: 'after_ready', error }] });
  await openTicket(page);
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  const ready = detail(page).getByRole('group', { name: '待执行' });
  await expect(ready.getByText('工单已就绪，但启动失败。原因见下，可再次点击「执行」。')).toBeVisible();
  await expect(ready.locator('.work-prep-ready-original')).toHaveText(error);
  await expect(detail(page).locator('.work-status').first()).toHaveText('就绪');
  await ready.getByRole('button', { name: '执行', exact: true }).click();
  await expect(page.getByText('polyforge#291 已开始执行')).toBeVisible();
  await expect(ready).toHaveCount(0);
  expect(preps).toEqual([submitted, submitted]);
});

test('提交没有收到结果时说可能已经开跑，可以再点', async ({ page }) => {
  await mock(page, { prep: 'human' });
  await openTicket(page);
  await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 502, json: { ok: false, outcome: 'unknown', error: '主机没有回答。' } }), { times: 1 });
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  await expect(waiting(page).getByRole('alert')).toContainText('未收到结果，可能已开始执行');
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  await expect(page.getByText('polyforge#291 已开始执行')).toBeVisible();
});

test('提交时离开了这张票，被拒的原因用提示说出来', async ({ page }) => {
  const gate = Promise.withResolvers<void>();
  await mock(page, { prep: 'human', prepGate: gate.promise, prepRefusals: [{ stage: 'before_ready', error: '你没有权限确认这张票' }] });
  await openTicket(page);
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  await expect(waiting(page).getByRole('button', { name: '正在提交…' })).toBeDisabled();
  await list(page).getByRole('button', { name: /#284/ }).click();
  gate.resolve();
  await expect(page.getByText(/^polyforge#291：未开始执行，工单未变动。.*你没有权限确认这张票/)).toBeVisible();
});

test('主机有变化重读列表时：打开的详情、被拒的原因都还在，即使这张票已不在筛选结果里', async ({ page }) => {
  const { requests, setRow } = await mock(page, { prep: 'human', prepRefusals: [{ stage: 'before_ready', error: '验收缺命令' }] });
  await page.goto(url);
  await pickStatuses(page, ['等你确认']);
  const row = list(page).getByRole('button', { name: /#291/ });
  await row.click();
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  await expect(waiting(page)).toContainText('验收缺命令');
  setRow('wi_291', { status: 'running' });
  const reads = pageReads(requests).length;
  await page.getByRole('button', { name: '主机有变化' }).dispatchEvent('click');
  await expect.poll(() => pageReads(requests).length).toBeGreaterThan(reads);
  await expect(row).toHaveCount(0);
  await expect(detail(page).getByRole('heading', { name: '#291 默认关闭遥测' })).toBeVisible();
  await expect(waiting(page)).toContainText('验收缺命令');
});

test('主机有变化重读列表时：建工单里打了一半的字还在', async ({ page }) => {
  const { requests } = await mock(page, { create: 'ok' });
  await page.goto(url);
  const dialog = await openCreate(page);
  await dialog.getByRole('textbox', { name: '标题' }).fill('写到一半');
  await dialog.getByRole('textbox', { name: '目标' }).fill('还没写完的目标');
  const reads = pageReads(requests).length;
  await page.getByRole('button', { name: '主机有变化' }).dispatchEvent('click');
  await expect.poll(() => pageReads(requests).length).toBeGreaterThan(reads);
  await expect(dialog.getByRole('textbox', { name: '标题' })).toHaveValue('写到一半');
  await expect(dialog.getByRole('textbox', { name: '目标' })).toHaveValue('还没写完的目标');
});

test('重读详情失败时，详情和确认区留在原处，另外写明没读到', async ({ page }) => {
  await mock(page, { prep: 'human', prepRefusals: [{ stage: 'before_ready', error: '验收缺命令' }] });
  await openTicket(page);
  await expect(waiting(page)).toBeVisible();
  await page.route('**/api/polyforge/work-items/wi_291?*', route => route.fulfill({ status: 503, json: { error: '主机正忙。' } }), { times: 1 });
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  await expect(detail(page)).toContainText('主机正忙。');
  await expect(waiting(page)).toContainText('验收缺命令');
  await detail(page).getByRole('button', { name: '重试' }).click();
  await expect(detail(page)).not.toContainText('主机正忙。');
  await expect(waiting(page)).toContainText('验收缺命令');
});

test('草稿写明还没聊清楚，「在会话里聊」带着票号和标题新开会话', async ({ page }) => {
  await mock(page, { prep: 'human', prepStatus: 'draft', review: null });
  await openTicket(page);
  const draft = detail(page).getByRole('group', { name: '还没聊清楚' });
  await expect(draft).toContainText('先在会话里说清要做什么、怎么算做完，审查一遍后再由你确认执行。');
  await expect(draft.getByRole('region')).toHaveCount(0);
  await expect(draft.getByRole('button')).toHaveText(['在会话里聊']);
  await draft.getByRole('button', { name: '在会话里聊' }).click();
  await expect(page.getByRole('status', { name: '新会话' })).toHaveText(JSON.stringify([home,
    '请按 ticket-talk 技能和我聊工单 polyforge#291（AIHub public）：默认关闭遥测\n先读正文、评论和方案审查，再和我把它聊清楚。\n\n我想说的：']));
});

for (const [verdict, words] of [['revise', '改后通过'], ['reject', '退回']] as const) {
  test(`草稿的审查没过（${words}）时，详情里列出要改的点`, async ({ page }) => {
    await mock(page, { prep: 'human', prepStatus: 'draft', review: { verdict, text: `结论：${words}\n\n- 验收少了 390 宽的检查。` } });
    await openTicket(page);
    const points = detail(page).getByRole('group', { name: '还没聊清楚' }).getByRole('region', { name: '审查没过，要改的点' });
    await expect(points).toContainText(`结论：${words}`);
    await expect(points.getByRole('listitem')).toHaveText('验收少了 390 宽的检查。');
  });
}

test('免审查的票显示谁在哪天说的原话', async ({ page }) => {
  await mock(page, { prep: 'human', review: { verdict: 'waived', text: '免审查（2026-12-23，zhou）：这是改错字，不用审' } });
  await openTicket(page);
  await expect(waiting(page).getByRole('region', { name: '没有审查' })).toContainText('免审查（2026-12-23，zhou）：这是改错字，不用审');
  await expect(waiting(page).getByRole('button', { name: '确认并执行' })).toBeEnabled();
});

test('前置票失败退回来的票，确认区显示那条评论；之后又审过的就不再显示', async ({ page }) => {
  const comment = (id: string, body: string) => ({ id, author: 'polyforge', body, createdAt: at });
  const failed = comment('c1', '前置票 polyforge#290（失败） 不会再完成，本票转为等你确认。三个出口：解除依赖继续；一起取消；改方案。');
  const comments = { wi_291: [failed] };
  await mock(page, { prep: 'human', comments });
  await openTicket(page);
  const why = waiting(page).getByRole('region', { name: '前置工单没有完成' });
  await expect(why).toContainText('前置票 polyforge#290（失败） 不会再完成');
  comments.wi_291 = [failed, comment('c2', '做什么：关闭遥测上报。等你确认')];
  await openTicket(page);
  await expect(waiting(page)).toBeVisible();
  await expect(why).toHaveCount(0);
});

test('没有工作流的旧票不能直接开跑，写明先在会话里审查', async ({ page }) => {
  await mock(page, { prep: 'human', noLane: true, review: null });
  await openTicket(page);
  await expect(waiting(page)).toContainText('这张工单还没有工作流，无法执行：先在会话中审查一次，审查通过时会绑定。');
  await expect(waiting(page).getByRole('button')).toHaveText(['在会话里聊']);
});

test('没有三句说明的票，确认区显示票标题', async ({ page }) => {
  await mock(page, { prep: 'human', noBrief: true });
  await page.goto(url);
  const row = list(page).getByRole('button', { name: /#291/ });
  await expect(row).not.toContainText('做什么：');
  await row.click();
  await expect(waiting(page).locator('.work-prep-brief')).toHaveText('默认关闭遥测');
});

test('390 宽：列表行、确认区、被拒的原因和草稿都换行不溢出', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const review = { verdict: 'revise', text: `结论：改后通过\n\n- ${'a'.repeat(120)}` };
  const { setRow } = await mock(page, { prep: 'ai', longBrief: true, review, prepRefusals: [{ stage: 'before_ready', error: `验收缺命令 ${'b'.repeat(120)}` }] });
  await page.goto(url);
  const row = list(page).getByRole('button', { name: /#291/ });
  await expect(row).toContainText('做什么：先把涉及的每个仓库');
  await noOverflow(page, '.work-row-brief');
  await noOverflow(page, '.work-row[data-id="wi_291"]');
  await row.click();
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  await expect(waiting(page)).toContainText('验收缺命令');
  for (const part of ['.work-prep-brief', '.work-prep-review-text', '.work-prep-decision', '.work-detail', '.work-workspace']) await noOverflow(page, part);
  setRow('wi_291', { status: 'draft' });
  await openTicket(page);
  await expect(detail(page).getByRole('button', { name: '在会话里聊' })).toBeVisible();
  for (const part of ['.work-prep-review-text', '.work-prep-decision', '.work-detail', '.work-workspace']) await noOverflow(page, part);
});

test('App 把确认区接进工单页：三句说明、提交和「在会话里聊」都在', async ({ page }) => {
  const { preps } = await mock(page, { prep: 'human' });
  await page.goto(url + '?app=1');
  await page.getByRole('button', { name: '工单入口' }).click();
  await list(page).getByRole('button', { name: /#291/ }).click();
  await expect(waiting(page).locator('.work-prep-brief')).toHaveText('做什么：关闭遥测上报为什么：现在默认打开做完后：不再上报使用数据');
  await expect(waiting(page).getByRole('button', { name: '在会话里聊' })).toBeVisible();
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  await expect.poll(() => preps).toEqual([submitted]);
});

async function holdDetail(page: Page, id: string) {
  const gate = Promise.withResolvers<void>();
  await page.route(`**/api/polyforge/work-items/${id}?*`, async route => { await gate.promise; await route.fallback(); });
  return gate;
}

test('提交被接受后，重读完成之前不能再点一次', async ({ page }) => {
  const { preps } = await mock(page, { prep: 'human' });
  await openTicket(page);
  await expect(waiting(page)).toBeVisible();
  const gate = await holdDetail(page, 'wi_291');
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  await expect(page.getByText('polyforge#291 已开始执行')).toBeVisible();
  await expect(waiting(page).locator('.desktop-button[data-kind="primary"]')).toBeDisabled();
  await expect(waiting(page).locator('.desktop-button[data-kind="primary"]')).toHaveText('已提交');
  gate.resolve();
  await expect(waiting(page)).toHaveCount(0);
  expect(preps).toEqual([submitted]);
});

test('提交被接受后重读失败，按钮也不恢复', async ({ page }) => {
  await mock(page, { prep: 'human' });
  await openTicket(page);
  await expect(waiting(page)).toBeVisible();
  await page.route('**/api/polyforge/work-items/wi_291?*', route => route.fulfill({ status: 503, json: { error: '主机正忙。' } }));
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  await expect(detail(page)).toContainText('主机正忙。');
  await expect(waiting(page).locator('.desktop-button[data-kind="primary"]')).toBeDisabled();
});

test('换到别的项目或工作空间，打开的详情就关掉', async ({ page }) => {
  await mock(page, { prep: 'human' });
  await openTicket(page);
  await expect(waiting(page)).toBeVisible();
  await pickScope(page, 'lab.sandbox');
  await expect(detail(page)).toHaveText('从左侧选择一张工单。');
  await openTicket(page);
  await pickScope(page, 'public.web');
  await expect(detail(page)).toHaveText('从左侧选择一张工单。');
});

test('「在会话里建」选工作空间时又改了字，新会话带的是改过的字', async ({ page }) => {
  await mock(page, { create: 'ok' });
  await page.route('**/api/workspaces', route => route.fulfill({ json: { ...index,
    workspaces: [index.workspaces[0], { ...index.workspaces[0], path: '/workspace/two', name: 'two' }] } }));
  await page.goto(url);
  const dialog = await openCreate(page);
  await dialog.getByRole('textbox', { name: '标题' }).fill('旧标题');
  await dialog.getByRole('button', { name: '在会话里建' }).click();
  await expect(dialog.getByRole('group', { name: '选择在哪个工作空间开会话' })).toBeVisible();
  await dialog.getByRole('textbox', { name: '标题' }).fill('新标题');
  await dialog.getByRole('textbox', { name: '目标' }).fill('后来写的目标');
  await dialog.getByRole('button', { name: 'two', exact: true }).click();
  const opened = page.getByRole('status', { name: '新会话' });
  await expect(opened).toContainText('/workspace/two');
  await expect(opened).toContainText('新标题\\n后来写的目标');
  await expect(opened).not.toContainText('旧标题');
});

test('被拒时票已被别人退回草稿：草稿框里写明原因', async ({ page }) => {
  await mock(page, { prep: 'human', prepRefusals: [{ stage: 'before_ready', error: 'STATUS_CHANGED: 票已被改过', left: 'draft' }] });
  await openTicket(page);
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  const draft = detail(page).getByRole('group', { name: '还没聊清楚' });
  await expect(draft).toContainText('未开始执行，工单当前为草稿。原因见下。');
  await expect(draft.locator('.work-prep-ready-original')).toHaveText('STATUS_CHANGED: 票已被改过');
});

test('被拒时票已不用确认（例如被取消）：原因用提示说出来', async ({ page }) => {
  await mock(page, { prep: 'human', prepRefusals: [{ stage: 'before_ready', error: '票已取消', left: 'canceled' }] });
  await openTicket(page);
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  await expect(page.getByText('polyforge#291 未开始执行：票已取消')).toBeVisible();
  await expect(waiting(page)).toHaveCount(0);
});

test('前置票失败的票转就绪后又被退回：说明又回到等你确认，不叫人点没有的「开跑」', async ({ page }) => {
  await mock(page, { prep: 'human', prepRefusals: [{ stage: 'after_ready', error: 'polyforge#291 was not submitted', left: 'needs_owner' }] });
  await openTicket(page);
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  await expect(waiting(page)).toContainText('启动失败，工单已退回等你确认。原因见下。');
  await expect(waiting(page).locator('.work-prep-ready-original')).toHaveText('polyforge#291 was not submitted');
  await expect(waiting(page)).not.toContainText('已就绪');
  await expect(waiting(page).getByRole('button', { name: '确认并执行' })).toBeEnabled();
});

test('打开别的票以后，刚提交的那一行仍是新状态，也不再显示三句说明', async ({ page }) => {
  await mock(page, { prep: 'human' });
  await openTicket(page);
  await waiting(page).getByRole('button', { name: '确认并执行' }).click();
  const row = list(page).getByRole('button', { name: /#291/ });
  await expect(row.locator('.work-status')).toHaveText('运行中');
  await expect(row).not.toContainText('做什么：');
  await list(page).getByRole('button', { name: /#284/ }).click();
  await expect(detail(page).getByRole('group', { name: '还没聊清楚' })).toBeVisible();
  await expect(row.locator('.work-status')).toHaveText('运行中');
});

test('键盘提交被拒后，焦点回到能重试的按钮', async ({ page }) => {
  await mock(page, { prep: 'human', prepRefusals: [{ stage: 'before_ready', error: '验收缺命令' }, { stage: 'after_ready', error: '引擎没起来' }] });
  await openTicket(page);
  const confirm = waiting(page).getByRole('button', { name: '确认并执行' });
  await confirm.focus();
  await page.keyboard.press('Enter');
  await expect(waiting(page)).toContainText('验收缺命令');
  await expect(confirm).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(detail(page).getByRole('group', { name: '待执行' }).getByRole('button', { name: '执行', exact: true })).toBeFocused();
});

for (const [where, width, size] of [['手机', 390, button], ['平板', 820, { box: 44 }]] as const) test(`${where}上「确认并开跑」「开跑」「在会话里聊」${where === '手机' ? '高 32、' : ''}能点到 44`, async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width, height: 800 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  await mock(page, { prep: 'human', prepRefusals: [{ stage: 'after_ready', error: '引擎没起来' }] });
  await openTicket(page);
  const press = (name: string) => expectFinger(detail(page).getByRole('button', { name, exact: true }), size);
  await expect(waiting(page)).toBeVisible();
  await press('确认并执行');
  await press('在会话里聊');
  await waiting(page).getByRole('button', { name: '确认并执行' }).tap();
  await expect(detail(page).getByRole('group', { name: '待执行' })).toBeVisible();
  await press('执行');
  await context.close();
});

test('不能新建会话时，草稿写明为什么没有「在会话里聊」', async ({ page }) => {
  await mock(page, { prep: 'human', prepStatus: 'draft', review: null });
  await page.goto(`${url}?chat=none`);
  await list(page).getByRole('button', { name: /#291/ }).click();
  const draft = detail(page).getByRole('group', { name: '还没聊清楚' });
  await expect(draft).toContainText('当前暂不可新建会话，稍后此处会出现「在会话里聊」。');
  await expect(draft.getByRole('button')).toHaveCount(0);
});

test('前置被搁置：列表行带标记，详情写明是哪张前置工单在等人', async ({ page }) => {
  await mock(page, { parkedBlocker: true });
  await page.goto(url);
  const rowButton = list(page).getByRole('button', { name: /#292/ });
  await expect(rowButton.locator('.work-flag')).toHaveText('前置被搁置');
  await rowButton.click();
  await expect(detail(page).locator('.work-blocker-parked')).toContainText('前置工单 polyforge#290 已暂停等待处理');
  await list(page).getByRole('button', { name: /#286/ }).click();
  await expect(detail(page).locator('.work-blocker-parked')).toHaveCount(0);
});

test('建工单被拒绝时保留表单，显示拒绝说明，pf 的原因收在详情里', async ({ page }, testInfo) => {
  const { created } = await mock(page, { create: 'refused' });
  await page.goto(url);
  const dialog = await openCreate(page);
  await dialog.getByRole('textbox', { name: '标题' }).fill('登记一个设计问题');
  await dialog.getByRole('textbox', { name: '目标' }).fill('记录待定的设计问题。');
  await dialog.getByRole('combobox', { name: '工作流' }).selectOption('nope');
  await expect(dialog.getByText('仅在此主机上存在', { exact: false })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('client-work-create-custom-lane-1440x980.png') });
  await dialog.getByRole('button', { name: '建工单', exact: true }).click();
  const refusal = dialog.getByRole('alert');
  await expect(refusal.locator('p')).toHaveText('主机拒绝创建工单。');
  await refusal.getByText('详情').click();
  await expect(refusal.locator('pre')).toHaveText('CORE-400: bundle "nope" is not a lane of project polyforge');
  await expect(dialog.getByRole('textbox', { name: '标题' })).toHaveValue('登记一个设计问题');
  await dialog.getByRole('combobox', { name: '工作流' }).selectOption('');
  await dialog.getByRole('button', { name: '存为草稿', exact: true }).click();
  await expect(dialog).toBeHidden();
  const target = { workspace: home, profile: 'public', project: 'polyforge' };
  expect(created).toEqual([{ ...target, goal: '登记一个设计问题', content: '记录待定的设计问题。', bundle: 'nope' },
    { ...target, goal: '登记一个设计问题', content: '记录待定的设计问题。' }]);
});

test('建工单读不到工作流时只能存为草稿，说明原因并可重试', async ({ page }) => {
  const { created, requests } = await mock(page, { create: 'ok', workflowsFail: true });
  await page.goto(url);
  const dialog = await openCreate(page);
  const lane = dialog.getByRole('combobox', { name: '工作流' });
  await expect(dialog.getByRole('alert')).toContainText('无法读取工作流');
  await expect(lane.locator('option')).toHaveText(['先不选，存为草稿']);
  const reads = () => requests.filter(request => request.startsWith('GET /api/lanes')).length;
  expect(reads()).toBe(1);
  await dialog.getByRole('button', { name: '重新读取工作流' }).click();
  await expect.poll(reads).toBe(2);
  await dialog.getByRole('textbox', { name: '标题' }).fill('登记一个问题');
  await dialog.getByRole('textbox', { name: '目标' }).fill('先登记。');
  await dialog.getByRole('button', { name: '存为草稿', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(created).toEqual([{ workspace: home, profile: 'public', project: 'polyforge', goal: '登记一个问题', content: '先登记。' }]);
});

test('建工单结果未知：关闭对话框即重新读取工单列表，并留有刷新入口', async ({ page }) => {
  const { created, requests } = await mock(page, { create: 'unknown' });
  const reads = () => requests.filter(request => request === `GET /api/polyforge/work-items${scoped({ status: 'all' })}`).length;
  await page.goto(url);
  const dialog = await openCreate(page);
  await dialog.getByRole('combobox', { name: '工作流' }).selectOption('');
  await dialog.getByRole('textbox', { name: '标题' }).fill('检查发布说明');
  await dialog.getByRole('textbox', { name: '目标' }).fill('核对升级章节。');
  await dialog.getByRole('button', { name: '存为草稿', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('无法确认工单是否已创建，请刷新核对，勿重复提交。');
  await expect(dialog.getByRole('button', { name: '存为草稿', exact: true })).toBeDisabled();
  expect(reads()).toBe(1);
  await dialog.getByRole('button', { name: '关闭并刷新列表' }).click();
  await expect(dialog).toBeHidden();
  await expect(list(page).getByRole('button', { name: /#287/ })).toBeVisible();
  expect(reads()).toBe(2);
  const notice = page.locator('.work-notice');
  await expect(notice.getByRole('alert')).toHaveText('无法确认工单是否已创建，请核对列表，勿重复创建。');
  await notice.getByRole('button', { name: '刷新列表' }).click();
  await expect.poll(reads).toBe(3);
  expect(created).toHaveLength(1);
});

test('建工单回执无法读取时不停在「正在创建」，按结果未知处理', async ({ page }) => {
  await mock(page, { create: 'garbled' });
  await page.goto(url);
  const dialog = await openCreate(page);
  await dialog.getByRole('combobox', { name: '工作流' }).selectOption('');
  await dialog.getByRole('textbox', { name: '标题' }).fill('检查发布说明');
  await dialog.getByRole('textbox', { name: '目标' }).fill('核对升级章节。');
  await dialog.getByRole('button', { name: '存为草稿', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('无法确认工单是否已创建，请刷新核对，勿重复提交。');
  await expect(dialog.getByRole('button', { name: '存为草稿', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '关闭并刷新列表' })).toBeEnabled();
});

test('建工单进行中点 × 立即关闭：创建在后台完成，提示结果并刷新列表，不跳走也不假装已取消', async ({ page }, testInfo) => {
  const gate = Promise.withResolvers<void>();
  const { created } = await mock(page, { create: 'ok', createGates: [gate.promise] });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#286/ }).click();
  const dialog = await openCreate(page);
  await dialog.getByRole('combobox', { name: '工作流' }).selectOption('');
  await dialog.getByRole('textbox', { name: '标题' }).fill('检查发布说明');
  await dialog.getByRole('textbox', { name: '目标' }).fill('核对升级章节。');
  await dialog.getByRole('button', { name: '存为草稿', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '正在创建…' })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '取消' })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('client-work-create-pending.png') });
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(dialog).toBeHidden();
  gate.resolve();
  await expect(page.locator('.desktop-toast')).toHaveText('已创建 #287');
  await page.screenshot({ path: testInfo.outputPath('client-work-create-closed.png') });
  await expect(list(page).getByRole('button', { name: /#287/ })).toBeVisible();
  await expect(detail(page).getByRole('heading', { name: '#286 新 App 首期架构与最小闭环' })).toBeVisible();
  expect(created).toHaveLength(1);
});

test('建工单进行中按 Esc 或「取消」关闭：被拒绝时用错误提示说明原因、不重新打开，创建成功时提示已创建', async ({ page }) => {
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const { created } = await mock(page, { create: 'refused', createGates: gates.map(gate => gate.promise) });
  await page.goto(url);
  const dialog = await openCreate(page);
  await dialog.getByRole('textbox', { name: '标题' }).fill('登记一个设计问题');
  await dialog.getByRole('textbox', { name: '目标' }).fill('记录待定的设计问题。');
  await dialog.getByRole('combobox', { name: '工作流' }).selectOption('nope');
  await dialog.getByRole('button', { name: '建工单', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '正在创建…' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  gates[0].resolve();
  const refusal = page.getByRole('alert').filter({ hasText: '主机拒绝创建工单' });
  await expect(refusal).toHaveText('主机拒绝创建工单：CORE-400: bundle "nope" is not a lane of project polyforge');
  await expect(dialog).toHaveCount(0);

  await openCreate(page);
  await dialog.getByRole('combobox', { name: '工作流' }).selectOption('');
  await dialog.getByRole('textbox', { name: '标题' }).fill('登记一个设计问题');
  await dialog.getByRole('textbox', { name: '目标' }).fill('记录待定的设计问题。');
  await dialog.getByRole('button', { name: '存为草稿', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '正在创建…' })).toBeDisabled();
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toBeHidden();
  gates[1].resolve();
  await expect(page.locator('.desktop-toast')).toHaveText('已创建 #287');
  await expect(list(page).getByRole('button', { name: /#287/ })).toBeVisible();
  expect(created).toHaveLength(2);
});

test('工单链接只执行一次：再进工单页不会重选，也不清掉此后设的筛选', async ({ page }) => {
  await mock(page, { pane: true });
  await page.goto(url + '?app=1');
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  await jobs.getByRole('button', { name: /polyforge#286/ }).click();
  await conversation(page).getByRole('button', { name: '打开工单' }).click();
  await expect(detail(page).getByRole('heading', { name: '#286 新 App 首期架构与最小闭环' })).toBeVisible();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '记忆', exact: true }).click();
  await page.getByRole('button', { name: '工单入口' }).click();
  await expect(list(page).getByRole('button')).toHaveCount(4);
  await pickStatuses(page, ['已完成']);
  await expect(list(page).getByRole('button')).toHaveCount(1);
  await expect(detail(page)).toContainText('从左侧选择一张工单。');
  await subpage(page, '任务').click();
  await subpage(page, '工单').click();
  await expect(statusButton(page)).toHaveText('已完成');
  await expect(list(page).getByRole('button')).toHaveCount(1);
  await expect(detail(page)).toContainText('从左侧选择一张工单。');
});

test('点到别的工作空间的工单：工单页切到那个工作空间并打开它', async ({ page }) => {
  await mock(page, { elsewhere: true, team: { aboutWi: 'web#9', text: '请看 wi_9。' } });
  await page.goto(url + '?app=1');
  const team = page.getByRole('complementary', { name: '团队消息', exact: true });
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '团队消息', exact: true }).click();
  await team.getByRole('button', { name: '周遥', exact: true }).click();
  await team.getByRole('button', { name: 'wi_9', exact: true }).click();
  await expect(detail(page).getByRole('heading', { name: '#9 官网改版' })).toBeVisible();
  await expect(list(page).getByRole('button')).toHaveCount(1);
  await expect(page.locator('.work-notice')).toHaveCount(0);
});

test('点到列表里还没读到的旧工单：列表自己往下读到那一行，高亮并滚到眼前', async ({ page }) => {
  await mock(page, { more: 120, team: { aboutWi: 'polyforge#890', text: '请看 polyforge#890。' } });
  await page.goto(url + '?app=1');
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '团队消息', exact: true }).click();
  const team = page.getByRole('complementary', { name: '团队消息', exact: true });
  await team.getByRole('button', { name: '周遥', exact: true }).click();
  await team.locator('.team-messages-actions').getByRole('button', { name: 'polyforge#890', exact: true }).click();
  await expect(detail(page).getByRole('heading', { name: /批量工单 890/ })).toBeVisible();
  const row = list(page).getByRole('button', { name: /批量工单 890/ });
  await expect(row).toHaveAttribute('aria-pressed', 'true');
  await expect(row).toBeInViewport();
  const [box, pane] = [(await row.boundingBox())!, (await list(page).boundingBox())!];
  expect(Math.abs(box.y + box.height / 2 - pane.y - pane.height / 2)).toBeLessThan(box.height);
});

test('其他项目或不在此主机的工单链接给出提示，映射项目的链接照常选中', async ({ page }) => {
  await mock(page, { team: { aboutWi: 'other#7', text: '请看 wi_zz9 和 polyforge#286。' } });
  await page.goto(url + '?app=1');
  const team = page.getByRole('complementary', { name: '团队消息', exact: true });
  const tools = page.getByRole('group', { name: '工作区工具' });
  await tools.getByRole('button', { name: '团队消息', exact: true }).click();
  await team.getByRole('button', { name: '周遥', exact: true }).click();
  await team.locator('.team-messages-actions').getByRole('button', { name: 'other#7', exact: true }).click();
  const notice = page.locator('.work-notice');
  await expect(notice.getByRole('alert')).toHaveText('other#7 属于项目 other，工作空间「polyforge」未配置此项目。');
  await expect(detail(page)).toContainText('从左侧选择一张工单。');
  await tools.getByRole('button', { name: '团队消息', exact: true }).click();
  await team.getByRole('button', { name: 'wi_zz9', exact: true }).click();
  await expect(notice.getByRole('alert')).toHaveText('工作空间「polyforge」中没有工单 wi_zz9。');
  await team.getByRole('button', { name: 'polyforge#286', exact: true }).click();
  await expect(detail(page).getByRole('heading', { name: /#286/ })).toBeVisible();
  await expect(notice).toHaveCount(0);
});

test('在跑的工作流的票卡：编号、当前步骤与目标；点开步骤读派发设置，「打开工单」跳到工单页', async ({ page }, testInfo) => {
  await mock(page, { pane: true });
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  const card = jobs.getByRole('button', { name: /polyforge#286/ });
  await expect(card).toContainText('#286');
  await expect(card).toContainText('审查');
  await expect(card).toContainText('新 App 首期架构与最小闭环');
  await card.click();
  await expect(conversation(page).getByRole('heading', { name: /新 App 首期架构与最小闭环/ })).toBeVisible();
  await stepCell(page, '审查').click();
  const flyout = stepFlyout(page);
  await expect(flyout.locator('header')).toContainText('审查');
  const settings = flyout.getByRole('region', { name: '步骤设置' });
  await expect(settings.getByRole('table')).toHaveCount(0);
  await expect(settings.locator('[data-step]')).toHaveCount(1);
  await expect(settings.locator('[data-step="review"]')).toHaveAttribute('aria-current', 'step');
  await page.screenshot({ path: testInfo.outputPath('client-running-job-pane.png') });
  await conversation(page).getByRole('button', { name: '打开工单' }).click();
  await expect(detail(page).getByRole('heading', { name: '#286 新 App 首期架构与最小闭环' })).toBeVisible();
});

test('在跑的工作流把运行中的任务也列成票卡，详情可跳到任务页', async ({ page }) => {
  const { requests } = await mock(page, { pane: true });
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  await expect.poll(() => requests.filter(path => path === 'GET /api/polyforge/cards')).toHaveLength(1);
  const card = jobs.getByRole('button', { name: /^任务 task_0000000000002d81/ });
  await expect(card).toContainText('分析会话工作台的导航');
  await expect(card).toContainText('运行中');
  await expect(jobs.getByRole('button', { name: /^任务 / })).toHaveCount(1);
  await jobs.getByRole('button', { name: '刷新运行中的工作流', exact: true }).click();
  await expect.poll(() => requests.filter(path => path === 'GET /api/polyforge/cards')).toHaveLength(2);
  await card.click();
  const flyout = page.getByRole('dialog', { name: '运行详情 task_0000000000002d81' });
  await expect(flyout.getByRole('region', { name: '报告摘要' })).toContainText('暂无报告输出');
  await flyout.getByRole('button', { name: '在任务页查看', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '工作分类' }).getByRole('button', { name: '任务', exact: true }))
    .toHaveAttribute('aria-pressed', 'true');
  await expect(list(page, '任务').getByRole('button', { name: /分析会话工作台的导航/ })).toHaveAttribute('aria-pressed', 'true');
});

test('在跑的工作流任务详情读主机任务：开始时间、已运行用时与报告摘要', async ({ page }) => {
  const requests: string[] = [];
  await mock(page, { pane: true });
  await page.route(url => url.pathname === '/api/polyforge/tasks/task_0000000000002d81', route => {
    requests.push(new URL(route.request().url()).pathname + new URL(route.request().url()).search);
    return route.fulfill({ json: { task: {
      id: 'task_0000000000002d81', project: 'polyforge', goal: '分析会话工作台的导航', status: 'running', profile: 'public',
      startedAt: '2026-11-29T09:30:00Z', wallMs: 90_000, content: '已核对客户端与 AIHub 的边界。', model: 'claude:claude-opus-5-5:high',
    } } });
  });
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  await jobs.getByRole('button', { name: /^任务 task_0000000000002d81/ }).click();
  const flyout = page.getByRole('dialog', { name: '运行详情 task_0000000000002d81' });
  await expect(flyout.locator('.run-kv')).toContainText('开始时间');
  await expect(flyout.locator('.run-kv')).toContainText('已运行');
  await expect(flyout.locator('.run-kv')).toContainText('1 分 30 秒');
  await expect(flyout.getByRole('region', { name: '报告摘要' })).toContainText('已核对客户端与 AIHub 的边界。');
  expect(requests).toEqual(['/api/polyforge/tasks/task_0000000000002d81?profile=public']);
  await expect(flyout.getByRole('button', { name: '在任务页查看', exact: true })).toBeVisible();
});

test('在跑的工作流任务详情读取失败写一行原因，仍可「在任务页查看」', async ({ page }) => {
  await mock(page, { pane: true });
  await page.route(url => url.pathname === '/api/polyforge/tasks/task_0000000000002d81', route =>
    route.fulfill({ status: 503, json: { error: '读不到任务详情' } }));
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  await jobs.getByRole('button', { name: /^任务 task_0000000000002d81/ }).click();
  const flyout = page.getByRole('dialog', { name: '运行详情 task_0000000000002d81' });
  await expect(flyout.getByRole('alert')).toContainText('无法读取任务详情');
  await expect(flyout.getByRole('button', { name: '在任务页查看', exact: true })).toBeVisible();
});

test('在跑的工作流打开时读一次；面板打开时每 15 秒重读，面板关着时每 60 秒重读，页面在后台时不读', async ({ page }) => {
  await mock(page, { pane: true });
  let running = true;
  const reads = { cards: 0 };
  await page.route(url => url.pathname === '/api/polyforge/cards', route => {
    reads.cards++;
    return route.fulfill({ json: { cards: running ? [{
      key: 'wi:public:wi_286', wi: 'wi_286', profile: 'public', workspace: home, project: 'polyforge',
      slug: 'polyforge#286', status: 'running', group: 'running', step: 'review', goal: items[0].goal }] : [], failures: [] } });
  });
  const seen = () => ({ ...reads });
  const visibility = (state: 'hidden' | 'visible') => page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  await page.clock.install();
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  await expect(jobs.getByRole('button', { name: /polyforge#286/ })).toBeVisible();
  await expect.poll(seen).toEqual({ cards: 1 });

  running = false;
  await page.clock.fastForward(15_000);
  await expect.poll(seen).toEqual({ cards: 2 });
  await expect(jobs.getByText('暂无运行中的工作流', { exact: true })).toBeVisible();

  await jobs.getByRole('button', { name: '关闭运行中的工作流' }).click();
  await expect(jobs).toBeHidden();
  await page.clock.fastForward(45_000);
  await expect.poll(seen).toEqual({ cards: 2 });
  running = true;
  await page.clock.fastForward(15_000);
  await expect.poll(seen).toEqual({ cards: 3 });

  await visibility('hidden');
  running = false;
  await page.clock.fastForward(60_000);
  await expect.poll(seen).toEqual({ cards: 3 });
  await visibility('visible');
  await expect.poll(seen).toEqual({ cards: 4 });
  await page.getByRole('button', { name: '打开运行中的工作流', exact: true }).click();
  await expect(jobs.getByText('暂无运行中的工作流', { exact: true })).toBeVisible();
});

test('工单页运行区的步骤设置经主机连接读写', async ({ page }) => {
  const { overrides } = await mock(page, { pane: true, currentStep: 'merge' });
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  await jobs.getByRole('button', { name: /polyforge#286/ }).click();
  await conversation(page).getByRole('button', { name: '打开工单' }).click();
  const flyout = detail(page);
  const [detailBox, jobsBox] = await Promise.all([flyout.boundingBox(), jobs.boundingBox()]);
  await page.mouse.move(Math.round(Math.min(detailBox!.x + 60, jobsBox!.x - 20)), Math.round(detailBox!.y + 80));
  await page.mouse.wheel(Math.round(jobsBox!.width + 200), 0);
  await expect.poll(
    async () => page.locator('.shell-center-scroll').evaluate(node => node.scrollLeft),
  ).toBeGreaterThanOrEqual(Math.round(jobsBox!.width) - 1);
  await flyout.getByRole('tablist', { name: '步骤', exact: true }).getByRole('tab', { name: /^合并/ }).click();
  const settings = flyout.getByRole('region', { name: '步骤设置' });
  await expect(settings.locator('[data-step="merge"]')).toBeVisible();
  await settings.getByRole('button', { name: /^下一轮/ }).click();
  await expect(settings.locator('[data-step="merge"]')).toContainText('不用模型');
  await expect(settings.locator('[data-step="merge"] .pf-settings-candidates')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('client-running-job-dispatch.png') });
  await settings.getByRole('switch', { name: '跳过 合并', exact: true }).check();
  await expect(settings.locator('[data-step="merge"]').getByRole('status')).toHaveText('已设为跳过');
  await expect(settings.locator('[data-step="merge"]').getByRole('button', { name: /^下一轮/ })).toHaveText(/跳过/);
  expect(overrides).toEqual([{ wi: 'wi_286', profile: 'public', workspace: home, step: 'merge', action: 'skip' }]);
});

test('选中的工单行悬停时保持选中样式', async ({ page }) => {
  await mock(page);
  await page.goto(url);
  const rows = list(page).getByRole('button');
  await expect(rows).toHaveCount(4);
  const background = (locator: Locator) => locator.evaluate(element => getComputedStyle(element).backgroundColor);
  const [current, other] = [rows.nth(1), rows.nth(2)];
  await current.click();
  await expect(current).toHaveAttribute('aria-pressed', 'true');
  await other.hover();
  await current.evaluate(row => Promise.allSettled(row.getAnimations().map(fade => fade.finished)));
  const selected = await background(current);
  await expect.poll(() => background(other)).not.toBe('rgba(0, 0, 0, 0)');
  expect(await background(other)).not.toBe(selected);
  await current.hover();
  await expect.poll(() => background(current)).toBe(selected);
});

type Rect = { x: number; y: number; width: number; height: number };
const centerY = (rect: Rect) => rect.y + rect.height / 2;
const right = (rect: Rect) => rect.x + rect.width;

async function filterRow(page: Page, task: boolean) {
  const [toolbar, search, scope, detailPane] = await Promise.all([box(page, '.work-toolbar'), box(page, '.work-search'),
    scopeGroup(page).boundingBox(), page.locator('.work-detail').boundingBox()]);
  const dropdowns = task ? [] : (await Promise.all([typeSelect(page).boundingBox(), statusButton(page).boundingBox()])).map(part => part!);
  return { toolbar, search, scope: scope!, detail: detailPane, parts: [scope!, ...dropdowns, search] };
}

const statusButton = (page: Page) => page.getByRole('button', { name: /^工单状态：/ });
const statusGroup = (page: Page) => page.getByRole('group', { name: '工单状态' });
const typeSelect = (page: Page) => page.getByRole('button', { name: /^工单类型：/ });
async function pickStatuses(page: Page, labels: string[]) {
  if (await statusButton(page).getAttribute('aria-expanded') !== 'true') await statusButton(page).click();
  for (const label of labels) await statusGroup(page).getByRole('checkbox', { name: label, exact: true }).check();
  for (const name of statusNames.filter(label => !labels.includes(label))) {
    await statusGroup(page).getByRole('checkbox', { name, exact: true }).uncheck();
  }
  await page.keyboard.press('Escape');
}
const statusNames = ['等你答复', '没有进展，等你答复', '启动智能体没起来', '等你核对', '等你确认', '出错搁置', '运行中', '启动智能体启动中', '收尾中', '已暂停', '启动失败',
  '排队中', '就绪', '草稿', '已完成', '已取消', '失败'];
async function pickPreset(page: Page, name: '全部' | '进行中') {
  if (await statusButton(page).getAttribute('aria-expanded') !== 'true') await statusButton(page).click();
  const box = statusGroup(page).getByRole('checkbox', { name, exact: true });
  if (!await box.isChecked()) await box.check();
  await page.keyboard.press('Escape');
}

test('状态下拉多选：默认全部状态，可组合，主机按所选状态读一份列表；键盘、Esc 与读屏可用', async ({ page }, testInfo) => {
  const { requests } = await mock(page);
  await page.goto(url);
  const button = statusButton(page);
  await expect(button).toHaveText('状态');
  await expect(button).toHaveAccessibleName('工单状态：全部状态');
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await expect(list(page).getByRole('button')).toHaveCount(4);
  await button.click();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
  const group = statusGroup(page);
  await expect(group.locator('label')).toHaveText(['全部', '进行中', ...statusNames]);
  for (const name of statusNames) await expect(group.getByRole('checkbox', { name, exact: true })).toBeChecked();
  await expect(group.getByRole('checkbox', { name: '全部', exact: true })).toBeChecked();
  await expect(group.getByRole('checkbox', { name: '全部', exact: true })).toBeDisabled();
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-work-status-dropdown-1440x980.png') });
  await group.getByRole('checkbox', { name: '进行中', exact: true }).check();
  await expect(button).toHaveText('进行中');
  await expect(list(page).getByRole('button')).toHaveText([/#286/, /#280/, /#284/]);
  await group.getByRole('checkbox', { name: '草稿', exact: true }).uncheck();
  await expect(button).toHaveText('13 项');
  await expect(list(page).getByRole('button')).toHaveText([/#286/, /#280/]);
  await pickStatuses(page, ['运行中']);
  await expect(button).toHaveText('运行中');
  await expect(list(page).getByRole('button')).toHaveText([/#286.*运行中$/, /#280/]);
  await pickStatuses(page, ['运行中', '已完成']);
  await expect(button).toHaveText('2 项');
  await expect(list(page).getByRole('button')).toHaveText([/#286/, /#280/, /#285/]);
  await pickStatuses(page, ['已完成']);
  await expect(button).toHaveText('已完成');
  await expect(list(page).getByRole('button')).toHaveText([/#285/]);
  await button.click();
  await expect(group.getByRole('checkbox', { name: '已完成', exact: true })).toBeDisabled();
  await group.getByRole('checkbox', { name: '全部', exact: true }).check();
  await expect(button).toHaveText('状态');
  await expect(list(page).getByRole('button')).toHaveCount(4);
  await page.keyboard.press('Escape');
  await expect(group).toHaveCount(0);
  await expect(button).toBeFocused();
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Enter');
  await expect(group.getByRole('checkbox', { name: '进行中', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(group.getByRole('checkbox', { name: '等你答复', exact: true })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(group.getByRole('checkbox', { name: '等你答复', exact: true })).not.toBeChecked();
  await expect(button).toHaveText('16 项');
  await page.keyboard.press('Escape');
  await expect(button).toBeFocused();
  await button.click();
  await expect(group).toBeVisible();
  await page.locator('.work-content').click({ position: { x: 4, y: 4 } });
  await expect(group).toHaveCount(0);
  const statuses = pageReads(requests).map(line => new URL(line.slice(4), 'http://x').searchParams.get('status'));
  const rest = ['awaiting_answer', 'stuck', 'butler_down', 'awaiting_check', 'awaiting_analysis', 'parked', 'running', 'butler_starting', 'wrapping', 'paused', 'start_failed', 'queued',
    'ready'];
  expect(statuses).toEqual(['all', 'active', ...[0, 1, 2, 3, 4, 5, 6].map(from => rest.slice(from).join(',')),
    ...[8, 9, 10, 11, 12].map(from => ['running', ...rest.slice(from)].join(',')), 'running', 'running,done', 'done', 'all',
    [...rest.slice(1), 'draft', 'done', 'canceled', 'failed'].join(',')]);
});

test('工单行和详情显示主机给的显示状态，状态筛选项是新名字并按显示状态向主机读取', async ({ page }, testInfo) => {
  const { requests } = await mock(page, { displayStatuses: true });
  await page.goto(url);
  const expected = new Map([
    ['301', 'awaiting_answer'], ['302', 'paused'], ['303', 'wrapping'],
    ['305', 'awaiting_check'], ['306', 'awaiting_analysis'], ['308', 'queued'], ['309', 'ready'],
    ['310', 'parked'], ['311', 'draft'], ['312', 'done'], ['313', 'canceled'], ['314', 'failed'],
  ]);
  const labels = new Map([
    ['awaiting_answer', '等你答复'], ['paused', '已暂停'], ['wrapping', '收尾中'],
    ['awaiting_check', '等你核对'], ['awaiting_analysis', '等你确认'], ['queued', '排队中'], ['ready', '就绪'],
    ['parked', '出错搁置'], ['draft', '草稿'], ['done', '已完成'], ['canceled', '已取消'], ['failed', '失败'],
  ]);
  for (const [id, value] of expected) {
    const badge = list(page).getByRole('button', { name: new RegExp(`#${id}`) }).locator('.work-status');
    await expect(badge).toHaveText(labels.get(value)!);
    await expect(badge).toHaveAttribute('data-status', value);
  }
  await list(page).getByRole('button', { name: /#301/ }).click();
  await expect(detail(page).locator('.work-status')).toHaveText('等你答复');
  await expect(detail(page).locator('.work-status')).toHaveAttribute('data-status', 'awaiting_answer');
  for (const [value, label] of labels) {
    await pickStatuses(page, [label]);
    const status = new URL(pageReads(requests).at(-1)!.slice(4), 'http://x').searchParams.get('status');
    expect(status, label).toBe(value);
    await expect(list(page).getByRole('button').first().locator('.work-status')).toHaveText(label);
  }
  await pickStatuses(page, ['运行中']);
  await expect(list(page).getByRole('button')).toHaveText([/#286.*运行中$/, /#280.*运行中$/, /#304.*运行中$/]);
  await pickStatuses(page, ['等你答复', '已暂停']);
  await expect(list(page).getByRole('button')).toHaveText([/#301/, /#302/]);
  expect(new URL(pageReads(requests).at(-1)!.slice(4), 'http://x').searchParams.get('status')).toBe('awaiting_answer,paused');
});

test('等你核对的票：按它筛选，详情写明已经做完；「核对通过，关票」关掉它', async ({ page }) => {
  const { requests, preps } = await mock(page, { displayStatuses: true });
  await page.goto(url);
  await pickStatuses(page, ['等你核对']);
  await expect(list(page).getByRole('button')).toHaveText([/#305/]);
  expect(new URL(pageReads(requests).at(-1)!.slice(4), 'http://x').searchParams.get('status')).toBe('awaiting_check');
  await list(page).getByRole('button', { name: /#305/ }).click();
  const box = detail(page).getByRole('group', { name: '等你核对' });
  await expect(box.locator('p')).toHaveText([checkReason]);
  await expect(box.getByRole('button')).toHaveText(['核对通过，关工单']);
  await box.getByRole('button', { name: '核对通过，关工单' }).click();
  await expect(page.getByText('polyforge#305 已关工单')).toBeVisible();
  await expect(detail(page).locator('.work-status')).toHaveText('已完成');
  await expect(box).toHaveCount(0);
  expect(preps).toEqual([{ wi: 'wi_305', profile: 'public', workspace: home, action: 'close' }]);
});

test('等你核对的票关不掉：按钮下写明原因，可以再点；票已经变了就用提示说', async ({ page }) => {
  const children = '这张票还有没结束的子票，子票都结束后才能关', moved = '这张票已经变了，不再等你核对，没有关；刷新后再看';
  const { setRow } = await mock(page, { displayStatuses: true, prepRefusals: [{ error: children }, { error: moved }] });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#305/ }).click();
  const box = detail(page).getByRole('group', { name: '等你核对' }), close = box.getByRole('button', { name: '核对通过，关工单' });
  await close.click();
  await expect(box.getByRole('alert')).toHaveText(`没有关工单：${children}`);
  await expect(close).toBeFocused();
  setRow('wi_305', { displayStatus: 'ready', displayReason: '没有工作流，无法执行：需先在会话中审查一次' });
  await close.click();
  await expect(page.getByText(`polyforge#305 没有关工单：${moved}`)).toBeVisible();
  await expect(detail(page).getByRole('group', { name: '暂不可执行' })).toContainText('没有工作流');
});

test('等你核对的票关票：被拒而它已经在跑，提示写明没有关；没收到结果而它已经关掉，当作关成功', async ({ page }) => {
  const error = '这张票带着工作流，由工作流收尾，不能在这里关';
  const { setRow } = await mock(page, { displayStatuses: true, prepRefusals: [{ error }] });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#305/ }).click();
  const box = detail(page).getByRole('group', { name: '等你核对' }), close = box.getByRole('button', { name: '核对通过，关工单' });
  setRow('wi_305', { status: 'running', displayStatus: 'running', displayReason: undefined });
  await close.click();
  await expect(page.getByText(`polyforge#305 没有关工单：${error}`)).toBeVisible();
  await expect(box).toHaveCount(0);
  setRow('wi_305', { status: 'ready', displayStatus: 'awaiting_check', displayReason: checkReason });
  await page.reload();
  await list(page).getByRole('button', { name: /#305/ }).click();
  await expect(close).toBeVisible();
  setRow('wi_305', { status: 'done', displayStatus: 'done', displayReason: undefined });
  await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 502, json: { ok: false, outcome: 'unknown', error: '主机没有回应。' } }));
  await close.click();
  await expect(page.getByText('polyforge#305 已关工单')).toBeVisible();
  await expect(box).toHaveCount(0);
});

test('手机 390 宽打开状态筛选菜单不溢出且菜单可滚动', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mock(page, { displayStatuses: true });
  await page.goto(url);
  await statusButton(page).click();
  const group = statusGroup(page);
  await expect(group).toBeVisible();
  await expect(statusButton(page)).toHaveAttribute('aria-expanded', 'true');
  await noOverflow(page, '.work-workspace');
  const popup = await group.boundingBox();
  expect(popup!.x).toBeGreaterThanOrEqual(0);
  expect(popup!.x + popup!.width).toBeLessThanOrEqual(390);
  expect(popup!.y).toBeGreaterThanOrEqual(0);
  expect(popup!.y + popup!.height).toBeLessThanOrEqual(844);
  const scroll = await group.evaluate(element => ({ height: element.clientHeight, content: element.scrollHeight }));
  expect(scroll.content).toBeGreaterThan(scroll.height);
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-phone-work-status-dropdown-390x844.png') });
});

test('工单行标题最多两行，超出以省略号收尾，完整标题在悬停提示中', async ({ page }, testInfo) => {
  await mock(page, { long: true });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(url);
  const title = list(page).getByRole('button', { name: /#77/ }).locator('.work-row-title');
  await expect(title).toHaveAttribute('title', longGoal);
  const { height, lineHeight, clipped } = await title.evaluate(element => ({ height: element.getBoundingClientRect().height,
    lineHeight: parseFloat(getComputedStyle(element).lineHeight), clipped: element.scrollHeight > element.clientHeight + 1 }));
  expect(height).toBeLessThanOrEqual(2 * lineHeight + 1);
  expect(height).toBeGreaterThan(1.5 * lineHeight);
  expect(clipped).toBe(true);
  const short = list(page).getByRole('button', { name: /#284/ }).locator('.work-row-title');
  expect(await short.evaluate(element => element.getBoundingClientRect().height)).toBeLessThanOrEqual(
    await short.evaluate(element => parseFloat(getComputedStyle(element).lineHeight)) + 1);
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-work-title-clamp-1280x800.png') });
});

async function memoryFiltersFit(page: Page) {
  expect((await box(page, '.memory-filters')).height).toBeLessThan((await box(page, '.memory-search')).height + 2);
  await noOverflow(page, '.memory-filters');
  await noOverflow(page, '.memory-workspace');
}

test('记忆列表栏与工单列表栏同宽（1280/1440/1920），筛选条一行不溢出（手机 390 也是）', async ({ page }) => {
  await mock(page);
  for (const width of [1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(url);
    await expect(list(page).getByRole('button').first()).toBeVisible();
    const work = await box(page, '.work-list');
    await page.goto(url + '?view=memory');
    await expect(list(page, '记忆').getByRole('button').first()).toBeVisible();
    const memory = await box(page, '.memory-list');
    expect(Math.abs(memory.x - work.x), `x at ${width}`).toBeLessThan(0.5);
    expect(Math.abs(memory.width - work.width), `width at ${width}`).toBeLessThan(0.5);
    await memoryFiltersFit(page);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await memoryFiltersFit(page);
});

test('记忆筛选条：项目、记忆类型下拉在前，搜索框在后；类型按标签筛选已读到的页并继续翻页', async ({ page }, testInfo) => {
  const { requests } = await mock(page, { long: true });
  const typed = [
    { id: 'design', title: '会话面板设计', type: 'doc.design' }, { id: 'wrap', title: 'polyforge#280 总结', type: 'experience.wrap' },
    { id: 'debug', title: '排查 pf 超时', type: 'experience.debug' }, { id: 'fact', title: '主机内存上限', type: 'fact.plan' },
    { id: 'other-doc', title: '其他文档', type: 'doc.other' }, { id: 'custom', title: '自定义类型', type: 'notes.custom' },
    ...Array.from({ length: 30 }, (_, index) => ({ id: `design-${index}`, title: `设计笔记 ${index}`, type: 'doc.design' })),
    { id: 'rule', title: '界面文字用中文', type: 'rule.ui' },
  ].map(row => ({ ...row, project: 'polyforge', updatedAt: '2026-11-29T12:00:00Z' }));
  await page.route(url => url.pathname === '/api/memory', route => {
    const { searchParams } = new URL(route.request().url());
    const from = Number(searchParams.get('cursor') ?? 0);
    const rows = typed.filter(row => row.project === searchParams.get('project'));
    return route.fulfill({ json: { items: rows.slice(from, from + 10), ...(from + 10 < rows.length ? { nextCursor: String(from + 10) } : {}) } });
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(url + '?view=memory');
  const rows = list(page, '记忆').locator('.memory-row');
  await expect(rows).toHaveCount(20);
  await expect(list(page, '记忆').getByRole('button', { name: '加载更多记忆' })).toBeAttached();
  const select = memoryTypeButton(page);
  await select.click();
  await expect(page.getByRole('group', { name: '记忆类型' }).locator('label'))
    .toHaveText(['全部类型', '设计', '评审', '决策', '审计', '模块地图', '工单总结', '经验', '事实', '方法论', '规则']);
  await page.keyboard.press('Escape');
  const filters = await box(page, '.memory-filters');
  const listBox = await box(page, '.memory-list');
  const parts = (await Promise.all([scopeGroup(page).boundingBox(), select.boundingBox(), page.locator('.memory-search').boundingBox()]))
    .map(part => part!);
  for (const part of parts) expect(Math.abs(centerY(part) - centerY(parts[0]))).toBeLessThan(2);
  for (let at = 1; at < parts.length; at++) expect(parts[at].x).toBeGreaterThanOrEqual(right(parts[at - 1]) - 0.5);
  expect(Math.abs(right(parts[2]) - right(listBox))).toBeLessThan(1);
  expect(Math.abs(filters.x - listBox.x)).toBeLessThan(1);
  await pickProject(page, `public.${longProject}`, 'polyforge');
  await noOverflow(page, '.memory-filters');
  await noOverflow(page, '.memory-workspace');
  expect((await box(page, '.memory-search')).width).toBeLessThan(collapsedWidth);
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-memory-toolbar-long-project-1280x800.png') });
  await pickProject(page, 'public.polyforge', 'polyforge');
  await expect(rows).toHaveCount(20);
  await pickChoice(select, '记忆类型', '规则');
  await expect(rows).toHaveText([/界面文字用中文/]);
  await expect(list(page, '记忆').locator('.list-end')).toHaveText('已全部加载');
  await expect(detail(page, '记忆').getByRole('heading')).toHaveText('界面文字用中文');
  await pickChoice(select, '记忆类型', '经验');
  await expect(rows).toHaveText([/排查 pf 超时/]);
  await pickChoice(select, '记忆类型', '工单总结');
  await expect(rows).toHaveText([/polyforge#280 总结/]);
  await pickChoice(select, '记忆类型', '设计');
  await expect(rows).toHaveCount(31);
  await expect(rows.first()).toContainText('会话面板设计');
  await pickChoice(select, '记忆类型', '评审');
  await expect(list(page, '记忆')).toContainText('没有匹配的记忆');
  await pickChoice(select, '记忆类型', '全部类型');
  await expect(rows).toHaveCount(37);
  expect(requests.filter(line => line.startsWith('GET /api/memory?')).every(line => !line.includes('type='))).toBe(true);
});

test('筛选条只在列表栏上方：一行，下拉在前、搜索框占满余宽；详情栏与之顶齐，手机同样一行且不横向溢出', async ({ page }, testInfo) => {
  await mock(page);
  await page.goto(url);
  await expect(list(page).getByRole('button')).toHaveCount(4);
  expect(await projectChoices(page)).toEqual({ polyforge: ['全部项目', 'public.polyforge', 'lab.sandbox'], web: ['全部项目', 'public.web'] });
  await expect(projectButton(page)).toHaveText('polyforge · 全部项目');
  const inRow = (row: Awaited<ReturnType<typeof filterRow>>) => {
    for (const part of row.parts) {
      expect(Math.abs(centerY(part) - centerY(row.search))).toBeLessThan(2);
      expect(part.x).toBeGreaterThanOrEqual(row.toolbar.x - 0.5);
      expect(right(part)).toBeLessThanOrEqual(right(row.toolbar) + 0.5);
    }
    for (let at = 1; at < row.parts.length; at++) expect(row.parts[at].x).toBeGreaterThanOrEqual(right(row.parts[at - 1]) - 0.5);
    expect(Math.abs(right(row.search) - right(row.toolbar))).toBeLessThan(1);
    expect(row.toolbar.height).toBeLessThan(row.search.height + 2);
  };

  for (const task of [false, true]) {
    if (task) {
      await subpage(page, '任务').click();
      await expect(list(page, '任务').getByRole('button')).toHaveCount(3);
    }
    const row = await filterRow(page, task);
    const listBox = await box(page, '.work-list');
    inRow(row);
    expect(Math.abs(row.toolbar.x - listBox.x)).toBeLessThan(1);
    expect(Math.abs(right(row.toolbar) - right(listBox))).toBeLessThan(1);
    expect(right(row.toolbar)).toBeLessThan(row.detail!.x);
    expect(Math.abs(row.detail!.y - row.toolbar.y)).toBeLessThan(1);
    await page.screenshot({ path: testInfo.outputPath(`client-${task ? 'task' : 'work'}-filters-1440x980.png`) });
  }

  await page.setViewportSize({ width: 390, height: 844 });
  for (const task of [true, false]) {
    if (!task) await subpage(page, '工单').click();
    await expect(list(page, task ? '任务' : '工单')).toBeVisible();
    inRow(await filterRow(page, task));
    await noOverflow(page, '.work-toolbar');
    await noOverflow(page, '.work-workspace');
    await page.screenshot({ path: testInfo.outputPath(`client-phone-${task ? 'task' : 'work'}-filters-390x844.png`) });
  }
});

const projectButton = (page: Page) => scopeButton(page);
const projectMenu = (page: Page) => scopeMenu(page);
const pickProject = (page: Page, label: string, workspace?: string) => pickScope(page, label, { workspace });
const projectChoices = (page: Page) => scopeChoices(page);
const workTypeButton = (page: Page) => page.getByRole('button', { name: /^工单类型：/ });
const memoryTypeButton = (page: Page) => page.getByRole('button', { name: /^记忆类型：/ });
async function pickChoice(button: Locator, name: string, label: string) {
  const page = button.page();
  if (await button.getAttribute('aria-expanded') !== 'true') await button.click();
  await page.getByRole('group', { name, exact: true }).getByRole('radio', { name: label, exact: true }).click();
  await expect(page.getByRole('group', { name, exact: true })).toHaveCount(0);
}
async function visibleChars(locator: Locator) {
  return locator.evaluate(element => {
    const style = getComputedStyle(element);
    const room = element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const context = document.createElement('canvas').getContext('2d')!;
    context.font = style.font;
    const text = element.textContent ?? '';
    if (context.measureText(text).width <= room) return text.length;
    let count = 0;
    while (count < text.length && context.measureText(`${text.slice(0, count + 1)}…`).width <= room) count++;
    return count;
  });
}
const collapsedWidth = 32;

test('项目下拉：工作空间与 AIHub·项目合为一个，按工作空间分组；收起时显示项目名，长名在 1280/1440/1920 至少 6 个字符可见，不溢出；键盘可选', async ({ page }, testInfo) => {
  const { requests } = await mock(page, { long: true });
  for (const width of [1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(url);
    await expect(list(page).getByRole('button', { name: /#\d+/ }).first()).toBeVisible();
    await expect(scopeGroup(page).getByRole('combobox')).toHaveCount(0);
    await expect(projectButton(page)).toHaveText('polyforge · 全部项目');
    await expect(projectButton(page)).toHaveAccessibleName('项目：polyforge · 全部项目');
    if (width === 1280) {
      expect(await projectChoices(page)).toEqual({
        polyforge: ['全部项目', 'public.polyforge', 'lab.sandbox', `public.${longProject}`], web: ['全部项目', 'public.web'] });
    }
    await pickProject(page, `public.${longProject}`, 'polyforge');
    await expect(list(page).getByRole('button', { name: /#77/ })).toBeVisible();
    const button = projectButton(page);
    await expect(button).toHaveText(longProject);
    await expect(button).toHaveAttribute('title', `polyforge · public.${longProject}`);
    await expect(button).toHaveAccessibleName(`项目：polyforge · public.${longProject}`);
    expect(await visibleChars(button), `visible characters at ${width}`).toBeGreaterThanOrEqual(6);
    const toolbar = await box(page, '.work-toolbar');
    const parts = (await Promise.all([button.boundingBox(), workTypeButton(page).boundingBox(), statusButton(page).boundingBox(),
      page.locator('.work-search').boundingBox()])).map(part => part!);
    for (const part of parts) {
      expect(Math.abs(centerY(part) - centerY(parts[0]))).toBeLessThan(2);
      expect(part.x).toBeGreaterThanOrEqual(toolbar.x - 0.5);
      expect(right(part)).toBeLessThanOrEqual(right(toolbar) + 0.5);
    }
    for (let at = 1; at < parts.length; at++) expect(parts[at].x).toBeGreaterThanOrEqual(right(parts[at - 1]) - 0.5);
    await noOverflow(page, '.work-toolbar');
    await noOverflow(page, '.work-workspace');
    await page.mouse.move(1, 1);
    await page.screenshot({ path: testInfo.outputPath(`e2-work-long-project-${width}x800.png`) });
  }
  await projectButton(page).focus();
  await page.keyboard.press('Enter');
  await expect(projectMenu(page).getByRole('radio', { name: `public.${longProject}` })).toBeFocused();
  await expect(projectMenu(page).getByRole('radio', { name: `public.${longProject}` })).toBeChecked();
  await page.keyboard.press('ArrowDown');
  await expect(projectMenu(page).getByRole('group', { name: 'web' }).getByRole('radio', { name: '全部项目' })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(projectMenu(page)).toHaveCount(0);
  await expect(projectButton(page)).toBeFocused();
  await expect(projectButton(page)).toHaveText('web');
  await expect(list(page)).toContainText('没有匹配的工单');
  expect(requests.at(-1)).toBe(`GET /api/polyforge/work-items?${new URLSearchParams({ workspace: '/workspace/web', profile: 'public', project: 'web', status: 'all' })}`);
  await page.keyboard.press('ArrowDown');
  await expect(projectMenu(page).getByRole('radio', { name: 'public.web' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(projectMenu(page)).toHaveCount(0);
  await expect(projectButton(page)).toBeFocused();
  await pickProject(page, '全部项目', 'polyforge');
  await expect(projectButton(page)).toHaveText('polyforge · 全部项目');
  await expect(list(page).getByRole('button', { name: /#\d+/ }).first()).toBeVisible();
});

test('类型收起时：未筛选只写「类型」，筛选后显示所选值；记忆类型同样', async ({ page }) => {
  await mock(page);
  await page.goto(url);
  await expect(list(page).getByRole('button')).toHaveCount(4);
  const type = workTypeButton(page);
  await expect(type).toHaveText('类型');
  await expect(type).toHaveAccessibleName('工单类型：全部类型');
  await type.click();
  await expect(page.getByRole('group', { name: '工单类型' }).locator('label')).toHaveText(['全部类型', '普通', 'Epic', '登记']);
  await expect(page.getByRole('group', { name: '工单类型' }).getByRole('radio', { name: '全部类型' })).toBeChecked();
  await pickChoice(type, '工单类型', 'Epic');
  await expect(type).toHaveText('Epic');
  await expect(type).toHaveAccessibleName('工单类型：Epic');
  await expect(list(page).getByRole('button')).toHaveText([/#280/]);
  await pickChoice(type, '工单类型', '全部类型');
  await expect(type).toHaveText('类型');

  await page.goto(url + '?view=memory');
  await expect(list(page, '记忆').getByRole('button').first()).toBeVisible();
  const memoryType = memoryTypeButton(page);
  await expect(memoryType).toHaveText('类型');
  await expect(memoryType).toHaveAccessibleName('记忆类型：全部类型');
  await pickChoice(memoryType, '记忆类型', '设计');
  await expect(memoryType).toHaveText('设计');
  await expect(memoryType).toHaveAccessibleName('记忆类型：设计');
});

test('窄列表栏的搜索收成放大镜：点击、Tab 聚焦或按 / 展开占满一行，Esc 或空着失焦收起，有文字保持展开；宽栏一直展开', async ({ page }, testInfo) => {
  await mock(page);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(url);
  await expect(list(page).getByRole('button')).toHaveCount(4);
  const search = page.getByRole('searchbox', { name: '搜索工单、项目或编号' });
  const field = page.locator('.work-search');
  const width = async () => (await box(page, '.work-search')).width;
  const oneRow = async () => {
    const toolbar = await box(page, '.work-toolbar');
    expect(toolbar.height).toBeLessThan((await box(page, '.work-search')).height + 2);
    await noOverflow(page, '.work-toolbar');
    await noOverflow(page, '.work-workspace');
  };
  expect(await width()).toBeLessThan(collapsedWidth);
  await expect(search).toHaveAttribute('aria-keyshortcuts', '/');
  await oneRow();
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('e2-work-search-collapsed-1280x800.png') });
  await field.click();
  await expect(search).toBeFocused();
  expect(await width()).toBeGreaterThanOrEqual(149);
  await oneRow();
  await expect(projectButton(page)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('e2-work-search-open-1280x800.png') });
  await page.keyboard.press('Escape');
  await expect(search).toBeFocused();
  expect(await width()).toBeLessThan(collapsedWidth);
  await page.keyboard.type('286');
  expect(await width()).toBeGreaterThanOrEqual(149);
  await expect(list(page).getByRole('button')).toHaveText([/#286/]);
  await page.locator('.work-content').click({ position: { x: 4, y: 4 } });
  await expect(search).not.toBeFocused();
  expect(await width()).toBeGreaterThanOrEqual(149);
  await search.focus();
  await page.keyboard.press('Escape');
  await expect(search).toHaveValue('');
  await expect(list(page).getByRole('button')).toHaveCount(4);
  expect(await width()).toBeGreaterThanOrEqual(149);
  await page.locator('.work-content').click({ position: { x: 4, y: 4 } });
  expect(await width()).toBeLessThan(collapsedWidth);
  await statusButton(page).focus();
  await page.keyboard.press('Tab');
  await expect(search).toBeFocused();
  expect(await width()).toBeGreaterThanOrEqual(149);
  await page.keyboard.press('Shift+Tab');
  await expect(statusButton(page)).toBeFocused();
  expect(await width()).toBeLessThan(collapsedWidth);
  await page.locator('.work-content').click({ position: { x: 4, y: 4 } });
  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  expect(await width()).toBeGreaterThanOrEqual(149);
  for (const [viewport, open] of [[1440, false], [1920, true]] as const) {
    await page.setViewportSize({ width: viewport, height: 800 });
    await page.goto(url);
    await expect(list(page).getByRole('button')).toHaveCount(4);
    if (open) expect(await width(), `${viewport}`).toBeGreaterThanOrEqual(149);
    else expect(await width(), `${viewport}`).toBeLessThan(collapsedWidth);
    await oneRow();
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(url);
  await subpage(page, '任务').click();
  await expect(list(page, '任务').getByRole('button')).toHaveCount(3);
  expect(await width()).toBeGreaterThan(90);
  await page.goto(url + '?view=memory');
  await expect(list(page, '记忆').getByRole('button').first()).toBeVisible();
  const memorySearch = page.getByRole('searchbox', { name: '搜索记忆标题或正文' });
  expect((await box(page, '.memory-search')).width).toBeLessThan(collapsedWidth);
  await page.locator('.memory-search').click();
  await expect(memorySearch).toBeFocused();
  expect((await box(page, '.memory-search')).width).toBeGreaterThanOrEqual(149);
  await noOverflow(page, '.memory-filters');
  await page.keyboard.press('Escape');
  expect((await box(page, '.memory-search')).width).toBeLessThan(collapsedWidth);
});

test('工作空间与 AIHub·项目筛选决定工单与任务的读取范围', async ({ page }) => {
  const { requests } = await mock(page);
  await page.goto(url);
  await expect(list(page).getByRole('button')).toHaveCount(4);
  await expect(projectButton(page)).toHaveText('polyforge · 全部项目');
  await pickProject(page, '全部项目', 'web');
  await expect(list(page).locator('.work-note')).toHaveText('暂无工单这里显示工单的进度与交付。');
  await expect(projectButton(page)).toHaveText('web · 全部项目');
  await subpage(page, '任务').click();
  await expect(list(page, '任务').locator('.work-note')).toHaveText('暂无任务这里显示一次性任务的状态与报告。');
  const web = `?${new URLSearchParams({ workspace: '/workspace/web' })}`;
  expect(requests).toEqual([`GET /api/polyforge/work-items${scoped({ status: 'all' })}`, `GET /api/polyforge/work-items${web}&status=all`, `GET /api/polyforge/tasks${web}`]);
  await page.goto(`${url}?scope=none`);
  await expect(projectButton(page)).toHaveText('polyforge · 全部项目');
  await expect(list(page).getByRole('button')).toHaveCount(4);
});






test('在跑的工作流是全局视图：读取不带工作空间，步骤对话也按 AIHub 读', async ({ page }) => {
  const { requests, transcripts } = await mock(page, { pane: true });
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  await jobs.getByRole('button', { name: /polyforge#286/ }).click();
  await stepCell(page, '审查').click();
  const flyout = stepFlyout(page);
  await expect(flyout.getByRole('region', { name: '步骤设置' })).toBeVisible();
  const pane = () => requests.filter(request => /\/api\/polyforge\/(cards|run|override|transcript)/.test(request));
  await expect.poll(pane).toEqual(expect.arrayContaining(['GET /api/polyforge/cards', 'GET /api/polyforge/runs/wi_286?hub=public&project=polyforge',
    'GET /api/polyforge/override?wi=wi_286&profile=public']));
  expect(pane().some(request => request.includes('workspace='))).toBe(false);
  await expect(flyout.getByText('步骤正在审查')).toBeVisible();
  expect(requests).toContain('GET /api/sessions/step-review?tail=20');
  const record = flyout.getByRole('region', { name: '步骤记录' });
  await expect(record.getByLabel('消息', { exact: true })).toHaveCount(0);
  await expect(record.getByRole('button', { name: /会话权限|选择模型|选择 Harness|发送/ })).toHaveCount(0);
  expect(transcripts).toHaveLength(0);
});

test('工单链接不在当前 AIHub·项目筛选内时，先恢复全部；已结束的工单不在列表里，按编号单独读取后打开', async ({ page }) => {
  const { requests } = await mock(page, { team: { aboutWi: 'sandbox#285', text: '请看 sandbox#285。' } });
  await page.goto(url + '?app=1');
  await page.getByRole('button', { name: '工单入口' }).click();
  await pickPreset(page, '进行中');
  await pickProject(page, 'public.polyforge', 'polyforge');
  await expect(list(page).getByRole('button')).toHaveCount(2);
  const team = page.getByRole('complementary', { name: '团队消息', exact: true });
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '团队消息', exact: true }).click();
  await team.getByRole('button', { name: '周遥', exact: true }).click();
  await team.locator('.team-messages-actions').getByRole('button', { name: 'sandbox#285', exact: true }).click();
  await expect(detail(page).getByRole('heading', { name: '#285 干净环境部署验证' })).toBeVisible();
  await expect(detail(page)).toContainText('工单正文由主机返回。');
  await expect(projectButton(page)).toHaveText('polyforge · 全部项目');
  await expect(list(page).getByRole('button', { name: /#285/ })).toHaveCount(0);
  expect(requests).toContain(`GET /api/polyforge/work-items/${encodeURIComponent('sandbox#285')}?profile=lab`);
  await expect(page.locator('.work-notice')).toHaveCount(0);
});

async function recordCopies(page: Page) {
  await page.evaluate(() => {
    const copies: string[] = [];
    (window as unknown as { copies: string[] }).copies = copies;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copies.push(text); } } });
  });
  return () => page.evaluate(() => (window as unknown as { copies: string[] }).copies);
}

const failure = { reason: 'public·polyforge：pf 返回 CORE-404：project polyforge not found。', detail: ['public·polyforge', '步骤：读取工单队列',
  '命令：pf --profile public --json queue --project polyforge --status queued', '时限：65 秒', '错误码：CORE-404',
  '信息：project polyforge not found', '退出码：1', '--- pf 输出末尾 ---', 'pf: queue: token=***'].join('\n') };

test('读取失败时原句下显示主机的原因，「复制详情」复制原因与详情：工单页、任务页与右栏', async ({ page }) => {
  await mock(page, { pane: true });
  await page.route(url => ['/api/polyforge/work-items', '/api/polyforge/tasks', '/api/polyforge/cards'].includes(url.pathname), route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/polyforge/cards') return route.fulfill({ json: { cards: null, error: '无法读取运行工单。',
      failures: [{ profile: 'public', project: 'polyforge', reason: failure.reason }] } });
    if (pathname === '/api/polyforge/tasks') return route.fulfill({ json: { tasks: [], unavailable: '无法读取任务。', ...failure, pairs: [] } });
    return route.fulfill({ json: { items: [], unavailable: '无法读取工单。', ...failure, pairs: [] } });
  });
  await page.goto(url + '?pane=1');
  const center = page.locator('.work-workspace');
  await expect(center.getByText('无法读取工单。', { exact: true })).toBeVisible();
  await expect(center.getByText(failure.reason, { exact: true })).toBeVisible();
  const copies = await recordCopies(page);
  await center.getByRole('button', { name: '复制详情', exact: true }).click();
  await expect(center.getByText('已复制', { exact: true })).toBeVisible();
  await subpage(page, '任务').click();
  await expect(center.getByText('无法读取任务。', { exact: true })).toBeVisible();
  await expect(center.getByText(failure.reason, { exact: true })).toBeVisible();
  await center.getByRole('button', { name: '复制详情', exact: true }).click();
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  await expect(jobs.getByText('无法读取运行工单。', { exact: true })).toBeVisible();
  await expect(jobs.getByText(failure.reason, { exact: true })).toBeVisible();
  await expect(jobs.getByRole('button', { name: '复制详情', exact: true })).toHaveCount(0);
  expect(await copies()).toEqual(Array(2).fill(`${failure.reason}\n${failure.detail}`));
});

test('部分失败时列表上方带原因，「复制详情」复制原因与详情', async ({ page }) => {
  await mock(page);
  const partial = { reason: 'lab·sandbox：pf 以状态 1 退出：daemon: read unix socket: i/o timeout。',
    detail: 'lab·sandbox\n步骤：读取工单队列\n命令：pf --profile lab --json queue --project sandbox --summary --limit 50\n退出码：1' };
  await page.route(url => url.pathname === '/api/polyforge/work-items', route => route.fulfill({ json: {
    items: items.filter(row => row.profile === 'public'), pairs: [], unavailable: '无法读取 lab·sandbox 的工单。', ...partial } }));
  await page.goto(url);
  await expect(statusButton(page)).toHaveText('状态');
  await expect(list(page).getByRole('button')).toHaveCount(2);
  const notice = page.locator('.work-notice');
  await expect(notice.getByRole('alert')).toHaveText('无法读取 lab·sandbox 的工单。');
  await expect(notice.getByText(partial.reason, { exact: true })).toBeVisible();
  const copies = await recordCopies(page);
  await notice.getByRole('button', { name: '复制详情', exact: true }).click();
  expect(await copies()).toEqual([`${partial.reason}\n${partial.detail}`]);
});

test('打开一张工单后列表重读失败且无行时：详情保持显示，列表栏写明原因；关闭详情后整页提示照旧', async ({ page }) => {
  await mock(page);
  let unavailable = false;
  let reads = 0;
  await page.route(url => url.pathname === '/api/polyforge/work-items', route => {
    reads++;
    return unavailable
      ? route.fulfill({ json: { items: [], pairs: [], unavailable: '无法读取工单。', ...failure } })
      : route.fallback();
  });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#286/ }).click();
  const heading = detail(page).getByRole('heading', { name: '#286 新 App 首期架构与最小闭环' });
  await expect(heading).toBeVisible();
  await expect(detail(page)).toContainText('工单正文由主机返回。');
  unavailable = true;
  const before = reads;
  await page.getByRole('button', { name: '主机有变化' }).dispatchEvent('click');
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(heading).toBeVisible();
  await expect(detail(page)).toContainText('工单正文由主机返回。');
  await expect(list(page).getByRole('alert')).toHaveText('无法读取工单。');
  await expect(list(page).getByText(failure.reason, { exact: true })).toBeVisible();
  const copies = await recordCopies(page);
  await list(page).getByRole('button', { name: '复制详情', exact: true }).click();
  expect(await copies()).toEqual([`${failure.reason}\n${failure.detail}`]);
  await detail(page).getByRole('button', { name: '关闭详情', exact: true }).click();
  await expect(list(page)).toHaveCount(0);
  await expect(detail(page)).toHaveCount(0);
  const empty = page.locator('.work-workspace .desktop-empty');
  await expect(empty.getByRole('alert')).toHaveText('无法读取工单。');
  await expect(empty.getByText(failure.reason, { exact: true })).toBeVisible();
});

test('新建工单自动打开后列表重读失败且无行时：详情保持显示，列表栏写明原因，恢复与切范围照旧', async ({ page }) => {
  await mock(page, { create: 'ok' });
  let unavailable = false;
  let reads = 0;
  await page.route(url => url.pathname === '/api/polyforge/work-items', route => {
    if (route.request().method() !== 'GET') return route.fallback();
    reads++;
    return unavailable
      ? route.fulfill({ json: { items: [], pairs: [], unavailable: '无法读取工单。', ...failure } })
      : route.fallback();
  });
  await page.goto(url);
  const dialog = await openCreate(page);
  await dialog.getByRole('textbox', { name: '标题' }).fill('新建工单留住详情');
  await dialog.getByRole('textbox', { name: '目标' }).fill('创建后列表重读失败也要留在详情。');
  await dialog.getByRole('button', { name: '建工单', exact: true }).click();
  await expect(dialog).toBeHidden();
  const heading = detail(page).getByRole('heading', { name: /新建工单留住详情/ });
  const createdRow = list(page).getByRole('button', { name: /新建工单留住详情/ });
  await expect(heading).toBeVisible();
  await expect(detail(page)).toContainText('工单正文由主机返回。');
  await expect(createdRow).toHaveAttribute('aria-pressed', 'true');

  unavailable = true;
  let before = reads;
  await page.getByRole('button', { name: '主机有变化' }).dispatchEvent('click');
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(heading).toBeVisible();
  await expect(detail(page)).toContainText('工单正文由主机返回。');
  await expect(list(page).getByRole('alert')).toHaveText('无法读取工单。');
  await expect(list(page).getByText(failure.reason, { exact: true })).toBeVisible();

  unavailable = false;
  before = reads;
  await page.getByRole('button', { name: '主机有变化' }).dispatchEvent('click');
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(createdRow).toHaveAttribute('aria-pressed', 'true');
  await expect(heading).toBeVisible();

  unavailable = true;
  before = reads;
  await page.getByRole('button', { name: '主机有变化' }).dispatchEvent('click');
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(heading).toBeVisible();
  await pickScope(page, 'lab.sandbox');
  await expect(detail(page)).toHaveCount(0);
  await expect(page.locator('.work-workspace .desktop-empty').getByRole('alert')).toHaveText('无法读取工单。');
});

const workRows = (page: Page) => list(page).locator('.work-row');
const listEnd = (page: Page, name = '工单') => list(page, name).locator('.list-end');
const pageReads = (requests: string[]) => requests.filter(request => request.startsWith('GET /api/polyforge/work-items?'));
const scrollToEnd = (locator: Locator) => locator.evaluate(element => { element.scrollTop = element.scrollHeight; });

test('工单列表滚到底自动加载下一页：加载中转圈，读完显示「已全部加载」', async ({ page }, testInfo) => {
  const { requests, holdPages } = await mock(page, { more: 120 });
  await page.goto(url);
  await expect(workRows(page)).toHaveCount(50);
  const arrow = listEnd(page).getByRole('button', { name: '加载更多工单' });
  await expect(arrow).toBeAttached();
  await expect(arrow).not.toBeInViewport();
  const [endBox, arrowBox, lastRow] = [await box(page, '.work-list .list-end'), (await arrow.boundingBox())!, (await workRows(page).last().boundingBox())!];
  expect(Math.abs(arrowBox.x + arrowBox.width / 2 - (endBox.x + endBox.width / 2))).toBeLessThan(1);
  expect(Math.abs(endBox.width - lastRow.width)).toBeLessThan(1);
  expect(arrowBox.y).toBeGreaterThan(lastRow.y + lastRow.height);
  expect(pageReads(requests)).toHaveLength(1);
  const release = holdPages();
  await scrollToEnd(list(page));
  await expect(listEnd(page).getByRole('status')).toHaveText('正在加载更多工单…');
  await expect(listEnd(page).locator('.list-end-spinner')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('client-work-list-loading-1440x980.png') });
  release();
  await expect(workRows(page)).toHaveCount(100);
  await scrollToEnd(list(page));
  await expect(workRows(page)).toHaveCount(124);
  await expect(listEnd(page)).toHaveText('已全部加载');
  await expect(listEnd(page).getByRole('button')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('client-work-list-done-1440x980.png') });
  expect(pageReads(requests)).toEqual([`GET /api/polyforge/work-items${scoped({ status: 'all' })}`, `GET /api/polyforge/work-items${scoped({ status: 'all', cursor: 'p50' })}`,
    `GET /api/polyforge/work-items${scoped({ status: 'all', cursor: 'p100' })}`]);
});

test('读取下一页失败时箭头处显示原因，不自动重读，点击重试', async ({ page }, testInfo) => {
  const { requests } = await mock(page, { more: 60, failPage: 50 });
  await page.goto(url);
  await expect(workRows(page)).toHaveCount(50);
  await scrollToEnd(list(page));
  const failed = listEnd(page).locator('.list-end-error');
  await expect(failed.getByRole('alert')).toHaveText('public·polyforge：pf 未在 65 秒内返回。');
  await expect(failed).toContainText('点击重试');
  await expect(workRows(page)).toHaveCount(50);
  await page.screenshot({ path: testInfo.outputPath('client-work-list-failed-1440x980.png') });
  await page.waitForTimeout(300);
  expect(pageReads(requests)).toHaveLength(2);
  await failed.click();
  await expect(workRows(page)).toHaveCount(64);
  await expect(listEnd(page)).toHaveText('已全部加载');
  expect(pageReads(requests)).toEqual([`GET /api/polyforge/work-items${scoped({ status: 'all' })}`, `GET /api/polyforge/work-items${scoped({ status: 'all', cursor: 'p50' })}`,
    `GET /api/polyforge/work-items${scoped({ status: 'all', cursor: 'p50' })}`]);
});

test('a later page without an answer is read again once the connection is back; the pages before it stay', async ({ page }) => {
  await mock(page, { more: 120 });
  const reads: (string | null)[] = [];
  let down = false;
  await page.route('**/api/**', route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === '/api/polyforge/work-items') {
      reads.push(searchParams.get('cursor'));
      down ||= reads.length === 3;
    }
    return down ? route.abort('connectionrefused') : route.fallback();
  });
  await page.goto(url);
  await expect(workRows(page)).toHaveCount(50);
  await scrollToEnd(list(page));
  await expect(workRows(page)).toHaveCount(100);
  await list(page).evaluate(element => {
    const seen = window as unknown as { leastRows: number };
    seen.leastRows = 100;
    new MutationObserver(() => { seen.leastRows = Math.min(seen.leastRows, element.querySelectorAll('.work-row').length); })
      .observe(element, { childList: true, subtree: true });
  });
  await scrollToEnd(list(page));
  await expect.poll(() => reads).toEqual([null, 'p50', 'p100']);
  await expect(listEnd(page).getByRole('status')).toHaveText('正在加载更多工单…');
  down = false;
  await expect(workRows(page)).toHaveCount(124, { timeout: 20_000 });
  await expect(listEnd(page)).toHaveText('已全部加载');
  expect(reads).toEqual([null, 'p50', 'p100', 'p100']);
  expect(await page.evaluate(() => (window as unknown as { leastRows: number }).leastRows)).toBe(100);
});

test('列表末尾的虚线箭头可点击加载下一页（无自动加载时）', async ({ page }) => {
  await page.addInitScript(() => { Reflect.deleteProperty(window, 'IntersectionObserver'); });
  const { requests } = await mock(page, { more: 60 });
  await page.goto(url);
  await expect(workRows(page)).toHaveCount(50);
  await scrollToEnd(list(page));
  await page.waitForTimeout(200);
  expect(pageReads(requests)).toHaveLength(1);
  await listEnd(page).getByRole('button', { name: '加载更多工单' }).click();
  await expect(workRows(page)).toHaveCount(64);
  await expect(listEnd(page)).toHaveText('已全部加载');
});

test('工单分页与状态筛选组合：每种选择各自翻页，换选择从第一页、列表顶部读起', async ({ page }) => {
  const { requests } = await mock(page, { more: 70, pageSize: 30 });
  await page.goto(url);
  await expect(workRows(page)).toHaveCount(30);
  await pickStatuses(page, ['就绪']);
  await expect(workRows(page)).toHaveCount(30);
  await scrollToEnd(list(page));
  await expect(workRows(page)).toHaveCount(60);
  await scrollToEnd(list(page));
  await expect(workRows(page)).toHaveCount(70);
  await expect(listEnd(page)).toHaveText('已全部加载');
  await expect(workRows(page).locator('.work-status')).toHaveText(Array(70).fill('就绪'));
  await pickStatuses(page, ['运行中', '就绪']);
  await expect(workRows(page)).toHaveCount(30);
  await scrollToEnd(list(page));
  await expect(workRows(page)).toHaveCount(60);
  await scrollToEnd(list(page));
  await expect(workRows(page)).toHaveCount(72);
  await expect(listEnd(page)).toHaveText('已全部加载');
  await pickPreset(page, '全部');
  await expect(workRows(page)).toHaveCount(30);
  expect(await list(page).evaluate(element => element.scrollTop)).toBe(0);
  const search = page.getByRole('searchbox', { name: '搜索工单、项目或编号' });
  await search.fill('#940');
  await expect(workRows(page)).toHaveText([/#940/]);
  await expect(listEnd(page)).toHaveText('已全部加载');
  const reads = pageReads(requests);
  const of = (status: string) => reads.filter(line => new URL(line.slice(4), 'http://x').searchParams.get('status') === status)
    .map(line => new URL(line.slice(4), 'http://x').searchParams.get('cursor'));
  expect(of('ready')).toEqual([null, 'p30', 'p60']);
  expect(of('running,ready')).toEqual([null, 'p30', 'p60']);
  expect(of('all')).toEqual([null, null, 'p30', 'p60']);
});

test('工单页左右两栏各自滚动：页头与筛选不动，切换选中项时详情回到顶部；窄屏仍整页滚动', async ({ page }, testInfo) => {
  await mock(page, { more: 40, longDetail: true });
  await page.goto(url);
  await expect(workRows(page)).toHaveCount(44);
  const workspace = page.locator('.work-workspace');
  const listPane = list(page);
  const detailPane = page.locator('.work-detail');
  const fixed = async () => Promise.all(['.work-toolbar', '.work-search', '.work-navigation'].map(selector => box(page, selector)));
  const before = await fixed();
  expect(await workspace.evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1);
  const listRect = await box(page, '.work-list');
  expect(listRect.y + listRect.height).toBeLessThanOrEqual(980);
  expect(await listPane.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(500);
  await list(page).getByRole('button', { name: /#286/ }).click();
  await detail(page).getByRole('button', { name: '展开全文' }).click();
  expect(await detailPane.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(300);
  const detailRect = await box(page, '.work-detail');
  expect(detailRect.y + detailRect.height).toBeLessThanOrEqual(980);
  await detailPane.evaluate(element => { element.scrollTop = 300; });
  expect(await listPane.evaluate(element => element.scrollTop)).toBe(0);
  await listPane.evaluate(element => { element.scrollTop = 600; });
  expect(await detailPane.evaluate(element => element.scrollTop)).toBe(300);
  expect(await workspace.evaluate(element => element.scrollTop)).toBe(0);
  expect(await fixed()).toEqual(before);
  await page.screenshot({ path: testInfo.outputPath('client-work-columns-scrolled-1440x980.png') });
  await list(page).getByRole('button', { name: /#990/ }).click();
  await expect(detail(page).getByRole('heading', { name: /#990/ })).toBeFocused();
  expect(await detailPane.evaluate(element => element.scrollTop)).toBe(0);
  expect(await listPane.evaluate(element => element.scrollTop)).toBe(600);
  await page.setViewportSize({ width: 390, height: 844 });
  await detail(page).getByRole('button', { name: '返回列表' }).click();
  await expect(listPane).toBeVisible();
  expect(await workspace.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(500);
  expect(await listPane.evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1);
  await noOverflow(page, '.work-workspace');
});

test('桌面工单详情在右边详情栏：列表留在左边，切换只换右边，可关闭详情栏；筛选、分页与滚动位置不变，链接打开时定位到那一行', async ({ page }, testInfo) => {
  test.setTimeout(60_000);
  await mock(page, { pane: true, more: 60 });
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.goto(url + '?app=1');
  await page.getByRole('button', { name: '工单入口' }).click();
  const jobsTool = page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行中的工作流', exact: true });
  const wideWidth = (await box(page, '.work-workspace')).width;
  await jobsTool.click();
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  await expect(jobs).toBeVisible();
  expect((await box(page, '.work-workspace')).width).toBe(wideWidth);
  const listBox = (await list(page).boundingBox())!;
  const panelBox = (await jobs.boundingBox())!;
  await page.mouse.move(Math.round(listBox.x + 60), Math.round(listBox.y + 80));
  await page.mouse.wheel(Math.round(panelBox.width + 200), 0);
  await expect.poll(async () => page.evaluate(() => {
    const ws = document.querySelector<HTMLElement>('.work-workspace')!.getBoundingClientRect();
    const panel = document.querySelector<HTMLElement>('#workstation-panels')!.getBoundingClientRect();
    return Math.abs(ws.right - panel.left);
  })).toBeLessThanOrEqual(1);
  const maxScroll = await page.locator('.shell-center-scroll').evaluate(node => node.scrollWidth - node.clientWidth);
  expect(Math.abs(maxScroll - panelBox.width)).toBeLessThanOrEqual(1);
  await jobs.getByRole('button', { name: '关闭运行中的工作流' }).click();
  await page.setViewportSize({ width: 540, height: 840 });
  expect((await box(page, '.work-workspace')).width).toBeLessThan(560);
  await pickStatuses(page, ['就绪']);
  await expect(workRows(page)).toHaveCount(50);
  await scrollToEnd(list(page));
  await expect(workRows(page)).toHaveCount(60);
  const first = workRows(page).nth(30);
  const second = workRows(page).nth(31);
  await first.scrollIntoViewIfNeeded();
  const scrolled = await list(page).evaluate(element => element.scrollTop);
  expect(scrolled).toBeGreaterThan(200);
  await first.click();
  await expect(detail(page).getByRole('heading', { name: /批量工单 970/ })).toBeVisible();
  await expect(list(page)).toBeVisible();
  const [listRect, detailRect] = await Promise.all([box(page, '.work-list'), box(page, '.work-detail')]);
  expect(detailRect.x).toBeGreaterThanOrEqual(listRect.x + listRect.width);
  await expect(first).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByRole('button', { name: '返回列表' })).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: '关闭详情' })).toBeVisible();
  expect(await list(page).evaluate(element => element.scrollTop)).toBe(scrolled);
  await page.screenshot({ path: testInfo.outputPath('client-work-detail-pane-1280x840-panel.png') });
  await second.click();
  await expect(detail(page).getByRole('heading', { name: /批量工单 969/ })).toBeVisible();
  await expect(first).toHaveAttribute('aria-pressed', 'false');
  await expect(second).toHaveAttribute('aria-pressed', 'true');
  expect(await list(page).evaluate(element => element.scrollTop)).toBe(scrolled);
  await expect(workRows(page)).toHaveCount(60);
  await expect(statusButton(page)).toHaveText('就绪');
  await detail(page).getByRole('button', { name: '关闭详情' }).click();
  await expect(detail(page)).toContainText('从左侧选择一张工单。');
  await expect(second).toBeFocused();
  await expect(second).toHaveAttribute('aria-pressed', 'false');
  expect(await list(page).evaluate(element => element.scrollTop)).toBe(scrolled);
  await expect(workRows(page)).toHaveCount(60);
  await pickPreset(page, '全部');
  await expect(workRows(page)).toHaveCount(50);
  await scrollToEnd(list(page));
  await expect(workRows(page)).toHaveCount(64);
  await page.setViewportSize({ width: 1280, height: 840 });
  await jobsTool.click();
  await expect(jobs).toBeVisible();
  await jobs.getByRole('button', { name: /polyforge#286/ }).click();
  await conversation(page).getByRole('button', { name: '打开工单' }).click();
  await expect(detail(page).getByRole('heading', { name: '#286 新 App 首期架构与最小闭环' })).toBeVisible();
  const linked = list(page).getByRole('button', { name: /#286/ });
  await expect(linked).toHaveAttribute('aria-pressed', 'true');
  await expect(linked).toBeInViewport();
  await expect(list(page)).toBeVisible();
  await expect(workRows(page)).toHaveCount(64);
  await jobs.getByRole('button', { name: '关闭运行中的工作流' }).click();
  await page.setViewportSize({ width: 480, height: 840 });
  await expect(list(page)).toBeHidden();
  await expect(detail(page).getByRole('button', { name: '关闭详情' })).toHaveCount(0);
  await detail(page).getByRole('button', { name: '返回列表' }).click();
  await expect(list(page)).toBeVisible();
  await expect(linked).toBeFocused();
});

test('记忆页左右两栏各自滚动，列表滚到底自动加载下一页，切换记忆时详情回到顶部', async ({ page }, testInfo) => {
  await mock(page);
  const many = Array.from({ length: 70 }, (_, index) => ({ id: `note-${index}`, title: `第 ${index} 条记忆`, project: 'polyforge',
    type: 'doc.design', updatedAt: '2026-11-29T12:00:00Z' }));
  const cursors: (string | null)[] = [];
  await page.route(url => url.pathname === '/api/memory', route => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    cursors.push(cursor);
    const from = Number(cursor ?? 0);
    return route.fulfill({ json: { items: many.slice(from, from + 30), ...(from + 30 < many.length ? { nextCursor: String(from + 30) } : {}) } });
  });
  const body = Array.from({ length: 80 }, (_, index) => `${index + 1}. 第 ${index + 1} 步`).join('\n');
  await page.route(url => url.pathname.startsWith('/api/memory/'), route => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-1)!);
    return route.fulfill({ json: { memory: { ...many.find(row => row.id === id)!, text: body } } });
  });
  await page.goto(url + '?view=memory');
  const memoryRows = list(page, '记忆').locator('.memory-row');
  await expect(memoryRows).toHaveCount(30);
  const workspace = page.locator('.memory-workspace');
  const listPane = list(page, '记忆');
  const detailPane = detail(page, '记忆');
  await expect(detailPane.locator('.memory-text li')).toHaveCount(80);
  const fixed = async () => Promise.all(['.memory-content h1', '.memory-search', '.memory-filters'].map(selector => box(page, selector)));
  const before = await fixed();
  expect(await workspace.evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1);
  expect(await detailPane.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(300);
  await detailPane.evaluate(element => { element.scrollTop = 400; });
  expect(await listPane.evaluate(element => element.scrollTop)).toBe(0);
  await scrollToEnd(listPane);
  await expect(memoryRows).toHaveCount(60);
  expect(await detailPane.evaluate(element => element.scrollTop)).toBe(400);
  expect(await fixed()).toEqual(before);
  await scrollToEnd(listPane);
  await expect(memoryRows).toHaveCount(70);
  await expect(listEnd(page, '记忆')).toHaveText('已全部加载');
  await page.screenshot({ path: testInfo.outputPath('client-memory-columns-scrolled-1440x980.png') });
  await scrollToEnd(listPane);
  const listTop = await listPane.evaluate(element => element.scrollTop);
  await memoryRows.last().click();
  await expect(detailPane.getByRole('heading', { name: '第 69 条记忆' })).toBeFocused();
  expect(await detailPane.evaluate(element => element.scrollTop)).toBe(0);
  expect(await listPane.evaluate(element => element.scrollTop)).toBe(listTop);
  expect(cursors).toEqual([null, '30', '60']);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await workspace.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(500);
  await noOverflow(page, '.memory-workspace');
});

test('记忆下一页读取失败时保留已读的记忆，箭头处显示原因，点击重试', async ({ page }) => {
  await mock(page);
  const many = Array.from({ length: 40 }, (_, index) => ({ id: `note-${index}`, title: `第 ${index} 条记忆`, project: 'polyforge',
    type: 'doc.design', updatedAt: '2026-11-29T12:00:00Z' }));
  const cursors: (string | null)[] = [];
  let failOnce = true;
  await page.route(url => url.pathname === '/api/memory', route => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    cursors.push(cursor);
    if (cursor && failOnce) {
      failOnce = false;
      return route.fulfill({ json: { items: [], unavailable: 'pf 读取超时' } });
    }
    const from = Number(cursor ?? 0);
    return route.fulfill({ json: { items: many.slice(from, from + 30), ...(from + 30 < many.length ? { nextCursor: String(from + 30) } : {}) } });
  });
  await page.goto(url + '?view=memory');
  const memoryRows = list(page, '记忆').locator('.memory-row');
  await expect(memoryRows).toHaveCount(30);
  await scrollToEnd(list(page, '记忆'));
  const failed = listEnd(page, '记忆').locator('.list-end-error');
  await expect(failed.getByRole('alert')).toHaveText('无法读取更多记忆：pf 读取超时');
  await expect(memoryRows).toHaveCount(30);
  await expect(detail(page, '记忆').getByRole('heading', { name: '第 0 条记忆' })).toBeVisible();
  await page.waitForTimeout(300);
  expect(cursors).toEqual([null, '30']);
  await failed.click();
  await expect(memoryRows).toHaveCount(40);
  await expect(listEnd(page, '记忆')).toHaveText('已全部加载');
  expect(cursors).toEqual([null, '30', '30']);
});

test('记忆正文按 Markdown 显示：标题、列表、表格、代码、链接与 SVG 图，原始 HTML 只作文字', async ({ page }, testInfo) => {
  await mock(page);
  const text = ['# 发布约定', '', '- 先核对**升级章节**', '- 再发布', '', '| 项 | 值 |', '|---|---|', '| 版本 | dev.23 |', '',
    '```bash', 'pf version', '```', '', '[说明](https://example.com/doc) 与 [本地](/api/settings)', '',
    '```svg', '<svg viewBox="0 0 120 30"><text x="4" y="20">流程图</text></svg>', '```', '',
    '<img src="x" onerror="window.pwned = 1"><b>粗体</b>'].join('\n');
  await page.route(url => url.pathname.startsWith('/api/memory/'), route => route.fulfill({ json: { memory: { ...memories[0], text } } }));
  await page.goto(url + '?view=memory');
  const body = detail(page, '记忆').locator('.memory-text');
  await expect(body.getByRole('heading', { name: '发布约定' })).toBeVisible();
  await expect(body.getByRole('listitem')).toHaveText(['先核对升级章节', '再发布']);
  await expect(body.locator('strong')).toHaveText('升级章节');
  await expect(body.getByRole('table')).toContainText('dev.23');
  await expect(body.locator('.session-code').first()).toContainText('pf version');
  await expect(body.getByRole('link', { name: '说明' })).toHaveAttribute('href', 'https://example.com/doc');
  await expect(body.getByRole('link', { name: '本地' })).toHaveCount(0);
  await expect(body.locator('img, b')).toHaveCount(0);
  await expect(body).toContainText('粗体');
  const diagram = body.locator('.session-diagram');
  await expect(diagram.locator('.svg-picture-host svg text')).toHaveText('流程图');
  await expect(diagram.getByRole('button', { name: '源代码', exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
  await page.screenshot({ path: testInfo.outputPath('client-memory-markdown-1440x980.png') });
  await expect(detail(page, '记忆').getByRole('button', { name: '引用到当前会话' })).toBeEnabled();
});

const realBody = (seq: number) => readFileSync(join('test', 'fixtures', 'work-bodies', `${seq}.md`), 'utf8');

test('工单正文按 Markdown 显示：真实工单的标题、表格、SVG 图与代码块，长正文先显示前一屏可展开', async ({ page }, testInfo) => {
  const withCode = `${realBody(294)}\n\n## 复现命令\n\n\`\`\`bash\npf watch polyforge#286 --once\n\`\`\`\n\n正文最后一段。`;
  await mock(page, { bodies: { wi_286: withCode, wi_280: realBody(346) } });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#286/ }).click();
  const body = detail(page).locator('.work-body');
  await expect(body.getByRole('heading', { name: '背景', level: 2 })).toBeVisible();
  await expect(body.getByRole('table').first()).toContainText('首轮打回率');
  await expect(body.locator('strong').first()).toBeVisible();
  await expect(body.locator('.session-diagram .svg-picture-host svg text').first()).toContainText('review 打回 build');
  const clamped = await box(page, '.work-body .folded-markdown-text');
  expect(clamped.height).toBeLessThanOrEqual(520);
  await expect(body.getByText('正文最后一段。')).not.toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('client-work-body-294-1440x980.png') });
  await body.getByRole('button', { name: '展开全文' }).click();
  expect((await box(page, '.work-body .folded-markdown-text')).height).toBeGreaterThan(clamped.height * 2);
  await expect(body.locator('.session-code').filter({ hasText: 'pf watch' })).toContainText('pf watch polyforge#286 --once');
  await body.getByText('正文最后一段。').scrollIntoViewIfNeeded();
  await expect(body.getByText('正文最后一段。')).toBeInViewport();
  await detail(page).screenshot({ path: testInfo.outputPath('client-work-body-294-expanded.png') });
  await body.getByRole('button', { name: '收起正文' }).click();
  await expect(body.getByRole('button', { name: '展开全文' })).toBeVisible();
  await list(page).getByRole('button', { name: /#280/ }).click();
  await expect(body.getByRole('heading', { name: '验收', level: 2 })).toBeVisible();
  await expect(body.getByRole('table').first()).toContainText('草稿');
  await page.screenshot({ path: testInfo.outputPath('client-work-body-346-1440x980.png') });
  await list(page).getByRole('button', { name: /#285/ }).click();
  await expect(body).toContainText('工单正文由主机返回。');
  await expect(body.getByRole('button', { name: /展开全文|收起正文/ })).toHaveCount(0);
});

test('工单正文里的票号可点：裸票号指本项目、带项目前缀的指那个项目，点了在工单页打开那张票', async ({ page }) => {
  const { requests } = await mock(page, { bodies: {
    wi_280: '依赖：先做 #286，再核对 sandbox#285；#343 已在别处。链接里的 [#284](https://example.com/284) 和 `#284` 不算。',
  } });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#280/ }).click();
  const body = detail(page).locator('.work-body');
  await expect(body.getByRole('button', { name: '#286', exact: true })).toBeVisible();
  await expect(body.getByRole('button', { name: /#284/ })).toHaveCount(0);
  await expect(body.getByRole('link', { name: '#284' })).toBeVisible();
  await body.getByRole('button', { name: '#286', exact: true }).click();
  await expect(detail(page).getByRole('heading', { name: '#286 新 App 首期架构与最小闭环' })).toBeVisible();
  await expect(list(page).getByRole('button', { name: /#286/ })).toHaveAttribute('aria-pressed', 'true');
  await list(page).getByRole('button', { name: /#280/ }).click();
  await body.getByRole('button', { name: 'sandbox#285', exact: true }).click();
  await expect(detail(page).getByRole('heading', { name: '#285 干净环境部署验证' })).toBeVisible();
  await list(page).getByRole('button', { name: /#280/ }).click();
  await body.getByRole('button', { name: '#343', exact: true }).click();
  await expect(page.locator('.work-notice').getByRole('alert')).toHaveText('工作空间「polyforge」中没有工单 polyforge#343。');
  expect(requests.some(request => request.startsWith(`GET /api/polyforge/work-items/${encodeURIComponent('polyforge#343')}?`))).toBe(true);
});

const comments = (page: Page) => detail(page).getByRole('region', { name: '评论', exact: true });
const commentBox = (page: Page) => comments(page).getByRole('textbox', { name: '写一条评论' });
const sendComment = (page: Page) => comments(page).getByRole('button', { name: '评论', exact: true });
const autoRecords = (page: Page) => detail(page).getByRole('group', { name: '自动记录', exact: true });
const talk: ThreadComment[] = [
  { id: 'tc_1', author: '林晓', body: '这里要不要顺手改手机上的？我多半是在手机上翻文件，只改电脑的话还是得一层层点开。', createdAt: '2026-11-29T09:40:00Z' },
  { id: 'tc_2', author: '王越', aiDrafted: true, createdAt: '2026-11-29T09:45:00Z', replyTo: 'tc_1',
    body: `要，已经写进验收：\n\n- 电脑和手机都有这一组，最多 8 个；\n- **同名文件**后面带上所在的目录。\n\n${'路径太长的时候只留最后两层，其余的用省略号。'.repeat(8)}` },
];
const lineCount = (target: Locator) => target.evaluate(node => Math.round(node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight)));

test('工单评论按时间排、按 Markdown 显示，回复先引出所回的那条；评论里的票号同样可点', async ({ page }, testInfo) => {
  await mock(page, { thread: { wi_280: [
    { id: 'c_1', author: 'owner', body: '## 验收补充\n\n| 项 | 要求 |\n|---|---|\n| 截图 | 1440 与 390 |\n\n先看 #286。', createdAt: '2026-11-29T09:40:00Z' },
    { id: 'c_2', author: '周遥', body: '同意，**今天**补上。', createdAt: '2026-11-29T09:45:00Z', replyTo: 'c_1' },
    { id: 'c_3', author: 'owner', body: '旧讨论的结论照旧。', createdAt: '2026-11-29T09:50:00Z', aiDrafted: true },
  ] } });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#280/ }).click();
  const thread = comments(page);
  await expect(thread.getByRole('heading', { name: '评论' })).toBeVisible();
  const rows = thread.getByRole('listitem').filter({ has: page.locator('.comment-head') });
  await expect(rows).toHaveCount(3);
  await expect(rows.locator('.comment-head strong')).toHaveText(['owner', '周遥', 'owner']);
  await expect(rows.nth(0).getByRole('heading', { name: '验收补充' })).toBeVisible();
  await expect(rows.nth(0).getByRole('table')).toContainText('1440 与 390');
  await expect(rows.nth(1).locator('.comment-quote')).toHaveText(/^回复 owner（.+）：验收补充 项 要求 截图 1440 与 390 先看 #286。$/);
  await expect(rows.nth(1).locator('.session-markdown strong')).toHaveText('今天');
  await expect(rows.nth(2).locator('.comment-quote')).toHaveCount(0);
  await expect(rows.getByText('AI 生成')).toHaveCount(1);
  await expect(rows.nth(2).getByText('AI 生成')).toBeVisible();
  const head = thread.locator('header');
  expect(await bare(head)).toBe(true);
  expect((await ink(head.getByRole('heading'))).left).toBeCloseTo((await ink(rows.nth(1).locator('.session-markdown'))).left, 0);
  await page.screenshot({ path: testInfo.outputPath('client-work-comments-1440x980.png') });
  await rows.nth(0).getByRole('button', { name: '#286', exact: true }).click();
  await expect(detail(page).getByRole('heading', { name: '#286 新 App 首期架构与最小闭环' })).toBeVisible();
  await expect(comments(page).getByText('暂无评论', { exact: true })).toBeVisible();
  await expect(comments(page).getByRole('listitem')).toHaveCount(0);
});

for (const phone of [false, true]) test(`票下面能写评论、回复，自动记录收在最下面（${phone ? '手机 390' : '电脑 1440'}）`, async ({ browser }) => {
  const context = await browser.newContext(phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 980 } });
  const page = await context.newPage();
  const auto = [1, 2].map(n => ({ id: `c_${n}`, author: 'u_7f3a', body: `决定 ${n}：沿用现有的**列表行**。`, createdAt: at }));
  const { said } = await mock(page, { comments: { wi_280: auto }, thread: { wi_280: [...talk] },
    notes: { wi_280: [{ id: 'win_a', kind: 'decision', state: 'handled', title: '选了保守的默认值', notedAt: at }] } });
  await page.goto(url);
  const row = (id: string) => list(page).getByRole('button', { name: new RegExp(`#${id}`) });
  const leave = async () => { if (phone) await detail(page).getByRole('button', { name: '返回列表' }).click(); };
  await row('285').click();
  await expect(comments(page).getByText('暂无评论', { exact: true })).toBeVisible();
  await expect(sendComment(page)).toBeDisabled();
  await expect(autoRecords(page)).toHaveCount(0);
  await commentBox(page).fill('先看一眼现在的样子。');
  await sendComment(page).click();
  await expect(comments(page).locator('.comment-body')).toHaveText(['先看一眼现在的样子。']);
  await expect(commentBox(page)).toHaveValue('');
  await expect(comments(page).locator('header small')).toHaveText('1');
  expect(said).toEqual([{ wi: 'wi_285', profile: 'lab', workspace: home, body: '先看一眼现在的样子。' }]);

  await leave();
  await row('280').click();
  await expect(comments(page).locator('.comment-row')).toHaveCount(2);
  const [execution, thread, notes, records] = await Promise.all([detail(page).getByRole('region', { name: '执行步骤', exact: true }), comments(page),
    detail(page).getByRole('region', { name: '运行记录' }), autoRecords(page)].map(async part => (await part.boundingBox())!));
  expect(execution!.y).toBeLessThan(thread!.y);
  expect(thread!.y).toBeLessThan(notes!.y);
  expect(notes!.y).toBeLessThan(records!.y);

  const quote = comments(page).locator('.comment-quote');
  await expect(quote).toHaveText(/^回复 林晓（.+）：这里要不要顺手改手机上的？/);
  expect(await lineCount(quote.locator('p'))).toBeLessThanOrEqual(2);
  const answer = comments(page).getByRole('button', { name: '回复 王越' });
  await answer.click();
  await expect(commentBox(page)).toBeFocused();
  const replying = comments(page).locator('.comment-replying');
  await expect(replying).toContainText('回复 王越：要，已经写进验收： 电脑和手机都有这一组，最多 8 个； 同名文件后面带上所在的目录。');
  expect(await lineCount(replying.locator('p'))).toBe(2);
  const cancel = replying.getByRole('button', { name: '取消' });
  if (phone) {
    const reach = async (target: Locator) => {
      await target.evaluate(node => node.scrollIntoView({ block: 'center' }));
      return await target.evaluate(node => {
        const { x, y, width, height } = node.getBoundingClientRect(), centre = y + height / 2;
        const mine = (at: number) => node.contains(document.elementFromPoint(x + width / 2, at));
        let top = centre, bottom = centre;
        while (mine(top - 1)) top--;
        while (mine(bottom + 1)) bottom++;
        return Math.round(bottom - top + 1);
      });
    };
    await commentBox(page).fill('占位');
    for (const target of [answer, cancel, sendComment(page)]) expect(await reach(target)).toBeGreaterThanOrEqual(44);
    await expect(commentBox(page)).toHaveCSS('font-size', '16px');
    await expect(comments(page).locator('form')).toHaveCSS('position', 'static');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  }
  await commentBox(page).fill('同名文件带目录可以。');
  await sendComment(page).click();
  await expect(comments(page).locator('.comment-row')).toHaveCount(3);
  await expect(comments(page).locator('.comment-row').last().locator('.comment-body')).toHaveText('同名文件带目录可以。');
  await expect(comments(page).locator('.comment-row').last().locator('.comment-quote')).toContainText('回复 王越');
  await expect(replying).toHaveCount(0);
  await answer.click();
  await cancel.click();
  await expect(replying).toHaveCount(0);
  await expect(commentBox(page)).toBeFocused();
  await commentBox(page).fill('不带引用的一句。');
  await sendComment(page).click();
  await expect(comments(page).locator('.comment-row')).toHaveCount(4);
  await expect(comments(page).locator('.comment-row').last().locator('.comment-quote')).toHaveCount(0);
  expect(said.slice(1)).toEqual([{ wi: 'wi_280', profile: 'public', workspace: home, body: '同名文件带目录可以。', replyTo: 'tc_2' },
    { wi: 'wi_280', profile: 'public', workspace: home, body: '不带引用的一句。' }]);

  const lines = autoRecords(page).getByRole('listitem');
  await expect(autoRecords(page).locator('summary')).toHaveText('自动记录2');
  await expect(lines).toHaveCount(0);
  await autoRecords(page).locator('summary').click();
  await expect(lines).toHaveCount(2);
  await expect(lines.nth(0).locator('.session-markdown strong')).toHaveText('列表行');
  await expect(autoRecords(page)).not.toContainText('u_7f3a');
  await expect(autoRecords(page).getByRole('button')).toHaveCount(0);
  await context.close();
});

test('评论没发出去时字和引用都在、写明原因，切到别的票再回来也还在；没等到回音就重读一次', async ({ page }) => {
  const gate = Promise.withResolvers<void>();
  const refusal = '你在这个项目里只能看，不能评论。';
  const options = { thread: { wi_280: [...talk] }, commentGate: gate.promise as Promise<void> | undefined, commentAnswers: [
    { status: 403, body: { ok: false, outcome: 'refused', error: refusal } }, { status: 502, body: { ok: false, outcome: 'unknown', error: '回执丢失' } }] };
  const { requests, said } = await mock(page, options);
  await page.goto(url);
  const row = (id: string) => list(page).getByRole('button', { name: new RegExp(`#${id}`) });
  await row('280').click();
  await comments(page).getByRole('button', { name: '回复 林晓' }).click();
  await commentBox(page).fill('手机上也要。');
  await sendComment(page).click();
  await expect(sendComment(page)).toHaveAttribute('aria-busy', 'true');
  await expect(commentBox(page)).not.toBeEditable();
  await row('285').click();
  await expect(commentBox(page)).toHaveValue('');
  await row('280').click();
  await expect(sendComment(page)).toHaveAttribute('aria-busy', 'true');
  options.commentGate = undefined;
  gate.resolve();
  const alert = comments(page).getByRole('alert');
  await expect(alert).toHaveText(refusal);
  const kept = async () => {
    await expect(commentBox(page)).toHaveValue('手机上也要。');
    await expect(comments(page).locator('.comment-replying')).toContainText('回复 林晓：这里要不要顺手改');
    await expect(comments(page).locator('.comment-row')).toHaveCount(2);
  };
  await kept();
  await row('285').click();
  await expect(alert).toHaveCount(0);
  await row('280').click();
  await kept();
  await expect(alert).toHaveText(refusal);

  const reads = () => requests.filter(line => line.startsWith('GET /api/polyforge/work-items/wi_280?')).length;
  const before = reads();
  await sendComment(page).click();
  await expect(alert).toHaveText('没有收到回音，可能已经发出去了，先看看上面有没有');
  await expect.poll(reads).toBe(before + 1);
  await kept();
  await sendComment(page).click();
  await expect(comments(page).locator('.comment-row')).toHaveCount(3);
  await expect(alert).toHaveCount(0);
  await expect(commentBox(page)).toHaveValue('');
  expect(said).toHaveLength(3);
});

test('发送途中切走再回来，先读到的是旧内容：发完后重读一次，自己的评论还是出现', async ({ page }) => {
  const sending = Promise.withResolvers<void>(), reading = Promise.withResolvers<void>();
  await mock(page, { thread: { wi_280: [...talk] }, commentGate: sending.promise });
  await page.goto(url);
  const isDetail = (address: URL) => address.pathname === '/api/polyforge/work-items/wi_280';
  const row = (id: string) => list(page).getByRole('button', { name: new RegExp(`#${id}`) });
  const first = page.waitForResponse(response => isDetail(new URL(response.url())));
  await row('280').click();
  const before = await (await first).json();
  await commentBox(page).fill('手机上也要。');
  await sendComment(page).click();
  await row('285').click();
  await expect(commentBox(page)).toHaveValue('');
  await page.route(isDetail, async route => {
    await reading.promise;
    await route.fulfill({ json: before });
  }, { times: 1 });
  const asked = page.waitForRequest(request => isDetail(new URL(request.url())));
  await row('280').click();
  await asked;
  const sent = page.waitForResponse(response => response.url().endsWith('/work-items/wi_280/comments'));
  sending.resolve();
  await (await sent).finished();
  reading.resolve();
  await expect(comments(page).locator('.comment-row')).toHaveCount(3);
  await expect(comments(page).locator('.comment-row').last()).toContainText('手机上也要。');
  await expect(commentBox(page)).toHaveValue('');
});

test('票在跑时说明它看不到评论，点「在跑的工作流」打开这张票的在跑的工作流；不在跑时没有这句', async ({ page }) => {
  await mock(page);
  await page.goto(url);
  await list(page).getByRole('button', { name: /#286/ }).click();
  await expect(comments(page).locator('.comment-send p')).toHaveText('这张工单正在运行，看不到评论。要对它说话，请前往「运行中的工作流」里的对话。');
  await comments(page).getByRole('button', { name: '运行中的工作流', exact: true }).click();
  await expect(page.getByRole('status', { name: '打开的运行工单' })).toHaveText('wi_286');
  await list(page).getByRole('button', { name: /#285/ }).click();
  await expect(sendComment(page)).toBeVisible();
  await expect(comments(page)).not.toContainText('看不到评论');
  await expect(comments(page).getByRole('button', { name: '运行中的工作流', exact: true })).toHaveCount(0);
});

test('工单详情列出运行记录：类型、状态、步骤与时间、正文与证据、收尾；没有就不显示，读不到写原因', async ({ page }, testInfo) => {
  await mock(page, { notes: {
    wi_280: [
      { id: 'win_a', kind: 'decision', state: 'handled', title: '选了保守的默认值', body: '两种做法都可以，选了可撤销的那种。', evidence: 'go test ./... → 0',
        step: 'build', round: 2, notedAt: '2026-11-29T09:40:00Z', markReason: '交接里写明了' },
      { id: 'win_b', kind: 'out_of_scope', state: 'follow_up', title: '旧脚本也有同样的问题', notedAt: '2026-11-29T09:45:00Z' },
      { id: 'win_c', kind: 'risk', state: 'dropped', title: '并发写可能丢一条', notedAt: '2026-11-29T09:50:00Z', markReason: '已有锁' },
    ],
    wi_286: '无法读取此工单的运行记录：连不上 AIHub。',
  } });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#280/ }).click();
  const notes = detail(page).getByRole('region', { name: '运行记录' });
  await expect(notes.getByRole('heading', { name: '运行记录' })).toBeVisible();
  const rows = notes.getByRole('listitem');
  await expect(rows).toHaveCount(3);
  expect(await bare(notes.locator('header'))).toBe(true);
  expect((await ink(notes.getByRole('heading', { name: '运行记录' }))).left).toBeCloseTo((await ink(rows.nth(0).locator('.work-run-note-body'))).left, 0);
  await expect(rows.nth(0)).toHaveAccessibleName('自行决定：选了保守的默认值');
  await expect(rows.nth(0).locator('.work-run-note-state')).toHaveText('已处理');
  await expect(rows.nth(0).locator('.work-run-note-meta')).toHaveText(/^步骤 build · 第 2 轮 · .+$/);
  await expect(rows.nth(0)).toContainText('两种做法都可以，选了可撤销的那种。');
  await expect(rows.nth(0).getByRole('region', { name: '证据' })).toHaveText('go test ./... → 0');
  await expect(rows.nth(0).locator('.work-run-note-outcome')).toHaveText('收尾：交接里写明了');
  await expect(rows.nth(1).locator('.work-run-note-state')).toHaveText('尾巴');
  await expect(rows.nth(1).locator('.work-run-note-outcome')).toHaveCount(0);
  await expect(rows.nth(2)).toHaveAccessibleName('风险：并发写可能丢一条');
  await expect(rows.nth(2).locator('.work-run-note-state')).toHaveText('不处理');
  await expect(notes.getByRole('button')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('client-work-run-notes-1440x980.png') });
  await list(page).getByRole('button', { name: /#286/ }).click();
  await expect(detail(page).getByRole('region', { name: '运行记录' })).toContainText('无法读取此工单的运行记录：连不上 AIHub。');
  await expect(detail(page).getByText('工单正文由主机返回。')).toBeVisible();
  await list(page).getByRole('button', { name: /#285/ }).click();
  await expect(detail(page).getByRole('heading', { name: /#285/ })).toBeVisible();
  await expect(detail(page).getByRole('region', { name: '运行记录' })).toHaveCount(0);
});


test('在跑的工作流卡片显示新状态名、原因；任务页仍显示任务结束状态 capped、interrupted', async ({ page }) => {
  await mock(page, { pane: true });
  await page.route(url => url.pathname === '/api/polyforge/cards', route => route.fulfill({ json: { cards: [
    { key: 'wi:lab:wi_285', wi: 'wi_285', profile: 'lab', workspace: home, project: 'sandbox', slug: 'sandbox#285',
      status: 'wrapping', group: 'running', reason: '推送失败：连接被拒', goal: items[2].goal },
    { key: 'wi:lab:wi_284', wi: 'wi_284', profile: 'lab', workspace: home, project: 'sandbox', slug: 'sandbox#284',
      status: 'paused', group: 'running', goal: '暂停的工单' }], failures: [] } }));
  await page.route(url => url.pathname === '/api/polyforge/tasks', route => route.fulfill({ json: { pairs: [], tasks: [
    { id: 'task_00000000000000c1', project: 'polyforge', goal: '达到上限的任务', status: 'capped', profile: 'public' },
    { id: 'task_00000000000000c2', project: 'polyforge', goal: '被中断的任务', status: 'interrupted', profile: 'public' }] } }));
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  const row = jobs.getByRole('button', { name: /sandbox#285/ });
  await expect(row.locator('.work-status')).toHaveText('收尾中');
  await expect(row).toContainText('推送失败：连接被拒');
  await expect(jobs.getByRole('button', { name: /sandbox#284/ }).locator('.work-status')).toHaveText('已暂停');
  await row.click();
  const head = conversation(page).locator('header').first();
  await expect(head.locator('.work-status')).toHaveText('收尾中');
  await expect(head).toContainText('推送失败：连接被拒');
  await subpage(page, '任务').click();
  await expect(list(page, '任务').getByRole('button', { name: /达到上限的任务/ }).locator('.work-status')).toHaveText('已达上限');
  await expect(list(page, '任务').getByRole('button', { name: /被中断的任务/ }).locator('.work-status')).toHaveText('已中断');
});

test('工单状态徽标只有一套配色：工单页 done 绿色，在跑的工作流运行中是蓝色', async ({ page }) => {
  await mock(page, { pane: true });
  await page.route(url => url.pathname === '/api/polyforge/cards', route => route.fulfill({ json: { cards: [
    { key: 'wi:public:wi_286', wi: 'wi_286', profile: 'public', workspace: home, project: 'polyforge', slug: 'polyforge#286',
      status: 'running', group: 'running', step: 'review', goal: items[0].goal }], failures: [] } }));
  await page.goto(url + '?app=1');
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  const tone = (name: string) => page.evaluate(variable => {
    const probe = document.querySelector('.app-shell')!.appendChild(document.createElement('i'));
    probe.style.color = `var(${variable})`;
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, name);
  const color = (badge: ReturnType<typeof page.locator>) => badge.evaluate(element => getComputedStyle(element).color);
  await page.getByRole('button', { name: '工单入口' }).click();
  const done = list(page).getByRole('button', { name: /#285/ }).locator('[data-status="done"]');
  await expect(done).toHaveText('已完成');
  expect(await color(done)).toBe(await tone('--green'));
  const jobsTool = page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行中的工作流', exact: true });
  if (await jobsTool.getAttribute('aria-expanded') !== 'true') await jobsTool.click();
  const card = jobs.getByRole('button', { name: /polyforge#286/ });
  await expect(card.locator('[data-status="running"]')).toHaveText('运行中');
  expect(await color(card.locator('[data-status="running"]'))).toBe(await tone('--blue'));
  await card.click();
  const running = conversation(page).locator('.run-conv-head [data-status="running"]');
  await expect(running).toHaveText('运行中');
  expect(await color(running)).toBe(await tone('--blue'));
  await expect(jobs.locator('.work-status')).not.toHaveCount(0);
});

test('停在「已完成」或「全部状态」时点已结束工单的链接：状态筛选不变，该行被选中', async ({ page }) => {
  await mock(page, { team: { aboutWi: 'sandbox#285', text: '请看 sandbox#285。' } });
  await page.goto(url + '?app=1');
  await page.getByRole('button', { name: '工单入口' }).click();
  const team = page.getByRole('complementary', { name: '团队消息', exact: true });
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '团队消息', exact: true }).click();
  await team.getByRole('button', { name: '周遥', exact: true }).click();
  for (const [pick, summary] of [[() => pickStatuses(page, ['已完成']), '已完成'], [() => pickPreset(page, '全部'), '状态']] as const) {
    await pick();
    await expect(statusButton(page)).toHaveText(summary);
    await expect(list(page).getByRole('button', { name: /#285/ })).toHaveAttribute('aria-pressed', 'false');
    await team.locator('.team-messages-actions').getByRole('button', { name: 'sandbox#285', exact: true }).click();
    await expect(list(page).getByRole('button', { name: /#285/ })).toHaveAttribute('aria-pressed', 'true');
    await expect(statusButton(page)).toHaveText(summary);
    await expect(detail(page).getByRole('heading', { name: '#285 干净环境部署验证' })).toBeVisible();
  }
});

test('在跑的工作流的工单链接只用一次：目标不在卡片里时什么都不开；选中后重连不再打开那张工单', async ({ page }) => {
  await mock(page, { job: true });
  let cards = false;
  const card = (wi: string, slug: string) => ({ key: `wi:public:${wi}`, wi, profile: 'public', workspace: home, project: 'polyforge', slug, status: 'running', group: 'running', goal: slug });
  await page.route(url => url.pathname === '/api/polyforge/cards', route => route.fulfill({ json: { failures: [],
    cards: cards ? [card('wi_999', 'polyforge#999'), card('wi_286', 'polyforge#286')] : [] } }));
  await page.route(url => url.pathname === '/api/web-auth', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { enabled: true, authenticated: true } }) : route.fulfill({ json: { ok: true } }));
  await page.goto(url + '?app=1');
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  const shown = conversation(page).locator('.run-conv-ref');
  const openRunning = async () => {
    await page.getByRole('button', { name: '工单入口' }).click();
    await list(page).getByRole('button', { name: /#286/ }).click();
    await detail(page).getByRole('button', { name: '打开运行工单' }).click();
  };

  await expect(jobs.getByText('暂无运行中的工作流')).toBeVisible();
  await openRunning();
  await expect(jobs).toBeVisible();
  await expect(shown).toHaveCount(0);

  cards = true;
  await jobs.getByRole('button', { name: '刷新运行中的工作流', exact: true }).click();
  await expect(jobs.getByRole('button', { name: /polyforge#286/ })).toBeVisible();
  await expect(shown).toHaveText('polyforge#999');
  await openRunning();
  await expect(shown).toHaveText('polyforge#286');
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await goToSettings(page, '此主机');
  await settings.getByRole('button', { name: '退出此浏览器', exact: true }).click();
  await page.getByRole('dialog', { name: '退出此浏览器？' }).getByRole('button', { name: '退出', exact: true }).click();
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(jobs.getByRole('button', { name: /polyforge#286/ })).toBeVisible();
  await expect(shown).toHaveText('polyforge#999');
});

test('在跑的工作流卡片的提示：读取中是状态，失败是警示，刷新后重读，空列表是普通提示', async ({ page }) => {
  await mock(page, { pane: true });
  let answer: 'held' | 'empty' = 'held';
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname === '/api/polyforge/cards', async route => {
    if (answer === 'empty') return route.fulfill({ json: { cards: [], failures: [] } });
    await held;
    return route.fulfill({ status: 500, json: { error: '主机读取工单失败。' } });
  });
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  await expect(jobs.getByRole('status').filter({ hasText: '正在读取工单列表…' })).toBeVisible();
  await expect(jobs.getByRole('alert')).toHaveCount(0);
  release();
  await expect(jobs.getByRole('alert')).toBeVisible();
  await expect(jobs.getByText('正在读取工单列表…')).toHaveCount(0);
  answer = 'empty';
  await jobs.getByRole('button', { name: '刷新运行中的工作流', exact: true }).click();
  const empty = jobs.getByText('暂无运行中的工作流', { exact: true });
  await expect(empty).toBeVisible();
  await expect(jobs.getByRole('alert')).toHaveCount(0);
  await expect(jobs.getByRole('status').filter({ hasText: '暂无运行中的工作流' })).toHaveCount(0);
});

test('在跑的工作流刷新：打开的详情保持显示，刷新按钮不抢走焦点', async ({ page }) => {
  const { requests } = await mock(page, { pane: true });
  let gate: Promise<void> | undefined;
  await page.route(url => url.pathname === '/api/polyforge/cards', async route => {
    await gate;
    return route.fallback();
  });
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  await jobs.getByRole('button', { name: /^任务 / }).click();
  const heading = page.getByRole('dialog', { name: /^运行详情 task_/ }).getByRole('heading', { name: '分析会话工作台的导航' });
  await expect(heading).toBeVisible();
  const refresh = jobs.getByRole('button', { name: '刷新运行中的工作流', exact: true });
  let open!: () => void;
  gate = new Promise(resolve => { open = resolve; });
  await refresh.click();
  await expect(heading).toBeVisible();
  await expect(refresh).toBeFocused();
  await expect(jobs.getByText('正在读取工单列表…')).toHaveCount(0);
  open();
  gate = undefined;
  await expect.poll(() => requests.filter(path => path === 'GET /api/polyforge/cards')).toHaveLength(2);
  await expect(heading).toBeVisible();
  await expect(refresh).toBeFocused();
});

test('滚到底时列表正在按新范围重读：新第一页行数不变也会继续自动加载下一页', async ({ page }) => {
  const { requests } = await mock(page, { more: 48 });
  let gate: Promise<void> | undefined;
  await page.route(url => url.pathname === '/api/polyforge/work-items' && !url.searchParams.has('cursor'), async route => {
    await gate;
    return route.fallback();
  });
  try {
    await page.goto(url + '?app=1');
    await page.getByRole('button', { name: '工单入口' }).click();
    await expect(list(page).getByRole('button', { name: /^#|^\S+#\d+/ })).toHaveCount(50);
    let open!: () => void;
    gate = new Promise(resolve => { open = resolve; });
    const firstReads = () => requests.filter(path => path === `GET /api/polyforge/work-items${scoped({ status: 'all' })}`).length;
    const before = firstReads();
    index.workspaces.push({ path: '/workspace/extra', name: 'extra', bindings: [{ profile: 'public', projects: ['extra'] }] });
    const sessions = page.getByLabel('会话列表', { exact: true });
    await sessions.evaluate(el => { el.scrollTop = 0; });
    await sessions.hover();
    await page.waitForTimeout(350);
    await page.mouse.wheel(0, -120);
    await expect.poll(async () => Object.keys(await projectChoices(page))).toEqual(['polyforge', 'web', 'extra']);
    await list(page).evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.waitForTimeout(300);
    expect(requests.some(path => path.includes('cursor='))).toBe(false);
    open();
    gate = undefined;
    await expect.poll(firstReads).toBe(before + 1);
    await expect(page.locator('.work-list .list-end')).toHaveText('已全部加载');
    expect(requests).toContain(`GET /api/polyforge/work-items${scoped({ status: 'all', cursor: 'p50' })}`);
  } finally {
    index.workspaces.splice(2);
  }
});

test('建工单的「目标」换行时续写 Markdown 列表，空项再换行结束列表', async ({ page }) => {
  await mock(page, { create: 'ok' });
  await page.goto(url);
  const dialog = await openCreate(page);
  const goal = dialog.getByRole('textbox', { name: '目标' });
  await goal.pressSequentially('## Acceptance');
  await goal.press('Enter');
  await goal.pressSequentially('- [ ] AC1 章节齐全');
  await goal.press('Enter');
  await expect(goal).toHaveValue('## Acceptance\n- [ ] AC1 章节齐全\n- [ ] ');
  await goal.press('Enter');
  await expect(goal).toHaveValue('## Acceptance\n- [ ] AC1 章节齐全\n');
});

test('旧版本工单在草稿、等你确认与已结束状态都按普通工单打开，没有「等确认发布」和「确认发版」', async ({ page }) => {
  await mock(page, { legacyRelease: true });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#293/ }).click();
  await expect(detail(page).locator('.work-status')).toHaveText('草稿');
  await expect(detail(page).getByRole('group', { name: '还没聊清楚' })).toBeVisible();
  await expect(detail(page).getByRole('group', { name: '确认发版' })).toHaveCount(0);
  await list(page).getByRole('button', { name: /#294/ }).click();
  await expect(detail(page).locator('.work-status')).toHaveText('等你确认');
  await expect(detail(page).getByRole('group', { name: '等你确认' })).toBeVisible();
  await expect(detail(page).getByRole('group', { name: '确认发版' })).toHaveCount(0);
  await list(page).getByRole('button', { name: /#295/ }).click();
  await expect(detail(page).locator('.work-status')).toHaveText('已完成');
  await expect(detail(page).getByRole('group', { name: '确认发版' })).toHaveCount(0);
});

test('工单详情显示票管家状态并能重启运行中的票管家', async ({ page }) => {
  const { restarts } = await mock(page, { ticketButler: true });
  await openRunningItem(page);
  const butler = detail(page).getByRole('region', { name: '启动智能体', exact: true });
  await expect(butler).toContainText('启动智能体运行中');
  await expect(butler.getByRole('button', { name: '打开会话', exact: true })).toHaveCount(0);
  await expect(butler.getByRole('region', { name: '启动智能体会话', exact: true })).toContainText('票管家正在推进。');
  await butler.getByRole('button', { name: '重启启动智能体', exact: true }).click();
  await expect.poll(() => restarts).toEqual([{ wi: 'wi_286' }]);
});

test('别的主机停下的票在工单页写明主机、时间和原因；没有运行记录的草稿仍是原来那句，不多读详情', async ({ page }) => {
  const { requests, setRow } = await mock(page, { displayStatuses: true });
  const stopped = { at: new Date(new Date().getFullYear(), 11, 5, 14, 20).toISOString(), machine: 'build-host-2', note: 'parked:env: disk is full' };
  setRow('wi_310', { stopped } as Partial<ListRow>);
  await page.route('**/api/polyforge/runs/wi_31*', route => route.fulfill({ status: 404, json: { error: 'Run not open: wi_31' } }));
  await page.goto(url + '?app=1');
  await page.getByRole('button', { name: '工单入口' }).click();
  await list(page).getByRole('button', { name: /#310/ }).click();
  const execution = detail(page).getByRole('region', { name: '执行步骤', exact: true });
  await expect(execution.getByText('这张工单 12-05 14:20 在主机 build-host-2 上停下，此主机没有它的执行步骤。', { exact: true })).toBeVisible();
  await expect(execution.locator('.run-stopped-note')).toHaveText('parked:env: disk is full');
  await expect(execution.getByText(/「继续 polyforge#310」.*「取消 polyforge#310」/)).toBeVisible();
  const own = (wi: string) => requests.filter(request => request === `GET /api/polyforge/work-items/${wi}?profile=public`).length;
  expect(own('wi_310')).toBeGreaterThan(0);
  if (process.env.CLIENT_SHOTS === '1') await page.screenshot({ path: test.info().outputPath('stopped-elsewhere-page.png'), animations: 'disabled' });
  await list(page).getByRole('button', { name: /#311/ }).click();
  await expect(execution.getByText('此主机没有此工单的运行记录，没有可读的执行步骤。', { exact: true })).toBeVisible();
  expect(own('wi_311')).toBe(0);
});

test('a ticket\'s 反馈 still offers its conversation', async ({ page }) => {
  const previews: Record<string, unknown>[] = [];
  await mock(page);
  await page.route('**/api/feedback/preview', route => {
    const body = route.request().postDataJSON() as { wi?: string; profile?: string; include?: string[] };
    previews.push(body);
    return route.fulfill({ json: { draft: { kind: 'bug', versions: { pf: 'v0.3.0' }, items: [
      { id: 'system', label: 'System', content: 'os: linux', bytes: 8, keep: true },
      ...(body.include?.includes('chat') ? [{ id: 'chat', label: 'Step agent conversation', content: 'step review: running', bytes: 20, keep: true }] : []),
    ] } } });
  });
  await page.goto(url + '?app=1');
  await page.getByRole('button', { name: '工单入口' }).click();
  await list(page).getByRole('button', { name: /#286/ }).click();
  await detail(page).getByRole('region', { name: '执行步骤', exact: true })
    .getByRole('button', { name: '反馈', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '反馈问题', exact: true });
  await expect(dialog).toBeVisible();
  const chat = dialog.getByRole('checkbox', { name: '附上聊天内容' });
  await expect(chat).toBeVisible();
  await expect(chat).not.toBeChecked();
  await expect.poll(() => previews.at(-1)).toMatchObject({ wi: 'wi_286', profile: 'public', include: [] });
  await chat.check();
  await expect.poll(() => previews.at(-1)).toMatchObject({ wi: 'wi_286', profile: 'public', include: ['chat'] });
  await expect(dialog.locator('.feedback-item').filter({ hasText: '聊天内容' })).toContainText('step review: running');
});

const jiraUrl = 'https://example.atlassian.net/browse/PLAT-128';
const refusal = '没有直接到「完成」类的流转，要先经过「待验收」；Jira 的原话：Transition is not valid for this issue';
const jiraStates: [string, NonNullable<ListRow['jira']>, string][] = [
  ['filed', { key: 'PLAT-128', url: jiraUrl, error: '' }, 'PLAT-128 ↗'],
  ['filing', { key: '', url: '', error: '' }, '正在创建…'],
  ['not-filed', { key: '', url: '', error: '张三的 Jira 登录失效了，要他在设置里重新连接' }, '创建失败：张三的 Jira 登录失效了，要他在设置里重新连接。'],
  ['not-written', { key: 'PLAT-128', url: jiraUrl, error: refusal }, `PLAT-128 ↗同步失败：${refusal}。会自动重试。`],
];

for (const phone of [false, true]) test(`工单详情有对应的 Jira 任务，没建成、没写进去各说一句，不同步的没有这一行（${phone ? '手机 390' : '电脑 1440'}）`, async ({ browser }, testInfo) => {
  const context = await browser.newContext(phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 980 } });
  const page = await context.newPage();
  const { setRow } = await mock(page);
  await context.route(jiraUrl, route => route.fulfill({ contentType: 'text/html', body: 'PLAT-128' }));
  const jira = detail(page).locator('.work-jira');
  const open = async () => {
    await page.goto(url);
    await list(page).getByRole('button', { name: /#280/ }).click();
    await expect(detail(page)).toContainText('工单正文由主机返回。');
  };
  for (const [name, state, text] of jiraStates) {
    setRow('wi_280', { jira: state });
    await open();
    await expect(jira.locator('dd')).toHaveText(text);
    await expect(jira.getByRole('link')).toHaveCount(state.key ? 1 : 0);
    await noOverflow(page, '.work-detail');
    await page.screenshot({ path: testInfo.outputPath(`jira-${name}-${phone ? 390 : 1440}.png`) });
  }
  const opened = context.waitForEvent('page');
  await jira.getByRole('link', { name: 'PLAT-128 ↗' }).click();
  await expect(await opened).toHaveURL(jiraUrl);
  setRow('wi_280', { jira: undefined });
  await open();
  await expect(jira).toHaveCount(0);
  await context.close();
});

test('绑着已去掉的工作流、还没开跑的票在详情里写清原因并给「在会话里聊」入口，不显示开跑按钮', async ({ page }, testInfo) => {
  const reason = '这个工作流已经去掉，到会话里换一个';
  const { setRow } = await mock(page, { prep: 'human', prepStatus: 'ready' });
  setRow('wi_291', { bundle_name: 'epic', displayStatus: 'ready', displayReason: reason });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#291/ }).click();
  const box = detail(page).locator('.work-prep-decision');
  await expect(box).toContainText(reason);
  await expect(box.getByRole('button', { name: '执行' })).toHaveCount(0);
  await expect(box.getByRole('button', { name: '在会话里聊' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('removed-workflow-ready.png') });
  await box.getByRole('button', { name: '在会话里聊' }).click();
  await expect(page.getByRole('status', { name: '新会话' })).toContainText('pf file edit polyforge#291 --bundle');

  setRow('wi_291', { status: 'needs_owner', bundle_name: 'integrate', displayStatus: 'awaiting_analysis', displayReason: reason });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#291/ }).click();
  await expect(box).toContainText(reason);
  await expect(box.getByRole('button', { name: '确认并执行' })).toHaveCount(0);
  await expect(box.getByRole('button', { name: '在会话里聊' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('removed-workflow-needs-owner.png') });

  setRow('wi_291', { status: 'draft', bundle_name: 'release', displayStatus: 'draft', displayReason: reason });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#291/ }).click();
  await expect(box).toContainText(reason);
  await expect(box.getByRole('button', { name: '在会话里聊' })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('removed-workflow-draft.png') });

  setRow('wi_291', { status: 'ready', bundle_name: 'epic', childCount: 2, displayStatus: 'ready', displayReason: reason });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#291/ }).click();
  await box.getByRole('button', { name: '在会话里聊' }).click();
  await expect(page.getByRole('status', { name: '新会话' })).toContainText('子票还没开工就改绑，已经开工的改不了，子票做完后取消它（pf cancel polyforge#291）');
});

for (const zeroBindings of [false, true]) {
  test(`直接打开已删除项目的工单链接显示「项目已删除」（${zeroBindings ? '零绑定' : '保留其他绑定'}）`, async ({ page }) => {
    let deletedUnbound = false;
    await mock(page, { team: { aboutWi: 'deleted#9', text: '请看 deleted#9。' } });
    await page.route('**/api/workspaces', route => route.fulfill({
      json: {
        ...index,
        cells: [{ profile: 'public', state: 'serving', configHash: null }],
        workspaces: zeroBindings && deletedUnbound
          ? [{ path: home, name: 'polyforge', bindings: [] }]
          : index.workspaces,
      },
    }));
    await page.route('**/api/polyforge/work-items/deleted*', route => route.fulfill({
      status: 410,
      json: { error: '项目已删除。', reason: 'PROJECT_DELETED' },
    }));
    await page.goto(url + '?app=1');
    const tools = page.getByRole('group', { name: '工作区工具' });
    await tools.getByRole('button', { name: '团队消息', exact: true }).click();
    const team = page.getByRole('complementary', { name: '团队消息', exact: true });
    await team.getByRole('button', { name: '周遥', exact: true }).click();
    deletedUnbound = true;
    await team.locator('.team-messages-actions').getByRole('button', { name: 'deleted#9', exact: true }).click();
    const notice = page.locator('.work-notice');
    await expect(notice.getByRole('alert')).toHaveText('项目已删除。');
    if (zeroBindings) {
      await expect(page.getByText('工作空间「polyforge」未配置 AIHub · 项目')).toBeVisible();
      await notice.getByRole('button', { name: '关闭', exact: true }).click();
      await expect(notice).toHaveCount(0);
    }
  });
}

test('跨 AIHub 链接指向已删除项目时先探测来源 AIHub，不误开同名活项目，且仅在 reason 为 PROJECT_DELETED 时判已删除', async ({ page }) => {
  for (const mode of ['deleted', 'reasonless-410'] as const) {
    const seenProfiles: string[] = [];
    await mock(page, { team: { aboutWi: 'shop#12', text: '请看 shop#12。' } });
    await page.route('**/api/workspaces', route => route.fulfill({
      json: {
        ...index,
        cells: [
          { profile: 'lab', state: 'serving', configHash: null },
          { profile: 'team', state: 'serving', configHash: null },
        ],
        workspaces: [
          { path: home, name: 'polyforge', bindings: [{ profile: 'lab', projects: ['blog'] }] },
          { path: '/fixture/store', name: 'store', bindings: [{ profile: 'team', projects: ['shop'] }] },
        ],
      },
    }));
    await page.route('**/api/polyforge/work-items/*', route => {
      const reqUrl = new URL(route.request().url());
      if (!reqUrl.pathname.includes('shop') && !reqUrl.pathname.includes('wi_team_shop')) return route.fallback();
      const profile = reqUrl.searchParams.get('profile') ?? '';
      if (reqUrl.pathname.includes('shop')) seenProfiles.push(profile);
      if (profile === 'lab') {
        return route.fulfill({
          status: 410,
          json: mode === 'deleted' ? { error: '项目已删除。', reason: 'PROJECT_DELETED' } : { error: 'gone' },
        });
      }
      return route.fulfill({
        json: {
          item: {
            profile: 'team', id: 'wi_team_shop', slug: 'shop#12', project: 'shop',
            status: 'done', goal: '另一个 AIHub 的同名项目工单', updated_at: at, created_at: at,
          },
        },
      });
    });
    await page.goto(url + '?app=1');
    const tools = page.getByRole('group', { name: '工作区工具' });
    await tools.getByRole('button', { name: '团队消息', exact: true }).click();
    const team = page.getByRole('complementary', { name: '团队消息', exact: true });
    await team.getByRole('button', { name: '周遥', exact: true }).click();
    await team.locator('.team-messages-actions').getByRole('button', { name: 'shop#12', exact: true }).click();
    if (mode === 'deleted') {
      await expect(page.locator('.work-notice').getByRole('alert')).toHaveText('项目已删除。');
      expect(seenProfiles).toEqual(['lab']);
    } else {
      await expect(page.locator('.work-notice')).toHaveCount(0);
      await expect(page.getByText('另一个 AIHub 的同名项目工单')).toBeVisible();
      expect(seenProfiles).toEqual(['lab', 'team']);
    }
  }
});
