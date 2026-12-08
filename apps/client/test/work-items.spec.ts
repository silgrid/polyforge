// carries: apps/client/src/renderer/WorkItemsView.tsx, apps/client/src/renderer/work-items-view.css, apps/client/src/renderer/WorkStepPreview.tsx, apps/client/src/renderer/work-step-preview.css, apps/client/src/renderer/JobsPane.tsx, apps/client/src/renderer/JobAnswer.tsx, apps/client/src/renderer/jobs-pane.css, apps/client/src/renderer/MemoryView.tsx, apps/client/src/renderer/memory-view.css, apps/client/src/renderer/ScopePicker.tsx, apps/client/src/renderer/scope-picker.css, apps/client/src/renderer/ReadFailure.tsx, apps/client/src/renderer/read-failure.css, apps/client/src/renderer/markdown-list-continuation.ts, apps/client/src/renderer/mobile-shell.ts
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { expectSettingsPage, goToSettings } from './settings-nav.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pickScope, scopeButton, scopeChoices, scopeGroup, scopeMenu } from './scope-picker.ts';
import { viteHarness } from './vite-harness.ts';

// The host's list rows (workstation/service/work-items.ts): the AIHub's status, and `awaiting` for a job on this host waiting
// for the owner's answer (no AIHub status says so).
type ListRow = { id: string; slug: string; project: string; goal: string; status: string; profile: string; bundle_name?: string;
  awaiting?: true; currentStep?: string; readonly updatedAt?: string;
  /** The AIHub summary row's child_count (polyforge#286): a work item with children is an epic. */
  childCount?: number };
const items: ListRow[] = [
  { id: 'wi_286', slug: 'polyforge#286', project: 'polyforge', goal: '新 App 首期架构与最小闭环', status: 'running', awaiting: true, profile: 'public', bundle_name: 'develop',
    // Two minutes before each read, not before the file loaded: a slow run must still show 「2分钟前」.
    currentStep: 'review', get updatedAt() { return new Date(Date.now() - 120_000).toISOString(); } },
  // The types (WorkItemsView workType): an epic with children, a release, a registration ticket (no lane).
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
const question = '确认首期支持平台';
const at = '2026-11-29T09:39:00Z';
const longBody = `# 实施范围\n${'逐项核对服务边界和验收范围。\n'.repeat(60)}\n工单正文末尾。`;
const workflow = ['build', 'review', 'sync', 'verification', 'publish', 'merge'].map(id => ({ id }));
// The workstation's connected models, as its Settings read them; `sonnet[1m]` is no pf candidate and never offered.
const catalogs = {
  pi: [{ id: 'gpt-6.1-sol', name: 'GPT 6.1 Sol', provider: 'gateway', reasoning: true, efforts: ['off', 'low', 'medium', 'high'] },
    { id: 'plain-chat', name: 'Plain Chat', provider: 'gateway', reasoning: false, efforts: ['off'] }],
  claude: [{ id: 'claude-sonnet-5', name: 'Claude Sonnet 5', efforts: ['low', 'medium', 'high', 'max'] },
    { id: 'claude-haiku-5', name: 'Claude Haiku 5', efforts: [] }, { id: 'sonnet[1m]', name: 'Sonnet 1M', efforts: ['high'] }],
};
const memories = [
  { id: 'review', title: '首期平台评审', project: 'polyforge', type: '设计笔记', updatedAt: new Date().toISOString(), text: '本轮评审记录。' },
  { id: 'identity #2', title: '连接名称和标识分开', project: 'polyforge', type: '交互约定', updatedAt: new Date(Date.now() - 86_400_000).toISOString(),
    text: '连接的显示名称可以修改。原有模型引用仍用稳定标识。会话设置与工作机任务认证分别标明作用范围。' },
  { id: 'checklist', title: '干净环境验收清单', project: 'sandbox', type: '验收笔记', updatedAt: new Date(Date.now() - 86_400_000).toISOString(), text: '检查首次启动的状态。' },
];
// The session's workspace maps two Cells' projects; another workspace maps a third.
const home = '/workspace/polyforge';
const index = {
  root: '/workspace', hostRoot: null, unregistered: [], cells: [],
  workspaces: [
    { path: home, name: 'polyforge', bindings: [{ profile: 'public', projects: ['polyforge'] }, { profile: 'lab', projects: ['sandbox'] }] },
    { path: '/workspace/web', name: 'web', bindings: [{ profile: 'public', projects: ['web'] }] },
  ],
};
const scoped = (values: Record<string, string> = {}) => `?${new URLSearchParams({ workspace: home, ...values })}`;
const cell = (wi: string, profile = 'public') => `?${new URLSearchParams({ wi, profile, workspace: home })}`;
// The review step's agent conversation, as `pf watch --transcript` answers it (polyforge#287).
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

/**
 * The host's status views (work-items.ts viewStatuses): `active` the unfinished statuses, `awaiting` the jobs waiting
 * for an answer, `all`, or a comma-separated list of AIHub statuses read as one list.
 */
const unfinished = ['draft', 'needs_owner', 'ready', 'running', 'paused', 'parked', 'wrapping'];
const inView = (view: string, row: ListRow) => view === 'all' || (view === 'active' ? unfinished.includes(row.status)
  : view === 'awaiting' ? row.awaiting === true : view.split(',').includes(row.status));
/** A project with a long name and a work item with a long title (option `long`): the toolbar and the row's two lines. */
const longProject = 'polyforge-client-desktop-and-workstation-shell';
const longGoal = '把工作站客户端的工单页、记忆页与右侧运行工单栏统一到同一套筛选条与列表布局，并核对窄屏、深色主题和读屏的表现，' +
  '确认长标题在列表行里最多显示两行，其余以省略号收尾，完整标题仍可在悬停提示中读到';
const longRow: ListRow = { id: 'wi_77', slug: `${longProject}#77`, project: longProject, goal: longGoal, status: 'ready', profile: 'public',
  bundle_name: 'develop' };
const longIndex = { ...index, workspaces: [{ ...index.workspaces[0], bindings: [...index.workspaces[0].bindings,
  { profile: 'public', projects: [longProject] }] }, index.workspaces[1]] };
/** `count` more ready work items of public·polyforge, newest first, after the four above. */
const extraRows = (count: number): ListRow[] => Array.from({ length: count }, (_, index) => ({
  id: `wi_${1000 - index}`, slug: `polyforge#${1000 - index}`, project: 'polyforge', goal: `批量工单 ${1000 - index}`, status: 'ready', profile: 'public',
  bundle_name: 'develop',
}));

async function mock(page: Page, options: {
  failList?: boolean; tasksUnavailable?: boolean; partialList?: boolean;
  /** More ready rows to page through, `pageSize` (default 50) a page; `failPage`: the page at this offset fails once. */
  more?: number; pageSize?: number; failPage?: number;
  answer?: 'ack' | 'lost' | 'refused'; answerRefusal?: string; unbound?: boolean; longDetail?: boolean; missingCurrentStep?: boolean;
  /** The session's workspace also maps `longProject`, which holds one work item with a long title (`longRow`). */
  long?: boolean;
  overrideRefusal?: string; create?: 'ok' | 'refused' | 'unknown' | 'garbled'; pane?: boolean;
  /** Each create waits for the next gate (in order) before the host answers. */
  createGates?: Promise<void>[];
  /** GET /api/workflows (the create form's 工作流 choices) fails. */
  workflowsFail?: boolean;
  team?: { aboutWi: string; text: string }; transcript?: 'ready' | 'running' | 'not-found' | 'unrounded' | 'starting';
  /** A blocked work item wi_290 pinned to a public version whose step loosens network access this host has not confirmed. */
  laneConfirm?: boolean;
  /** A work item wi_291 waiting on a person's answers (needs_owner), started by a person or an AI, or filed without a lane for its analysis to suggest one (micro). */
  prep?: 'human' | 'ai' | 'suggest';
  /** A ready work item wi_292 whose dependency blocker is parked for a person (前置被搁置). */
  parkedBlocker?: boolean;
  /** A version ticket wi_293 of milestone v2 the release gate handed over (needs_owner); 'refused': the host refuses its confirmation. */
  version?: 'ok' | 'refused';
  /** The body the host returns for a work item, by its wi_ ID. */
  bodies?: Record<string, string>;
  /** The review step's pending question, by default `question`. */
  questionText?: string;
  /** The comments the host returns with a work item's detail, by its wi_ ID. */
  comments?: Record<string, unknown[]>;
  /** The run notes the host returns with a work item's detail, or why it could not read them, by its wi_ ID. */
  notes?: Record<string, unknown[] | string>;
} = {}) {
  /** The host's watch answer of a work item other than wi_286 (default `{ status: null }`); setWatch changes it. */
  const watches = new Map<string, unknown>();
  const requests: string[] = [];
  const answers: unknown[] = [];
  const overrides: unknown[] = [];
  const queue = [...items, ...(options.long ? [longRow] : []), ...extraRows(options.more ?? 0),
    ...(options.laneConfirm ? [{ id: 'wi_290', slug: 'polyforge#290', project: 'polyforge', profile: 'public', status: 'parked', goal: '抓取发布说明',
      bundle_name: 'net-x', updatedAt: at }] : []),
    ...(options.prep ? [{ id: 'wi_291', slug: 'polyforge#291', project: 'polyforge', profile: 'public', status: 'needs_owner', goal: '默认关闭遥测',
      updatedAt: at, prepAsks: [{ trigger: '改变产品行为', text: '遥测默认开还是关？推荐：关' }],
      ...(options.prep === 'suggest' ? { source: 'human', suggestLane: true, suggestedLane: 'micro' } : { bundle_name: 'develop', source: options.prep }) }] : []),
    ...(options.version ? [{ id: 'wi_293', slug: 'polyforge#293', project: 'polyforge', profile: 'public', status: 'needs_owner', goal: '发版 v2',
      updatedAt: at, version: 'v2', source: 'schedule:release-ticket' }] : []),
    ...(options.parkedBlocker ? [{ id: 'wi_292', slug: 'polyforge#292', project: 'polyforge', profile: 'public', status: 'ready', goal: '接着做发布说明',
      bundle_name: 'develop', updatedAt: at, blockerParked: ['polyforge#290'] }] : [])];
  const preps: unknown[] = [];
  const confirmations: unknown[] = [];
  let confirmed = false;
  const workspaces = options.long ? longIndex : index;
  const pageSize = options.pageSize ?? 50;
  let failPage = options.failPage;
  let pageGate: Promise<void> | undefined;
  const created: unknown[] = [];
  const transcripts: string[] = [];
  const timeline = [...reviewTranscript];
  const transcriptMode = options.transcript ?? 'ready';
  let transcriptRunning = transcriptMode === 'running';
  // `starting`: the sync step has no dispatch until `startSync`, then one whose process runs.
  let syncStarted = false;
  const dispatch = new Map(workflow.map(({ id }) => [id, {
    id, skippable: id === 'merge', canOverrideModels: id !== 'build', ...(id === 'build' ? { status: 'done', modelOverrideReason: 'build 已完成且不会再次派发' } : {}),
    ...(id === 'review' ? { status: 'in_progress', effective: ['claude:claude-opus-5-5:high'], source: 'pf submit --models' } : {}),
  } as Record<string, unknown>]));
  let failList = options.failList;
  let pending: { id: string; question: string; step: string; askedAt: string } | undefined = {
    id: 'review:1', question: options.questionText ?? question, step: 'review', askedAt: at,
  };
  let overrideGate: Promise<void> | undefined;
  // In scope: the Pairs of the requested workspace (all registered ones without it), narrowed by profile and project.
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
    // The workspace index and the page's UI state are read by every data view; the trace keeps the data requests.
    if (pathname === '/api/workspaces') return send(options.unbound
      ? { ...index, workspaces: [{ path: home, name: 'polyforge', bindings: [] }] } : workspaces);
    if (pathname === '/api/client-state') return send({ state: {} });
    if (pathname === '/api/polyforge/transcript') transcripts.push(search);
    else requests.push(`${request.method()} ${pathname}${search}`);
    if (pathname === '/api/polyforge/answer' && request.method() === 'POST') {
      const input = request.postDataJSON();
      answers.push(input);
      if (options.answer === 'lost') return route.abort();
      // The workstation's preflight found the work item out of the workspace's scope: nothing was recorded.
      if (options.answer === 'refused') {
        return send({ ok: false, outcome: 'refused', error: options.answerRefusal ?? '工单所属项目不属于此工作空间。' }, 403);
      }
      if (options.answer !== 'ack' || !pending || input.wi !== 'wi_286' || input.profile !== 'public') return send({}, 400);
      const askAt = pending.askedAt;
      pending = undefined;
      return send({ ok: true, ack: { kind: 'reply', step: 'review', askAt, at, delivered: false, disposition: 'queued' } });
    }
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
    // 待人回答 (workstation/service/work-items.ts POST /api/polyforge/prep): confirm makes it ready, answer sends it to draft.
    if (pathname === '/api/polyforge/prep' && request.method() === 'POST') {
      const input = request.postDataJSON();
      preps.push(input);
      if (input.wi === 'wi_293' && options.version === 'refused') {
        return send({ ok: false, outcome: 'refused', error: 'CORE-409: 发版门禁没有通过，什么都没有改', code: 'CORE-409' }, 409);
      }
      const row = queue.find(item => item.id === input.wi);
      if (row) row.status = input.action === 'confirm' ? 'ready' : 'draft';
      if (row && input.bundle) Object.assign(row, { bundle_name: input.bundle, suggestLane: undefined, suggestedLane: undefined });
      return send({ ok: true, action: input.action });
    }
    // 确认并继续 (workstation/service/workflows.ts /api/workflow-confirmations): the pinned version's unconfirmed keys.
    if (pathname === '/api/workflow-confirmations') {
      if (request.method() === 'POST') {
        confirmations.push(request.postDataJSON());
        confirmed = true;
        const row = queue.find(item => item.id === 'wi_290');
        if (row) row.status = 'ready';
        return send({ ok: true, wi: 'wi_290', confirmed: ['fetch.network=open'], resumed: true });
      }
      const pinned = searchParams.get('wi') === 'wi_290';
      return send({ wi: searchParams.get('wi'), pin: pinned ? { name: 'net-x', version: 2, hash: 'sha256:aa' } : null,
        looser: pinned ? ['fetch.network=open'] : [], unconfirmed: pinned && !confirmed ? ['fetch.network=open'] : [] });
    }
    if (pathname === '/api/polyforge/work-items' && request.method() === 'POST') {
      const input = request.postDataJSON();
      created.push(input);
      await options.createGates?.shift();
      if (options.create === 'refused' && input.bundle === 'nope') {
        return send({ ok: false, outcome: 'refused', error: 'CORE-400: bundle "nope" is not a lane of project polyforge' }, 409);
      }
      // pf files a new work item as a draft, a lane or none: preparation makes it ready.
      const item = { id: 'wi_287', slug: `${input.project}#287`, project: input.project, profile: input.profile, status: 'draft',
        goal: input.goal, bundle_name: input.bundle, ...(input.suggest ? { suggestLane: true } : {}) };
      queue.unshift(item);
      if (options.create === 'unknown') return send({ ok: false, outcome: 'unknown', error: '无法确认工单是否已创建，请刷新核对，勿重复提交。' }, 502);
      if (options.create === 'garbled') return send({ ok: true, item: { id: item.id } });
      return send({ ok: true, item });
    }
    if (request.method() !== 'GET') return route.fulfill({ status: 405 });
    if (pathname === '/api/settings') return send({ harnessCatalogs: catalogs });
    // The workspace's lane set (workstation/service/workflows.ts, WFS interface §1.1): the built-in lanes, each mapped
    // project's installs of public workflows (AIHub's registry) and the workspace's local lanes.
    if (pathname === '/api/workflows') {
      if (options.workflowsFail) return send({ error: 'pf 不可用。' }, 503);
      const row = (name: string, source: string) => ({ name, source, description: '', steps: 3, ok: true, errors: 0, shadowed: false, drafts: [] });
      const install = (name: string, version: number, latest: number, status = 'active') => ({ name, version, latest, status, contentHash: 'h', installedBy: 'u', installedAt: 't' });
      return send({ workspace: searchParams.get('workspace'), workflowsDir: '/release/workflows',
        builtin: ['develop', 'epic', 'integrate', 'micro', 'release'].map(name => row(name, 'builtin')),
        local: [row('docs-review', 'workspace'), row('nope', 'workspace')], drafts: [], migration: [],
        hubs: [{ profile: 'public', builtin: false, registry: 'ok', me: null, catalog: [], deleted: [], projects: ['polyforge'], canInstall: false,
          installs: [install('team-review', 1, 2), install('old-flow', 2, 2, 'deleted')] }] });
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
      if (searchParams.get('profile') !== 'public' || searchParams.get('workspace') !== home) return send({}, 403);
      // The workstation's wording (B): no capsule of the work item here.
      if (transcriptMode === 'not-found') return send({ transcript: null, unavailable: '本机无此工单的步骤记录' });
      const spawn = searchParams.get('spawn');
      // The workstation takes a spawn alone, or a step with an optional round of at least 1.
      if ((spawn && (searchParams.has('step') || searchParams.has('round'))) || searchParams.get('round') === '0') return send({ error: 'bad selection' }, 400);
      const step = searchParams.get('step') ?? 'review';
      const after = Number(searchParams.get('after') ?? 0);
      // `unrounded`: review also has an older dispatch (spawn 2) journaled before pf recorded rounds; round 1 is spawn 4.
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
    if (pathname === '/api/sessions') return send({ sessions: [] });
    if (pathname === '/api/harnesses') return send({ harnesses: [{ id: 'pi', state: 'ready' }, { id: 'claude', state: 'missing' }] });
    if (options.answer || options.pane) {
      if (pathname === '/api/polyforge/cards') return send({ pfPresent: true, cards: [{
        job: { wi: 'wi_286', slug: 'polyforge#286', profile: 'public', status: pending ? 'needs_input' : 'running' }, currentStep: 'review',
        goal: items[0].goal, model: 'claude:claude-opus-5-5:high', ...(pending ? { question: pending.question } : {}),
      }] });
    }
    if (pathname === '/api/polyforge/work-items') {
      if (failList) { failList = false; return send({}, 503); }
      // The host's pages: the view's rows of the scope, `pageSize` at a time, `nextCursor` naming the next one.
      const view = searchParams.get('status') ?? 'active';
      const listed = queue.filter(row => inScope(searchParams, row) && inView(view, row) && (!options.partialList || row.profile === 'public'));
      const from = Number(searchParams.get('cursor')?.slice(1) ?? 0);
      if (from) await pageGate;
      if (from && from === failPage) {
        failPage = undefined;
        return send({ items: [], pairs: [], unavailable: '无法读取工单。', reason: 'public·polyforge：pf 未在 65 秒内返回。', detail: 'public·polyforge' });
      }
      const next = from + pageSize < listed.length ? { nextCursor: `p${from + pageSize}` } : {};
      // One pair unreadable: the others' rows come with the failure named.
      if (options.partialList) return send({ items: listed.slice(from, from + pageSize), pairs: [], ...next, unavailable: '无法读取 lab · sandbox 的工单。' });
      return send({ items: listed.slice(from, from + pageSize), pairs: [], ...next });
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
        replyReceipts: [{ step: 'build', askedAt: '2026-11-29T09:30:00Z', recordedAt: '2026-11-29T09:31:00Z', deliveredAt: '2026-11-29T09:31:05Z' }],
        steps: [{ name: 'build', status: 'done' }, ...(options.missingCurrentStep ? [] : [{ name: 'review', status: pending ? 'needs_input' : 'running' }])],
        ...(pending ? { pendingQuestion: pending } : {}),
        events: [{ at, step: 'build', kind: 'step_completed' }, { at, step: 'review', kind: 'question_asked' },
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
      // The host reads a work item by its wi_ ID or its slug.
      const row = queue.find(item => item.id === id || item.slug === id);
      return row && row.profile === searchParams.get('profile') && inScope(searchParams, row)
        ? send({ item: { ...row, content: options.bodies?.[row.id] ?? (options.longDetail ? longBody : '工单正文由主机返回。'),
          ...(options.comments?.[row.id] ? { comments: options.comments[row.id] } : {}),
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
  return { requests, transcripts, answers, overrides, created, confirmations, preps, setWatch(wi: string, answer: unknown) {
    watches.set(wi, answer);
  }, changeQuestion(text: string) {
    pending = { id: 'review:2', question: text, step: 'review', askedAt: '2026-11-29T09:40:00Z' };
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

test('工单按编号、状态、项目筛选，并从历史步骤打开运行工单', async ({ page }, testInfo) => {
  const { requests } = await mock(page);
  await page.goto(url);
  // 全部状态, the default, lists every status: wi_285 is done.
  await expect(list(page).getByRole('button')).toHaveCount(4);
  await expect(detail(page)).toContainText('从左侧选择一张工单。');
  await page.screenshot({ path: testInfo.outputPath('client-work-queue-1440x980.png') });
  await pickStatuses(page, ['已完成']);
  await expect(list(page).getByRole('button')).toHaveCount(1);
  await expect(list(page)).toContainText('干净环境部署验证');
  expect(await projectChoices(page)).toEqual({ polyforge: ['全部项目', 'public.polyforge', 'lab.sandbox'], web: ['全部项目', 'public.web'] });
  await pickProject(page, 'public.polyforge', 'polyforge');
  await expect(list(page)).toContainText('没有匹配的工单');
  await pickStatuses(page, ['等待答复']);
  const search = page.getByRole('searchbox', { name: '搜索工单、项目或编号' });
  await search.fill('POLYFORGE#286');
  await expect(list(page).getByRole('button')).toHaveCount(1);
  await search.fill('286');
  await list(page).getByRole('button', { name: /#286/ }).click();
  await expect(detail(page).getByRole('heading', { name: /#286/ })).toBeFocused();
  await expect(detail(page)).toContainText('工单正文由主机返回。');
  await expect(detail(page)).toContainText('develop');
  const steps = detail(page).getByRole('group', { name: '工单步骤' });
  await expect(steps.getByRole('button')).toHaveText(['构建', '审查', '同步', '验证', '发布 PR', '合并']);
  await expect(steps.getByRole('button', { name: '审查' })).toHaveAttribute('aria-current', 'step');
  await expect(detail(page).getByText(question)).toBeVisible();
  await steps.getByRole('button', { name: '同步' }).click();
  await expect(detail(page).getByRole('region', { name: '同步进度' })).toContainText('待执行');
  await expect(detail(page).getByText('暂无步骤事件', { exact: true })).toBeVisible();
  await steps.getByRole('button', { name: '构建' }).click();
  await expect(detail(page).getByText('步骤完成')).toBeVisible();
  await expect(detail(page).getByText('发出待答问题')).toHaveCount(0);
  await expect(detail(page).getByText(question)).toHaveCount(0);
  await expect(steps.getByRole('button', { name: '构建' })).toHaveAttribute('aria-pressed', 'true');
  await expect(steps.getByRole('button', { name: '审查' })).toHaveAttribute('aria-current', 'step');
  await page.screenshot({ path: testInfo.outputPath('client-work-item-history-1440x980.png') });
  await detail(page).getByRole('button', { name: '打开运行工单' }).click();
  await expect(page.getByLabel('打开的运行工单')).toHaveText('wi_286');
  // The host reads the selected statuses' list (each box checked on the way reads its own): 已完成 the done ones,
  // 等待答复 the jobs waiting for an answer.
  const lists = requests.filter(line => line.startsWith('GET /api/polyforge/work-items?'));
  expect(lists[0]).toBe(`GET /api/polyforge/work-items${scoped({ status: 'all' })}`);
  expect(lists.slice(-3)).toEqual([`GET /api/polyforge/work-items${scoped({ profile: 'public', project: 'polyforge', status: 'done' })}`,
    `GET /api/polyforge/work-items${scoped({ profile: 'public', project: 'polyforge', status: 'running,paused,parked,done' })}`,
    `GET /api/polyforge/work-items${scoped({ profile: 'public', project: 'polyforge', status: 'awaiting' })}`]);
  expect(lists).toContain(`GET /api/polyforge/work-items${scoped({ status: 'done' })}`);
  expect(requests.filter(line => !line.startsWith('GET /api/polyforge/work-items?'))).toEqual([
    `GET /api/polyforge/work-items/wi_286?${new URLSearchParams({ profile: 'public', workspace: home })}`, `GET /api/polyforge/watch${cell('wi_286')}`,
    `GET /api/polyforge/override${cell('wi_286')}`, 'GET /api/settings']);
  // No 「返回会话」 (owner 2026-12-02): the sidebar's session row leaves the page.
  await expect(page.getByRole('button', { name: '返回会话' })).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Fixture 导航' }).getByRole('button', { name: '当前会话' }).click();
  await expect(page.getByRole('heading', { name: '会话', exact: true })).toBeVisible();
});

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
  expect(listRect.x).toBe(249);
  // The list column is 15% narrower than the design's (owner 2026-12-02): 440.75 × .85.
  expect(listRect.width).toBeCloseTo(374.64, 1);
  expect(detailRect.x).toBeCloseTo(637.64, 1);
  // The filter row heads the list column right under the page's title row (design work-tasks: 203 under its 44px toolbar,
  // 201 under the 42px one since dev.23, 163 without 「返回会话」 since dev.25, 102 with 「工单｜任务」 as the title since
  // UI-COPY, 106 since the title row keeps 建工单's 34px on 任务 too — polyforge#318: the page no longer moves when 建工单
  // comes or goes, and 任务's filter row lines up with 工单's); the detail column starts level with it, the list under it.
  expect(toolbarRect.y).toBeCloseTo(106, 0);
  expect(toolbarRect.x).toBe(listRect.x);
  expect(detailRect.y).toBe(toolbarRect.y);
  expect(listRect.y - toolbarRect.y).toBe(46);
  await page.screenshot({ path: testInfo.outputPath('client-task-detail-1440x980.png') });
  // Two columns while the page is at least 500px wide, whatever the window; below it one.
  await page.setViewportSize({ width: 900, height: 844 });
  await expect(list(page, '任务')).toBeVisible();
  await page.setViewportSize({ width: 520, height: 844 });
  await expect(list(page, '任务')).toBeVisible();
  await page.setViewportSize({ width: 499, height: 844 });
  await expect(list(page, '任务')).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(list(page, '任务')).toBeHidden();
  // The filter row belongs to the list: a phone showing the detail hides it too.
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

test('移动工单列表、未配置状态和空执行快照', async ({ page }, testInfo) => {
  const { requests } = await mock(page, { failList: true, tasksUnavailable: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url + '?blocked=请登录主机');
  await expect(page.getByText('请登录主机')).toBeVisible();
  expect(requests).toEqual([]);
  await page.goto(url);
  // The list's first read meets a 503 without the host's reason (a proxy that could not reach it): the connection bar's to
  // say; the list reads again by itself once the host answers.
  await expect(list(page).getByRole('button')).toHaveCount(4, { timeout: 15_000 });
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(detail(page)).toBeHidden();
  await noOverflow(page, '.work-workspace');
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-phone-work-items-390x844.png') });
  await list(page).getByRole('button', { name: /#284/ }).click();
  await expect(detail(page)).toContainText('暂无执行步骤');
  await expect(detail(page).getByRole('button', { name: '打开运行工单' })).toHaveCount(0);
  expect(requests).toContain(`GET /api/polyforge/watch${cell('wi_284', 'lab')}`);
  await subpage(page, '任务').click();
  await expect(page.getByText('无法读取任务。')).toBeVisible();
  await expect(list(page, '任务')).toHaveCount(0);
});

async function openWaitingItem(page: Page) {
  await page.goto(url + '?answers=1');
  if ((page.viewportSize()?.width ?? 0) <= 760) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('button', { name: '工单入口' }).click();
  await list(page).getByRole('button', { name: /#286/ }).click();
  return detail(page);
}

for (const { device, width, height } of [
  { device: '移动端', width: 390, height: 844 },
  { device: '桌面端', width: 1440, height: 980 },
]) {
  test(`${device}中央详情直接答复，历史步骤保留草稿，按主机回执显示结果`, async ({ page }, testInfo) => {
    const { requests, answers } = await mock(page, { answer: 'ack' });
    await page.setViewportSize({ width, height });
    const item = await openWaitingItem(page);
    const steps = item.getByRole('group', { name: '工单步骤' });
    const input = item.getByRole('textbox', { name: '答复原文' });
    const submit = item.getByRole('button', { name: '提交答复' });
    const text = '  同意先完成 Linux Web 闭环。\n保留原文。 ';
    await expect(item.getByText(question)).toBeVisible();
    await expect(submit).toBeDisabled();
    await input.fill(text);
    await steps.getByRole('button', { name: '构建' }).click();
    await expect(input).toHaveCount(0);
    await expect(item.getByText('步骤完成')).toBeVisible();
    await steps.getByRole('button', { name: '审查' }).click();
    await expect(input).toHaveValue(text);
    await noOverflow(page, '.work-workspace');
    await page.screenshot({ path: testInfo.outputPath(`client-work-item-answer-${width}x${height}.png`) });
    await submit.click();
    await expect(item.getByRole('status').getByText('已记录答复 · 尚未确认投递（已排队）')).toBeVisible();
    await expect(input).toHaveCount(0);
    await expect(item.getByRole('region', { name: '审查进度' })).toBeVisible();
    expect(answers).toEqual([{ wi: 'wi_286', profile: 'public', text }]);
    const afterCards = () => requests.slice(requests.lastIndexOf('GET /api/polyforge/cards'));
    // The workstation preflight reads cards and the watch; the refreshed detail then reads its dispatch settings again.
    // The answer goes through the connection without a workspace; the page's own reads carry its workspace.
    // The dispatch settings are read after the receipt shows, so a slow run may not have asked for them yet.
    await expect.poll(afterCards).toEqual(['GET /api/polyforge/cards', 'GET /api/polyforge/watch?wi=wi_286&profile=public',
      'POST /api/polyforge/answer', `GET /api/polyforge/watch${cell('wi_286')}`, `GET /api/polyforge/override${cell('wi_286')}`]);
  });
}

test('手机长工单保留首屏步骤与贴底答复，正文可完整展开', async ({ page }, testInfo) => {
  await mock(page, { answer: 'ack', longDetail: true });
  await page.setViewportSize({ width: 390, height: 844 });
  const item = await openWaitingItem(page);
  const steps = item.getByRole('group', { name: '工单步骤' });
  const composer = item.getByRole('textbox', { name: '答复原文' });
  await expect(composer).toBeInViewport({ ratio: 1 });
  await expect(steps).toBeInViewport({ ratio: 1 });
  await expect(item.getByText(/工单正文末尾/)).not.toBeInViewport();
  const stepButtons = await steps.getByRole('button').all();
  const rects = await Promise.all(stepButtons.map(button => button.boundingBox()));
  expect(rects).toHaveLength(6);
  const first = rects[0]!;
  for (const rect of rects) {
    expect(rect).not.toBeNull();
    expect(rect!.y).toBe(first.y);
    expect(rect!.width).toBeCloseTo(first.width, 1);
    expect(rect!.height).toBeGreaterThanOrEqual(44);
  }
  const viewport = await box(page, '.work-workspace');
  const footer = await box(page, '#work-job-reply');
  expect(footer.y + footer.height).toBeCloseTo(viewport.y + viewport.height, 0);
  await noOverflow(page, '.work-workspace');
  await page.screenshot({ path: testInfo.outputPath('client-long-work-item-sticky-390x844.png') });
  await item.getByRole('button', { name: '展开全文' }).click();
  await item.getByText(/工单正文末尾/).scrollIntoViewIfNeeded();
  await expect(item.getByText(/工单正文末尾/)).toBeInViewport();
  await item.getByRole('button', { name: '收起正文' }).click();
  await steps.getByRole('button', { name: '构建' }).click();
  await expect(item.locator('#work-job-reply')).toBeHidden();
  await item.getByRole('button', { name: '返回列表' }).click();
  await expect(list(page).getByRole('button', { name: /#286/ })).toBeFocused();
});

test('右栏从顶部单独开关，中央选中工单、步骤和原文保持', async ({ page }) => {
  const { requests } = await mock(page, { answer: 'ack' });
  const item = await openWaitingItem(page);
  const input = item.getByRole('textbox', { name: '答复原文' });
  await input.fill('中央详情中的答复原文');
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  await expect(jobs).toBeHidden();
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '工单', exact: true }).click();
  await expect(jobs).toBeVisible();
  await expect(page.getByRole('button', { name: '工单入口' })).toHaveAttribute('aria-current', 'page');
  await expect(item.getByRole('heading', { name: /#286/ })).toBeVisible();
  await expect(item.getByRole('button', { name: '审查', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(input).toHaveValue('中央详情中的答复原文');
  await jobs.getByRole('button', { name: '关闭工单栏' }).click();
  await expect(jobs).toBeHidden();
  await expect(input).toHaveValue('中央详情中的答复原文');
  expect(requests.filter(request => request === `GET /api/polyforge/work-items${scoped({ status: 'all' })}`)).toHaveLength(1);
});

test('工作空间未配置 AIHub·项目时只显示提示与设置入口，不读取工单', async ({ page }, testInfo) => {
  const { requests } = await mock(page, { unbound: true });
  await page.goto(url);
  await expect(page.getByText('工作空间「polyforge」未配置 AIHub · 项目')).toBeVisible();
  await expect(detail(page)).toHaveCount(0);
  await expect(page.getByRole('searchbox')).toHaveCount(0);
  await expect(subpage(page, '任务')).toBeVisible();
  // One workspace without a Cell·项目: nothing to pick.
  await expect(projectButton(page)).toHaveText('未配置 AIHub · 项目');
  await expect(projectButton(page)).toBeDisabled();
  await page.getByRole('button', { name: '设置 Polyforge', exact: true }).click();
  await expect(page.getByLabel('打开的运行工单')).toHaveText('settings');
  expect(requests).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('client-work-scope-unconfigured-1440x980.png') });
});

test('工单页从未配置提示直达 Polyforge AIHub', async ({ page }) => {
  await mock(page, { unbound: true, answer: 'ack' });
  await page.goto(url + '?answers=1');
  await page.getByRole('button', { name: '工单入口' }).click();
  await page.getByRole('button', { name: '设置 Polyforge', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await expect(settings).toBeVisible();
  await expectSettingsPage(page, '连接');
});

test('中央工单发现问题变化时刷新，保留此前原文且不提交', async ({ page }) => {
  const { answers, changeQuestion } = await mock(page, { answer: 'ack' });
  const item = await openWaitingItem(page);
  const input = item.getByRole('textbox', { name: '答复原文' });
  await input.fill('仅答复旧问题');
  changeQuestion('请核对更新后的范围');
  await item.getByRole('button', { name: '提交答复' }).click();
  await expect(item.getByText('请核对更新后的范围')).toBeVisible();
  await expect(input).toHaveValue('');
  await item.getByText('先前问题的草稿与提交记录', { exact: true }).click();
  await expect(item.getByRole('alert')).toContainText('待答问题已变化');
  await expect(item.getByText('仅答复旧问题', { exact: true })).toBeVisible();
  expect(answers).toEqual([]);
});

test('主机明确拒绝答复时显示「已拒绝」与主机的原因，不按结果未知处理', async ({ page }) => {
  const { answers } = await mock(page, { answer: 'refused' });
  const item = await openWaitingItem(page);
  await item.getByRole('textbox', { name: '答复原文' }).fill('请继续');
  await item.getByRole('button', { name: '提交答复' }).click();
  const receipt = item.getByRole('alert');
  // The whole reason is short Chinese: the sentence carries it, and no 「详情」 repeats it.
  await expect(receipt.locator(':scope > p')).toHaveText('已拒绝：工单所属项目不属于此工作空间。原文已保留。');
  await expect(receipt.getByText('详情', { exact: true })).toHaveCount(0);
  await expect(receipt).not.toContainText('结果未知');
  expect(answers).toEqual([{ wi: 'wi_286', profile: 'public', text: '请继续' }]);
});

for (const [error, sentence] of [
  ['DAEMON-409: execution is disabled on this Cell: 当前 AIHub 禁用了运行。', '已拒绝：当前 AIHub 禁用了运行。原文已保留。'],
  ['DAEMON-404: work item is not running on this daemon', '已拒绝，原文已保留，请刷新核对。'],
] as const) {
  test(`答复被拒：正文只带简短的中文原因，完整原文留在「详情」（${error.slice(0, 10)}）`, async ({ page }) => {
    await mock(page, { answer: 'refused', answerRefusal: error });
    const item = await openWaitingItem(page);
    await item.getByRole('textbox', { name: '答复原文' }).fill('请继续');
    await item.getByRole('button', { name: '提交答复' }).click();
    const receipt = item.getByRole('alert');
    await expect(receipt.locator(':scope > p')).toHaveText(sentence);
    await receipt.getByText('详情', { exact: true }).click();
    await expect(receipt.locator('pre')).toHaveText(error);
  });
}

test('中央详情结果未知后保留原文，刷新或打开右栏都不能重复提交', async ({ page }) => {
  const { answers } = await mock(page, { answer: 'lost' });
  const item = await openWaitingItem(page);
  const input = item.getByRole('textbox', { name: '答复原文' });
  const submit = item.getByRole('button', { name: '提交答复' });
  await input.fill('仅提交一次');
  await submit.click();
  await expect(item.getByRole('alert')).toContainText('结果未知');
  // Its section names what it refreshes: the button says 「刷新」, its accessible name the whole (UI-COPY R2).
  await expect(item.getByRole('button', { name: '刷新执行步骤' })).toHaveText('刷新');
  await item.getByRole('button', { name: '刷新执行步骤' }).click();
  await expect(input).toHaveValue('仅提交一次');
  await expect(submit).toBeDisabled();
  await item.getByRole('button', { name: '打开运行工单' }).click();
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  await expect(jobs.getByRole('alert')).toContainText('结果未知');
  await expect(jobs.getByRole('textbox', { name: '答复原文' })).toHaveValue('仅提交一次');
  await expect(jobs.getByRole('button', { name: '提交答复' })).toBeDisabled();
  expect(answers).toEqual([{ wi: 'wi_286', profile: 'public', text: '仅提交一次' }]);
});

test('仅声明的当前步骤不视为已确认的答复目标', async ({ page }) => {
  const { answers } = await mock(page, { answer: 'ack', missingCurrentStep: true });
  const item = await openWaitingItem(page);
  await expect(item.getByRole('group', { name: '工单步骤' }).getByRole('button', { name: '审查' })).toHaveAttribute('aria-pressed', 'true');
  await expect(item.getByText(question)).toBeVisible();
  // The hint names the button as it reads, 「刷新」 beside 「执行步骤」 (UI-COPY R2).
  await expect(item.getByText('无法确认答复目标，请点「执行步骤」旁的「刷新」。', { exact: true })).toBeVisible();
  await expect(item.getByRole('button', { name: '提交答复' })).toHaveCount(0);
  expect(answers).toEqual([]);
});

test('部分 AIHub·项目读取失败时列出其余工单并点名失败者', async ({ page }) => {
  await mock(page, { partialList: true, tasksUnavailable: true });
  await page.goto(url);
  await expect(list(page).getByRole('button')).toHaveCount(2);
  await expect(page.locator('.work-notice').getByRole('alert')).toHaveText('无法读取 lab · sandbox 的工单。');
  // UI-COPY R2: 「工单｜任务」 is the title row, 建工单 at its end; no 「工单队列」 title, no line under it.
  await expect(page.locator('.work-navigation').getByRole('button', { name: '建工单' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: '工单', exact: true })).toBeAttached();
  await expect(page.getByRole('heading', { name: '工单队列' })).toHaveCount(0);
  await expect(page.getByText('工单的进度、交付与待答问题。')).toHaveCount(0);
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
  // The list pages' one ratio (list-filters.css --list-columns, .68fr/1.42fr; was .8fr/1.3fr here before 2026-12-02).
  for (const [width, x, leftWidth, rightWidth] of [[1440, 249, 374.64, 782.36], [2200, 514.5, 448.8, 937.2]]) {
    await page.setViewportSize({ width, height: 980 });
    const [left, right] = await Promise.all([box(page, '.memory-list'), box(page, '.memory-detail')]);
    expect(left.x).toBeCloseTo(x, 1);
    expect(left.width).toBeCloseTo(leftWidth, 1);
    expect(right.width).toBeCloseTo(rightWidth, 1);
    // The scope dropdown ends the search row: the detail starts under the heading (design memory: 134 under its 44px
    // toolbar, 132 under the 42px one since dev.23, 96 without 「返回会话」 since dev.25).
    expect(right.y).toBeCloseTo(96, 0);
    expect(left.y - right.y).toBe(46);
    expect(right.x - left.x - left.width).toBe(14);
    expect(right.height).toBe(230);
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

/** Shows the page in the dark theme (the shell's tokens apply under any [data-theme='dark'] node). */
const theme = (page: Page, value: 'light' | 'dark') => page.locator('.app-shell').evaluate((node, next) => node.setAttribute('data-theme', next), value);

test('执行步骤按工单所处状态如实说明：未开始、登记、在其他机器执行或本机无记录为中性说明，读取失败显示原因并可复制详情', async ({ page }, testInfo) => {
  const { setWatch, requests } = await mock(page);
  await page.goto(url);
  const execution = detail(page).getByRole('region', { name: '执行步骤' });
  const open = async (ref: RegExp) => { await list(page).getByRole('button', { name: ref }).click(); };
  // The host's notes (workstation/service/work-items.ts watchNote), each read from pf's real answer of that state.
  const notes: [string, string, unknown][] = [
    ['wi_284', '还没有开始执行。', { status: null, note: '还没有开始执行。' }],
    ['wi_284', '登记工单只作记录，不会执行，没有执行步骤。', { status: null, note: '登记工单只作记录，不会执行，没有执行步骤。' }],
    ['wi_280', '此工单由其他机器执行，本机看不到它的执行步骤。', { status: null, note: '此工单由其他机器执行，本机看不到它的执行步骤。' }],
    ['wi_280', '执行此工单的机器暂时没有回应（CORE-504），本机看不到它的执行步骤，请稍后刷新。',
      { status: null, note: '执行此工单的机器暂时没有回应（CORE-504），本机看不到它的执行步骤，请稍后刷新。' }],
  ];
  for (const [wi, note, answer] of notes) {
    setWatch(wi, answer);
    await open(wi === 'wi_284' ? /#284/ : /#280/);
    await execution.getByRole('button', { name: '刷新执行步骤' }).click();
    await expect(execution.getByText(note, { exact: true })).toBeVisible();
    // Neutral: no alert, no 重试, no copy.
    await expect(execution.getByRole('alert')).toHaveCount(0);
    await expect(execution.getByRole('button', { name: '重试' })).toHaveCount(0);
    await expect(execution.getByRole('button', { name: '复制详情' })).toHaveCount(0);
  }
  setWatch('wi_284', { status: null, note: '还没有开始执行。' });
  await open(/#284/);
  await execution.getByRole('button', { name: '刷新执行步骤' }).click();
  await expect(execution.getByText('还没有开始执行。', { exact: true })).toBeVisible();
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-work-execution-not-started-1440x980.png') });
  await theme(page, 'dark');
  await page.screenshot({ path: testInfo.outputPath('client-work-execution-not-started-dark-1440x980.png') });
  await theme(page, 'light');

  // A real failure: the host's sentence, pf's cause under it, 「复制详情」 copies both, 重试 reads again.
  const reason = 'lab：pf 返回 CORE-504：holder m-other is stale (last heartbeat 3m ago)。';
  const failureDetail = '步骤：读取执行步骤\n命令：pf --profile lab --json watch wi_284 --once\n错误码：CORE-504';
  setWatch('wi_284', { status: null, error: '无法读取工单运行状态。', reason, detail: failureDetail });
  await execution.getByRole('button', { name: '刷新执行步骤' }).click();
  await expect(execution.getByRole('alert')).toHaveText('无法读取工单运行状态。');
  await expect(execution.getByText(reason, { exact: true })).toBeVisible();
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await execution.getByRole('button', { name: '复制详情' }).click();
  await expect(execution.getByText('已复制')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${reason}\n${failureDetail}`);
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-work-execution-failed-1440x980.png') });
  await theme(page, 'dark');
  await page.screenshot({ path: testInfo.outputPath('client-work-execution-failed-dark-1440x980.png') });
  await theme(page, 'light');
  const reads = requests.filter(line => line === `GET /api/polyforge/watch${cell('wi_284', 'lab')}`).length;
  setWatch('wi_284', { status: null, note: '还没有开始执行。' });
  await execution.getByRole('button', { name: '重试' }).click();
  await expect(execution.getByText('还没有开始执行。', { exact: true })).toBeVisible();
  expect(requests.filter(line => line === `GET /api/polyforge/watch${cell('wi_284', 'lab')}`)).toHaveLength(reads + 1);
  // The old generic sentence is gone for good.
  await expect(page.getByText('无法读取执行步骤。')).toHaveCount(0);
});

test('工单行标题前显示类型（普通不标），类型下拉在状态下拉之前；只读到部分页时继续加载直到列表填满或「已全部加载」', async ({ page }, testInfo) => {
  const { requests } = await mock(page, { more: 120 });
  await page.goto(url);
  const rows = list(page).getByRole('button', { name: /#\d+/ });
  await expect(rows.first()).toBeVisible();
  // Epic (children), 登记 (no lane), none for 普通 (develop).
  await expect(list(page).getByRole('button', { name: /#280/ }).locator('.work-type')).toHaveText('Epic');
  await expect(list(page).getByRole('button', { name: /#284/ }).locator('.work-type')).toHaveText('登记');
  await expect(list(page).getByRole('button', { name: /#286/ }).locator('.work-type')).toHaveCount(0);
  await expect(list(page).getByRole('button', { name: /#1000/ }).locator('.work-type')).toHaveCount(0);
  const select = workTypeButton(page);
  await select.click();
  await expect(page.getByRole('group', { name: '工单类型' }).locator('label')).toHaveText(['全部类型', '普通', 'Epic', '集成', '发布', '微改', '登记']);
  await page.keyboard.press('Escape');
  // On the filter row between the scope and the status dropdown (owner 2026-12-02).
  const [toolbarBox, selectBox, statusBox] = await Promise.all([box(page, '.work-toolbar'), select.boundingBox(), statusButton(page).boundingBox()]);
  expect(Math.abs(centerY(selectBox!) - centerY(statusBox!))).toBeLessThan(2);
  expect(right(selectBox!)).toBeLessThanOrEqual(statusBox!.x + 0.5);
  expect(right(selectBox!)).toBeLessThanOrEqual(right(toolbarBox) + 0.5);
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-work-types-1440x980.png') });
  await theme(page, 'dark');
  await page.screenshot({ path: testInfo.outputPath('client-work-types-dark-1440x980.png') });
  await theme(page, 'light');

  // The first page (50 rows) holds one epic: the end stays in view and reads on, page by page, to the list's end.
  const pages = () => requests.filter(line => line.startsWith('GET /api/polyforge/work-items?') && line.includes('cursor=')).length;
  await pickChoice(select, '工单类型', 'Epic');
  await expect(rows).toHaveCount(1);
  await expect(list(page).locator('.list-end')).toHaveText('已全部加载');
  expect(pages()).toBe(2);
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-work-type-filter-epic-1440x980.png') });
  // 普通 fills the column from the rows read: no page is read for it.
  await pickChoice(select, '工单类型', '普通');
  await expect(rows).toHaveCount(121);
  await pickChoice(select, '工单类型', '登记');
  await expect(rows).toHaveCount(1);
  await expect(list(page)).toContainText('核对附件交付');
  // With the status filter: 已完成 is its own list; its one release row is 发布, no 登记 among them.
  await pickStatuses(page, ['已完成']);
  await expect(list(page)).toContainText('没有匹配的工单');
  await pickChoice(select, '工单类型', '发布');
  await expect(rows).toHaveCount(1);
  await expect(rows.first().locator('.work-type')).toHaveText('发布');
  await pickChoice(select, '工单类型', '全部类型');
  await expect(rows).toHaveCount(1);

  // Phone: the dropdown stays inside the column, nothing overflows.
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
  // The sidebar leaves either page; focus stays on the control the owner used.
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

test('工单行显示当前步骤与更新时间，详情显示当前模型、上下文用量和持久的答复回执', async ({ page }) => {
  await mock(page);
  await page.goto(url);
  const row = list(page).getByRole('button', { name: /#286/ });
  await expect(row).toContainText('polyforge · 审查 · 2分钟前');
  // The type tag leads the title (登记: no lane).
  await expect(list(page).getByRole('button', { name: /#284/ })).toContainText(/^#284登记核对附件交付sandbox草稿$/);
  await row.click();
  const fields = detail(page).locator('.work-fields');
  await expect(fields).toContainText('当前步骤审查');
  await expect(fields).toContainText('当前模型gpt-6.1-sol');
  await expect(fields).not.toContainText('上下文用量');
  const review = detail(page).getByRole('region', { name: '审查进度' });
  await expect(review.locator('.step-facts')).toContainText('当前模型gpt-6.1-sol上下文用量68,600 / 272,000 tokens · 25%');
  // The current step's record does not repeat the status the title shows; another step's names its own (UI-COPY R2).
  await expect(review.locator('.step-record-header .work-status')).toHaveCount(0);
  await detail(page).getByRole('group', { name: '工单步骤' }).getByRole('button', { name: '构建' }).click();
  const build = detail(page).getByRole('region', { name: '构建进度' });
  // The step's name is the selected step button's: the heading says 「进度」 only (UI-COPY R2).
  await expect(build.getByRole('heading', { level: 3 })).toHaveText('进度');
  await expect(build.locator('.step-record-header .work-status')).toHaveText('已完成');
  await expect(build.locator('.step-facts')).toHaveCount(0);
  await expect(build.getByRole('list', { name: '答复回执' })).toContainText('答复已投递');
  await expect(build.getByRole('list', { name: '答复回执' }).locator('time')).toHaveCount(3);
});

test('任务行与详情显示模型和用时', async ({ page }) => {
  await mock(page);
  await page.goto(url);
  await subpage(page, '任务').click();
  const row = list(page, '任务').getByRole('button', { name: /收集首次启动/ });
  await expect(row).toContainText('sandbox · lab · 1 分 9 秒');
  await row.click();
  const fields = detail(page, '任务').locator('.work-fields');
  // A model connection's internal key never shows: the model by its own ID (the catalog not read).
  await expect(fields).toContainText('模型glm-5.3 · 思考 高');
  await expect(fields).not.toContainText('polyforge-');
  await expect(fields).toContainText('用时1 分 9 秒');
});

test('下次派发设置：可跳过的未开始步骤可关闭，模型从主机已连接的模型中选，无思考档位时隐藏 Effort', async ({ page }, testInfo) => {
  const { overrides } = await mock(page);
  await page.goto(url);
  await list(page).getByRole('button', { name: /#286/ }).click();
  const steps = detail(page).getByRole('group', { name: '工单步骤' });
  const settings = detail(page).getByRole('group', { name: '下次派发设置' });
  const model = settings.getByRole('combobox', { name: '模型' });
  const effort = settings.getByRole('combobox', { name: 'Effort' });
  await expect(settings).toContainText('下次派发：claude-opus-5-5 · Claude Code · 思考 高（pf submit --models）');
  await expect(settings.getByRole('checkbox', { name: '启用', exact: true })).toBeDisabled();
  await expect(settings.getByRole('button', { name: '保存' })).toBeDisabled();
  await expect(settings.getByRole('combobox', { name: 'Harness' })).toHaveValue('claude');
  await expect(model.locator('option')).toHaveText(['沿用 Harness 默认', 'Claude Sonnet 5', 'Claude Haiku 5']);
  await expect(effort).toHaveCount(0);
  await settings.getByRole('combobox', { name: 'Harness' }).selectOption('pi');
  await expect(model.locator('option')).toHaveText(['沿用 Harness 默认', 'GPT 6.1 Sol · gateway', 'Plain Chat · gateway']);
  await model.selectOption('gateway/plain-chat');
  await expect(effort).toHaveCount(0);
  await model.selectOption('gateway/gpt-6.1-sol');
  await expect(effort.locator('option')).toHaveText(['沿用模型默认', '关闭', '低', '中', '高']);
  await settings.getByRole('combobox', { name: 'Harness' }).selectOption('claude');
  await expect(model).toHaveValue('');
  await model.selectOption('claude-haiku-5');
  await expect(effort).toHaveCount(0);
  await model.selectOption('claude-sonnet-5');
  await effort.selectOption('max');
  await page.screenshot({ path: testInfo.outputPath('client-work-dispatch-1440x980.png') });
  await settings.getByRole('button', { name: '保存' }).click();
  await expect(settings.getByRole('status')).toHaveText('已保存');
  await expect(settings).toContainText('下次派发：Claude Sonnet 5 · Claude Code · 思考 最高');
  await expect(model).toHaveValue('claude-sonnet-5');
  await expect(effort).toHaveValue('max');
  await expect(settings.getByRole('button', { name: '保存' })).toBeDisabled();

  await steps.getByRole('button', { name: '合并' }).click();
  const merge = detail(page).getByRole('group', { name: '下次派发设置' });
  await expect(merge).toContainText('下次派发：Harness 默认模型');
  await merge.getByRole('checkbox', { name: '启用', exact: true }).uncheck();
  await merge.getByRole('button', { name: '保存' }).click();
  await expect(merge.getByRole('status')).toHaveText('已保存 · 跳过此步骤');
  await expect(merge.getByRole('checkbox', { name: '启用', exact: true })).not.toBeChecked();

  await steps.getByRole('button', { name: '构建' }).click();
  const build = detail(page).getByRole('group', { name: '下次派发设置' });
  await expect(build.getByRole('combobox', { name: '模型' })).toBeDisabled();
  await expect(build).toContainText('此步骤的模型不可调整：build 已完成且不会再次派发');
  await expect(build.getByRole('combobox', { name: 'Harness' })).toBeDisabled();

  await steps.getByRole('button', { name: '审查' }).click();
  const review = detail(page).getByRole('group', { name: '下次派发设置' });
  await expect(review.getByRole('combobox', { name: '模型' })).toHaveValue('claude-sonnet-5');
  await review.getByRole('combobox', { name: '模型' }).selectOption('');
  await expect(review.getByRole('combobox', { name: 'Effort' })).toHaveCount(0);
  await review.getByRole('button', { name: '保存' }).click();
  await expect(review.getByRole('status')).toHaveText('已保存');
  expect(overrides).toEqual([
    { wi: 'wi_286', profile: 'public', workspace: home, step: 'review', action: 'models',
      models: [{ harness: 'claude', model: 'claude-sonnet-5', effort: 'max' }] },
    { wi: 'wi_286', profile: 'public', workspace: home, step: 'merge', action: 'skip' },
    { wi: 'wi_286', profile: 'public', workspace: home, step: 'review', action: 'clear-models' },
  ]);
});

test('下次派发设置回到窗口时重新读取别处的改动，保存后读回前不能再次保存', async ({ page }) => {
  const { overrides, setOverlay, holdDispatchReads } = await mock(page);
  await page.goto(url);
  await list(page).getByRole('button', { name: /#286/ }).click();
  const settings = detail(page).getByRole('group', { name: '下次派发设置' });
  const save = settings.getByRole('button', { name: '保存' });
  await expect(settings).toContainText('下次派发：claude-opus-5-5 · Claude Code · 思考 高');
  // Another window sets the overlay; coming back to this one reads it before anything is saved over it.
  setOverlay('review', ['pi:gateway/gpt-6.1-sol:high']);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(settings).toContainText('下次派发：GPT 6.1 Sol · gateway · 思考 高');
  await expect(settings.getByRole('combobox', { name: 'Harness' })).toHaveValue('pi');
  await expect(settings.getByRole('combobox', { name: '模型' })).toHaveValue('gateway/gpt-6.1-sol');
  await expect(settings.getByRole('combobox', { name: 'Effort' })).toHaveValue('high');
  await expect(save).toBeDisabled();
  await settings.getByRole('combobox', { name: 'Effort' }).selectOption('low');
  const release = holdDispatchReads();
  await save.click();
  await expect(settings.getByRole('status')).toHaveText('已保存');
  // The read after the save is still out: the same change cannot go out twice.
  await expect(save).toBeDisabled();
  release();
  await expect(settings).toContainText('下次派发：GPT 6.1 Sol · gateway · 思考 低');
  await expect(save).toBeDisabled();
  expect(overrides).toEqual([{ wi: 'wi_286', profile: 'public', workspace: home, step: 'review', action: 'models',
    models: [{ harness: 'pi', model: 'gateway/gpt-6.1-sol', effort: 'low' }] }]);
});

test('派发设置被拒绝时显示拒绝说明，pf 的原因收在详情里，并保留所填设置', async ({ page }) => {
  await mock(page, { overrideRefusal: 'DAEMON-409: skip: step merge already started; skip a step before it starts' });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#286/ }).click();
  await detail(page).getByRole('group', { name: '工单步骤' }).getByRole('button', { name: '合并' }).click();
  const merge = detail(page).getByRole('group', { name: '下次派发设置' });
  await merge.getByRole('checkbox', { name: '启用', exact: true }).uncheck();
  await merge.getByRole('button', { name: '保存' }).click();
  const refusal = merge.getByRole('alert');
  await expect(refusal.locator('p')).toHaveText('主机拒绝了此设置。');
  await refusal.getByText('详情').click();
  await expect(refusal.locator('pre')).toHaveText('DAEMON-409: skip: step merge already started; skip a step before it starts');
  await expect(merge.getByRole('checkbox', { name: '启用', exact: true })).not.toBeChecked();
});

async function openCreate(page: Page) {
  await page.getByRole('button', { name: '建工单' }).click();
  return page.getByRole('dialog', { name: '建工单' });
}

test('建工单：标题与目标必填，工作流默认不执行即「登记」，选了工作流才「加入队列」，没有创建后提交', async ({ page }, testInfo) => {
  const { created, requests } = await mock(page, { create: 'ok' });
  await page.goto(url);
  const dialog = await openCreate(page);
  await expect(dialog.getByRole('combobox', { name: 'AIHub · 项目' })).toHaveValue(pairKey('public', 'polyforge'));
  await expect(dialog.getByRole('combobox', { name: 'AIHub · 项目' }).locator('option')).toHaveText(['public.polyforge', 'lab.sandbox']);
  // 「工作流」: built-in, then the installed ones — the lanes installed on the chosen
  // project's AIHub (one its author deleted is not offered; a newer version is named) and the workspace's local lanes.
  const lane = dialog.getByRole('combobox', { name: '工作流' });
  await expect(lane).toHaveValue('');
  await expect(lane.locator('option')).toHaveText(['不执行，只登记', '由分析建议', 'develop', 'epic', 'integrate', 'micro', 'release',
    'team-review · v1（有新版本 v2）', 'docs-review · 本地', 'nope · 本地']);
  expect(await lane.locator('optgroup').evaluateAll(groups => groups.map(group => group.getAttribute('label')))).toEqual(['内置', '已安装']);
  // A public workflow runs on any host: no hint. A project on another AIHub has none of these installs.
  await lane.selectOption('team-review');
  await expect(dialog.getByText('仅本主机可执行', { exact: false })).toHaveCount(0);
  await dialog.getByRole('combobox', { name: 'AIHub · 项目' }).selectOption(pairKey('lab', 'sandbox'));
  expect(await lane.locator('optgroup').evaluateAll(groups => groups.map(group => group.getAttribute('label')))).toEqual(['内置', '已安装']);
  await expect(lane.locator('optgroup[label="已安装"] option')).toHaveText(['docs-review · 本地', 'nope · 本地']);
  await dialog.getByRole('combobox', { name: 'AIHub · 项目' }).selectOption(pairKey('public', 'polyforge'));
  await lane.selectOption('');
  expect(requests).toContain(`GET /api/workflows?${new URLSearchParams({ workspace: home })}`);
  await expect(dialog.getByText('仅本主机可执行', { exact: false })).toHaveCount(0);
  await expect(dialog.getByRole('checkbox')).toHaveCount(0);
  const register = dialog.getByRole('button', { name: '登记', exact: true });
  await expect(register).toBeDisabled();
  await dialog.getByRole('textbox', { name: '标题' }).fill('检查发布说明');
  await expect(register).toBeDisabled();
  await dialog.getByRole('textbox', { name: '目标' }).fill('  \n');
  await expect(register).toBeDisabled();
  await dialog.getByRole('textbox', { name: '目标' }).fill('核对升级章节。\n## Acceptance\n- AC1 章节齐全');
  await expect(register).toBeEnabled();
  await lane.selectOption('develop');
  await expect(register).toHaveCount(0);
  const add = dialog.getByRole('button', { name: '加入队列' });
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

test('搁置工单钉住的公共工作流有本机未确认的放宽项时，写明原因并给「确认并继续」', async ({ page }, testInfo) => {
  const { confirmations } = await mock(page, { laneConfirm: true });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#290/ }).click();
  const note = detail(page).locator('.work-lane-confirm');
  await expect(note).toContainText('钉住的公共工作流 net-x@v2 有本机未确认的放宽项');
  await expect(note).toContainText('fetch.network=open');
  // A claim here stops before anything runs: the AIHub parks the work item (搁置).
  await expect(note).toContainText('这台主机认领它就停在搁置，什么都不运行。');
  await expect(note).toContainText('确认只记在本机，不进 AIHub。');
  await page.screenshot({ path: testInfo.outputPath('client-work-lane-confirm-1440x980.png') });
  await note.getByRole('button', { name: '确认并继续' }).click();
  await expect(page.getByText('已确认放宽项，net-x@v2 的工单已恢复')).toBeVisible();
  expect(confirmations).toEqual([{ profile: 'public', wi: 'wi_290', workspace: home, hash: 'sha256:aa', keys: ['fetch.network=open'] }]);
  await expect(note).toHaveCount(0);
  // Another work item (not pinned to such a version) shows nothing of it.
  await list(page).getByRole('button', { name: /#286/ }).click();
  await expect(detail(page).locator('.work-lane-confirm')).toHaveCount(0);
});

test('待人回答的工单给「按建议放行」与「回答并重新分析」；AI 发起的票要先勾「同意立项」才能放行', async ({ page }, testInfo) => {
  const { preps } = await mock(page, { prep: 'ai' });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#291/ }).click();
  const box = detail(page).getByRole('group', { name: '待人回答' });
  await expect(box).toContainText('这张工单在等人回答');
  const confirm = box.getByRole('button', { name: '按建议放行' });
  const answer = box.getByRole('button', { name: '回答并重新分析' });
  await expect(confirm).toBeDisabled();
  await expect(answer).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath('client-work-prep-1440x980.png') });
  await box.getByLabel('回答').fill('默认关闭，另加一个开关');
  await answer.click();
  await expect(page.getByText('已记下回答，工单回到草稿重新分析')).toBeVisible();
  expect(preps).toEqual([{ wi: 'wi_291', profile: 'public', workspace: home, action: 'answer', text: '默认关闭，另加一个开关' }]);
});

test('人发起的待人回答工单直接按建议放行，不出现「同意立项」', async ({ page }) => {
  const { preps } = await mock(page, { prep: 'human' });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#291/ }).click();
  const box = detail(page).getByRole('group', { name: '待人回答' });
  await expect(box.getByText('同意立项')).toHaveCount(0);
  await box.getByRole('button', { name: '按建议放行' }).click();
  await expect(page.getByText('已按建议放行，工单转为就绪')).toBeVisible();
  expect(preps).toEqual([{ wi: 'wi_291', profile: 'public', workspace: home, action: 'confirm' }]);
});

test('AI 发起的待人回答工单勾选「同意立项」后放行带上 approve', async ({ page }) => {
  const { preps } = await mock(page, { prep: 'ai' });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#291/ }).click();
  const box = detail(page).getByRole('group', { name: '待人回答' });
  await box.getByLabel(/同意立项/).check();
  await box.getByRole('button', { name: '按建议放行' }).click();
  await expect(page.getByText('已按建议放行，工单转为就绪')).toBeVisible();
  expect(preps).toEqual([{ wi: 'wi_291', profile: 'public', workspace: home, action: 'confirm', approve: true }]);
});

test('建工单可选「由分析建议」：不带车道建票并请分析建议；待人回答时默认选中建议的车道，一键绑定并放行', async ({ page }) => {
  const { created, preps } = await mock(page, { create: 'ok', prep: 'suggest' });
  await page.goto(url);
  const dialog = await openCreate(page);
  await dialog.getByRole('textbox', { name: '标题' }).fill('修一个按钮');
  await dialog.getByRole('textbox', { name: '目标' }).fill('按钮点了没反应。');
  await dialog.getByRole('combobox', { name: '工作流' }).selectOption({ label: '由分析建议' });
  await expect(dialog.getByText('你一键确认后才绑定', { exact: false })).toBeVisible();
  await dialog.getByRole('button', { name: '建票并分析' }).click();
  await expect(dialog).toBeHidden();
  expect(created).toEqual([{ workspace: home, profile: 'public', project: 'polyforge', goal: '修一个按钮', content: '按钮点了没反应。', suggest: true }]);
  await list(page).getByRole('button', { name: /#291/ }).click();
  await expect(detail(page).locator('.work-fields')).toContainText('分析建议 micro，待确认');
  const box = detail(page).getByRole('group', { name: '待人回答' });
  const choice = box.getByRole('combobox', { name: '工作流' });
  await expect(choice).toHaveValue('micro');
  await expect(choice.locator('option', { hasText: 'micro（分析建议）' })).toHaveCount(1);
  await choice.selectOption('develop');
  await box.getByRole('button', { name: '绑定工作流并放行' }).click();
  await expect(page.getByText('已绑定工作流 develop 并放行，工单转为就绪')).toBeVisible();
  expect(preps).toEqual([{ wi: 'wi_291', profile: 'public', workspace: home, action: 'confirm', bundle: 'develop' }]);
});

test('待人回答的工单列出分析的问人清单，每条写明触发', async ({ page }) => {
  await mock(page, { prep: 'human' });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#291/ }).click();
  const asks = detail(page).getByRole('group', { name: '待人回答' }).getByRole('list', { name: '问人清单' });
  await expect(asks.getByRole('listitem')).toHaveText(['改变产品行为遥测默认开还是关？推荐：关']);
});

test('前置被搁置：列表行带标记，详情写明是哪张前置工单在等人', async ({ page }) => {
  await mock(page, { parkedBlocker: true });
  await page.goto(url);
  const rowButton = list(page).getByRole('button', { name: /#292/ });
  await expect(rowButton.locator('.work-flag')).toHaveText('前置被搁置');
  await rowButton.click();
  await expect(detail(page).locator('.work-blocker-parked')).toContainText('前置工单 polyforge#290 停下来在等人处理');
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
  // A local lane runs on this host only: another host that claims the work item cannot load it.
  await expect(dialog.getByText('本地工作流仅本主机可执行', { exact: false })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('client-work-create-custom-lane-1440x980.png') });
  await dialog.getByRole('button', { name: '加入队列' }).click();
  const refusal = dialog.getByRole('alert');
  await expect(refusal.locator('p')).toHaveText('主机拒绝创建工单。');
  await refusal.getByText('详情').click();
  await expect(refusal.locator('pre')).toHaveText('CORE-400: bundle "nope" is not a lane of project polyforge');
  await expect(dialog.getByRole('textbox', { name: '标题' })).toHaveValue('登记一个设计问题');
  await dialog.getByRole('combobox', { name: '工作流' }).selectOption('');
  await dialog.getByRole('button', { name: '登记', exact: true }).click();
  await expect(dialog).toBeHidden();
  const target = { workspace: home, profile: 'public', project: 'polyforge' };
  expect(created).toEqual([{ ...target, goal: '登记一个设计问题', content: '记录待定的设计问题。', bundle: 'nope' },
    { ...target, goal: '登记一个设计问题', content: '记录待定的设计问题。' }]);
});

test('建工单读不到工作流时只能登记，说明原因并可重试', async ({ page }) => {
  const { created, requests } = await mock(page, { create: 'ok', workflowsFail: true });
  await page.goto(url);
  const dialog = await openCreate(page);
  const lane = dialog.getByRole('combobox', { name: '工作流' });
  await expect(dialog.getByRole('alert')).toContainText('无法读取工作流');
  await expect(lane.locator('option')).toHaveText(['不执行，只登记', '由分析建议']);
  const reads = () => requests.filter(request => request.startsWith('GET /api/workflows')).length;
  expect(reads()).toBe(1);
  await dialog.getByRole('button', { name: '重新读取工作流' }).click();
  await expect.poll(reads).toBe(2);
  await dialog.getByRole('textbox', { name: '标题' }).fill('登记一个问题');
  await dialog.getByRole('textbox', { name: '目标' }).fill('先登记。');
  await dialog.getByRole('button', { name: '登记', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(created).toEqual([{ workspace: home, profile: 'public', project: 'polyforge', goal: '登记一个问题', content: '先登记。' }]);
});

test('建工单结果未知：关闭对话框即重新读取工单列表，并留有刷新入口', async ({ page }) => {
  const { created, requests } = await mock(page, { create: 'unknown' });
  const reads = () => requests.filter(request => request === `GET /api/polyforge/work-items${scoped({ status: 'all' })}`).length;
  await page.goto(url);
  const dialog = await openCreate(page);
  await dialog.getByRole('textbox', { name: '标题' }).fill('检查发布说明');
  await dialog.getByRole('textbox', { name: '目标' }).fill('核对升级章节。');
  await dialog.getByRole('button', { name: '登记', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('无法确认工单是否已创建，请刷新核对，勿重复提交。');
  await expect(dialog.getByRole('button', { name: '登记', exact: true })).toBeDisabled();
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
  await dialog.getByRole('textbox', { name: '标题' }).fill('检查发布说明');
  await dialog.getByRole('textbox', { name: '目标' }).fill('核对升级章节。');
  await dialog.getByRole('button', { name: '登记', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('无法确认工单是否已创建，请刷新核对，勿重复提交。');
  await expect(dialog.getByRole('button', { name: '登记', exact: true })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '关闭并刷新列表' })).toBeEnabled();
});

test('建工单进行中点 × 立即关闭：创建在后台完成，提示结果并刷新列表，不跳走也不假装已取消', async ({ page }, testInfo) => {
  const gate = Promise.withResolvers<void>();
  const { created } = await mock(page, { create: 'ok', createGates: [gate.promise] });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#286/ }).click();
  const dialog = await openCreate(page);
  await dialog.getByRole('textbox', { name: '标题' }).fill('检查发布说明');
  await dialog.getByRole('textbox', { name: '目标' }).fill('核对升级章节。');
  await dialog.getByRole('button', { name: '登记', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '正在创建…' })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: '取消' })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath('client-work-create-pending.png') });
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(dialog).toBeHidden();
  gate.resolve();
  await expect(page.locator('.desktop-toast')).toHaveText('已创建 #287');
  await page.screenshot({ path: testInfo.outputPath('client-work-create-closed.png') });
  // The list reads it; the detail stays on what was open.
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
  await dialog.getByRole('button', { name: '加入队列' }).click();
  await expect(dialog.getByRole('button', { name: '正在创建…' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  gates[0].resolve();
  const refusal = page.getByRole('alert').filter({ hasText: '主机拒绝创建工单' });
  await expect(refusal).toHaveText('主机拒绝创建工单：CORE-400: bundle "nope" is not a lane of project polyforge');
  await expect(dialog).toHaveCount(0);

  // Registering (no lane) goes through; 取消 closes it meanwhile all the same.
  await openCreate(page);
  await dialog.getByRole('textbox', { name: '标题' }).fill('登记一个设计问题');
  await dialog.getByRole('textbox', { name: '目标' }).fill('记录待定的设计问题。');
  await dialog.getByRole('button', { name: '登记', exact: true }).click();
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
  await page.goto(url + '?answers=1');
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  await jobs.getByRole('button', { name: /polyforge#286/ }).click();
  await jobs.getByRole('button', { name: '完整工单' }).click();
  await expect(detail(page).getByRole('heading', { name: '#286 新 App 首期架构与最小闭环' })).toBeVisible();
  // Leave through the sidebar (this fixture lists no session) and come back.
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '记忆', exact: true }).click();
  await page.getByRole('button', { name: '工单入口' }).click();
  await expect(list(page).getByRole('button')).toHaveCount(4);
  await pickStatuses(page, ['运行中']);
  await expect(list(page).getByRole('button')).toHaveCount(1);
  await expect(detail(page)).toContainText('从左侧选择一张工单。');
  await subpage(page, '任务').click();
  await subpage(page, '工单').click();
  await expect(statusButton(page)).toHaveText('运行中');
  await expect(list(page).getByRole('button')).toHaveCount(1);
  await expect(detail(page)).toContainText('从左侧选择一张工单。');
});

test('其他项目或不在此主机的工单链接给出提示，映射项目的链接照常选中', async ({ page }) => {
  await mock(page, { team: { aboutWi: 'other#7', text: '请看 wi_zz9 和 polyforge#286。' } });
  await page.goto(url + '?answers=1');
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

test('工单答复按 Enter 提交，Shift+Enter 换行，输入法组合中的 Enter 不提交', async ({ page }) => {
  const { answers } = await mock(page, { answer: 'ack' });
  const item = await openWaitingItem(page);
  const input = item.getByRole('textbox', { name: '答复原文' });
  await input.click();
  await page.keyboard.type('第一行');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('第二行');
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true });
  await expect(input).toHaveValue('第一行\n第二行');
  expect(answers).toEqual([]);
  await page.keyboard.press('Enter');
  await expect(item.getByRole('status').getByText('已记录答复 · 尚未确认投递（已排队）')).toBeVisible();
  expect(answers).toEqual([{ wi: 'wi_286', profile: 'public', text: '第一行\n第二行' }]);
});

test('运行工单侧栏：目标为标题、步骤与待答摘要、全部步骤中文名，完整工单跳到工单页', async ({ page }, testInfo) => {
  await mock(page, { pane: true });
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  const row = jobs.getByRole('button', { name: /polyforge#286/ });
  await expect(row).toContainText('#286 新 App 首期架构与最小闭环');
  await expect(row).toContainText(`polyforge · 审查 · ${question}`);
  await row.click();
  await expect(jobs.getByRole('heading', { name: '#286 新 App 首期架构与最小闭环' })).toBeVisible();
  const steps = jobs.getByRole('group', { name: '工单步骤' });
  await expect(steps.getByRole('button')).toHaveText(['构建', '审查', '同步', '验证', '发布 PR', '合并']);
  await expect(steps.getByRole('button', { name: '审查' })).toHaveAttribute('aria-pressed', 'true');
  await expect(jobs.getByRole('region', { name: '审查进度' })).toContainText('已完成 1/6 步');
  await expect(jobs.getByRole('region', { name: '审查进度' }).locator('.step-facts')).toContainText('68,600 / 272,000 tokens · 25%');
  await expect(jobs.getByText('当前主机接口暂不支持调整派发设置。')).toHaveCount(0);
  await expect(jobs.getByRole('heading', { name: /待答问题/ })).toContainText('审查');
  await page.screenshot({ path: testInfo.outputPath('client-running-job-pane.png') });
  await jobs.getByRole('button', { name: '完整工单' }).click();
  await expect(detail(page).getByRole('heading', { name: '#286 新 App 首期架构与最小闭环' })).toBeVisible();
});

test('运行工单侧栏的「任务」只列运行中的任务，详情可跳到任务页', async ({ page }) => {
  const { requests } = await mock(page, { pane: true });
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  const tabs = jobs.getByRole('tablist', { name: '工单', exact: true });
  // Both counts are read once when the panel opens, the tab again when it is shown; the side panel reads every
  // registered workspace (no workspace query).
  await expect(tabs.getByRole('tab')).toHaveText(['工单1', '任务1', /^待确认/]);
  await expect.poll(() => requests.filter(path => path === 'GET /api/polyforge/tasks')).toHaveLength(1);
  await tabs.getByRole('tab', { name: /^任务/ }).click();
  await expect(tabs.getByRole('tab', { name: /^任务/ })).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => requests.filter(path => path === 'GET /api/polyforge/tasks')).toHaveLength(2);
  const rows = jobs.locator('.jobs-row');
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('分析会话工作台的导航');
  await expect(rows).toContainText('polyforge');
  await expect(rows).toContainText('运行中');
  await jobs.getByRole('button', { name: '刷新任务', exact: true }).click();
  await expect.poll(() => requests.filter(path => path === 'GET /api/polyforge/tasks')).toHaveLength(3);
  await rows.click();
  await expect(jobs.getByRole('heading', { name: '分析会话工作台的导航' })).toBeVisible();
  await expect(jobs.getByRole('region', { name: '报告摘要' })).toContainText('暂无报告输出');
  await jobs.getByRole('button', { name: '在任务页查看', exact: true }).click();
  await expect(page.getByRole('navigation', { name: '工作分类' }).getByRole('button', { name: '任务', exact: true }))
    .toHaveAttribute('aria-pressed', 'true');
  await expect(list(page, '任务').getByRole('button', { name: /分析会话工作台的导航/ })).toHaveAttribute('aria-pressed', 'true');
  await jobs.getByRole('button', { name: '返回列表', exact: true }).click();
  await expect(rows).toBeFocused();
  await tabs.getByRole('tab', { name: /^工单/ }).click();
  await expect(jobs.getByRole('button', { name: /polyforge#286/ })).toBeVisible();
});

// A task or a job that starts after the pane's first read shows up without the owner pressing 刷新.
test('右栏打开时、切换页签时都重读；可见且有运行中的工单或任务时每 15 秒重读显示的页签，收起或页面在后台时不读', async ({ page }) => {
  await mock(page, { pane: true });
  let started = false;
  let running = true;
  const reads = { cards: 0, tasks: 0, notes: 0 };
  await page.route(url => ['/api/polyforge/cards', '/api/polyforge/tasks', '/api/polyforge/notes'].includes(url.pathname) && !url.search, route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1) as keyof typeof reads;
    reads[name]++;
    if (name === 'cards') return route.fulfill({ json: { pfPresent: true, cards: running ? [{
      job: { wi: 'wi_286', slug: 'polyforge#286', profile: 'public', status: 'running' }, currentStep: 'review', goal: items[0].goal }] : [] } });
    if (name === 'tasks') return route.fulfill({ json: { pairs: [], tasks: started ? [
      { id: 'task_00000000000000a1', project: 'yingfang', goal: '后起的任务', status: 'running', profile: 'default' }] : [] } });
    return route.fulfill({ json: { notes: [] } });
  });
  const seen = () => ({ ...reads });
  const visibility = (state: 'hidden' | 'visible') => page.evaluate(value => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
  await page.clock.install();
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  const tabs = jobs.getByRole('tablist', { name: '工单', exact: true });
  await expect(jobs.getByRole('button', { name: /polyforge#286/ })).toBeVisible();
  await expect.poll(seen).toEqual({ cards: 1, tasks: 1, notes: 1 });

  // The task started after the pane opened: switching to its tab reads it.
  started = true;
  await tabs.getByRole('tab', { name: /^任务/ }).click();
  await expect(jobs.locator('.jobs-row')).toContainText('后起的任务');
  await tabs.getByRole('tab', { name: /^待确认/ }).click();
  await tabs.getByRole('tab', { name: /^工单/ }).click();
  await expect.poll(seen).toEqual({ cards: 2, tasks: 2, notes: 2 });

  // Something runs and the pane is shown: its shown tab is read every 15 s.
  await page.clock.fastForward(15_000);
  await expect.poll(seen).toEqual({ cards: 3, tasks: 2, notes: 2 });

  // Collapsed: no reads; opening it again reads every tab once.
  await jobs.getByRole('button', { name: '关闭工单栏' }).click();
  await expect(jobs).toBeHidden();
  await page.clock.fastForward(45_000);
  await page.getByRole('button', { name: '打开工单栏', exact: true }).click();
  await expect(jobs).toBeVisible();
  await expect.poll(seen).toEqual({ cards: 4, tasks: 3, notes: 3 });

  // In the background: no reads; shown again, the reads go on.
  await visibility('hidden');
  await page.clock.fastForward(45_000);
  await visibility('visible');
  await page.clock.fastForward(15_000);
  await expect.poll(seen).toEqual({ cards: 5, tasks: 3, notes: 3 });

  // Nothing runs: no reads until the owner asks.
  running = false;
  started = false;
  await jobs.getByRole('button', { name: '刷新工单', exact: true }).click();
  await expect(jobs.getByText('暂无活动工单', { exact: true })).toBeVisible();
  await tabs.getByRole('tab', { name: /^任务/ }).click();
  await expect(jobs.getByText('暂无进行中的任务', { exact: true })).toBeVisible();
  await expect.poll(seen).toEqual({ cards: 6, tasks: 4, notes: 3 });
  await page.clock.fastForward(45_000);
  await expect.poll(seen).toEqual({ cards: 6, tasks: 4, notes: 3 });
});

test('运行工单侧栏的下次派发设置经主机连接读写', async ({ page }) => {
  const { overrides } = await mock(page, { pane: true });
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  await jobs.getByRole('button', { name: /polyforge#286/ }).click();
  await jobs.getByRole('group', { name: '工单步骤' }).getByRole('button', { name: '合并' }).click();
  const settings = jobs.getByRole('group', { name: '下次派发设置' });
  await expect(settings).toContainText('下次派发：Harness 默认模型');
  await page.screenshot({ path: test.info().outputPath('client-running-job-dispatch.png') });
  await settings.getByRole('checkbox', { name: '启用', exact: true }).uncheck();
  await settings.getByRole('button', { name: '保存' }).click();
  await expect(settings.getByRole('status')).toHaveText('已保存 · 跳过此步骤');
  expect(overrides).toEqual([{ wi: 'wi_286', profile: 'public', step: 'merge', action: 'skip' }]);
});

const transcriptQuery = (values: Record<string, string>) => `?${new URLSearchParams({ wi: 'wi_286', profile: 'public', workspace: home, ...values })}`;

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
  const selected = await background(current);
  // An unselected row still takes the hover tint; the selected one keeps its look under the pointer.
  await expect.poll(() => background(other)).not.toBe('rgba(0, 0, 0, 0)');
  expect(await background(other)).not.toBe(selected);
  await current.hover();
  await expect.poll(() => background(current)).toBe(selected);
});

type Rect = { x: number; y: number; width: number; height: number };
const centerY = (rect: Rect) => rect.y + rect.height / 2;
const right = (rect: Rect) => rect.x + rect.width;

/** The filter row's parts on screen, in order: the scope selects, the type and status dropdowns (工单 only), the search box. */
async function filterRow(page: Page, task: boolean) {
  const [toolbar, search, scope, detailPane] = await Promise.all([box(page, '.work-toolbar'), box(page, '.work-search'),
    scopeGroup(page).boundingBox(), page.locator('.work-detail').boundingBox()]);
  const dropdowns = task ? [] : (await Promise.all([typeSelect(page).boundingBox(), statusButton(page).boundingBox()])).map(part => part!);
  return { toolbar, search, scope: scope!, detail: detailPane, parts: [scope!, ...dropdowns, search] };
}

const statusButton = (page: Page) => page.getByRole('button', { name: /^工单状态：/ });
const statusGroup = (page: Page) => page.getByRole('group', { name: '工单状态' });
const typeSelect = (page: Page) => page.getByRole('button', { name: /^工单类型：/ });
/** Opens the status dropdown, checks exactly `labels`, and closes it with Esc. */
async function pickStatuses(page: Page, labels: string[]) {
  if (await statusButton(page).getAttribute('aria-expanded') !== 'true') await statusButton(page).click();
  for (const label of labels) await statusGroup(page).getByRole('checkbox', { name: label, exact: true }).check();
  for (const name of statusNames.filter(label => !labels.includes(label))) {
    await statusGroup(page).getByRole('checkbox', { name, exact: true }).uncheck();
  }
  await page.keyboard.press('Escape');
}
const statusNames = ['草稿', '待人回答', '就绪', '运行中', '已暂停', '搁置', '收尾中', '等待答复', '已完成', '已取消', '失败'];
/** Picks a preset of the status dropdown (全部, 进行中) and closes it with Esc. */
async function pickPreset(page: Page, name: '全部' | '进行中') {
  if (await statusButton(page).getAttribute('aria-expanded') !== 'true') await statusButton(page).click();
  const box = statusGroup(page).getByRole('checkbox', { name, exact: true });
  if (!await box.isChecked()) await box.check();
  await page.keyboard.press('Escape');
}

test('工单筛选条一行：项目、类型、状态下拉在前，搜索框占余宽；长项目名在 1280/1440/1920 不溢出，任务页同样一行', async ({ page }, testInfo) => {
  await mock(page, { long: true });
  for (const width of [1280, 1440, 1920]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(url);
    await expect(list(page).getByRole('button', { name: /#\d+/ }).first()).toBeVisible();
    await pickProject(page, `public.${longProject}`, 'polyforge');
    await expect(list(page).getByRole('button', { name: /#77/ })).toBeVisible();
    const toolbar = await box(page, '.work-toolbar');
    const parts = (await Promise.all([scopeGroup(page).boundingBox(), typeSelect(page).boundingBox(), statusButton(page).boundingBox(),
      page.locator('.work-search').boundingBox()])).map(part => part!);
    for (const part of parts) {
      expect(Math.abs(centerY(part) - centerY(parts[0]))).toBeLessThan(2);
      expect(part.x).toBeGreaterThanOrEqual(toolbar.x - 0.5);
    }
    for (let at = 1; at < parts.length; at++) expect(parts[at].x).toBeGreaterThanOrEqual(right(parts[at - 1]) - 0.5);
    const search = parts[3];
    expect(Math.abs(right(search) - right(toolbar))).toBeLessThan(1);
    // A magnifier where the list column is narrow (1280, 1440), the box with room for its placeholder at 1920 (D26-E2).
    if (width === 1920) expect(search.width).toBeGreaterThanOrEqual(150);
    else expect(search.width).toBeLessThan(collapsedWidth);
    expect(toolbar.height).toBeLessThan(search.height + 2);
    await noOverflow(page, '.work-toolbar');
    await noOverflow(page, '.work-workspace');
    await page.mouse.move(1, 1);
    await page.screenshot({ path: testInfo.outputPath(`client-work-toolbar-long-project-${width}x800.png`) });
  }
  await subpage(page, '任务').click();
  await expect(list(page, '任务')).toBeVisible();
  const [toolbar, scope, search] = [await box(page, '.work-toolbar'), (await scopeGroup(page).boundingBox())!, await box(page, '.work-search')];
  expect(Math.abs(centerY(scope) - centerY(search))).toBeLessThan(2);
  expect(right(scope)).toBeLessThanOrEqual(search.x + 0.5);
  expect(toolbar.height).toBeLessThan(search.height + 2);
  await expect(statusButton(page)).toHaveCount(0);
  await expect(typeSelect(page)).toHaveCount(0);
});

test('状态下拉多选：默认全部状态，可组合，主机按所选状态读一份列表；键盘、Esc 与读屏可用', async ({ page }, testInfo) => {
  const { requests } = await mock(page);
  await page.goto(url);
  const button = statusButton(page);
  // Closed, all selected reads 状态 (D26-E2); the accessible name says all of them.
  await expect(button).toHaveText('状态');
  await expect(button).toHaveAccessibleName('工单状态：全部状态');
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await expect(list(page).getByRole('button')).toHaveCount(4);
  await button.click();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
  const group = statusGroup(page);
  await expect(group.locator('label')).toHaveText(['全部', '进行中', ...statusNames]);
  for (const name of statusNames) await expect(group.getByRole('checkbox', { name, exact: true })).toBeChecked();
  // The selection in effect is no choice: 全部 is checked and disabled.
  await expect(group.getByRole('checkbox', { name: '全部', exact: true })).toBeChecked();
  await expect(group.getByRole('checkbox', { name: '全部', exact: true })).toBeDisabled();
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-work-status-dropdown-1440x980.png') });
  // 进行中: the unfinished statuses, read as the host's active view.
  await group.getByRole('checkbox', { name: '进行中', exact: true }).check();
  await expect(button).toHaveText('进行中');
  await expect(list(page).getByRole('button')).toHaveText([/#286/, /#280/, /#284/]);
  // Without 草稿: the other unfinished statuses (等待答复 is among them) in one list.
  await group.getByRole('checkbox', { name: '草稿', exact: true }).uncheck();
  await expect(button).toHaveText('7 项');
  await expect(list(page).getByRole('button')).toHaveText([/#286/, /#280/]);
  await pickStatuses(page, ['运行中']);
  await expect(button).toHaveText('运行中');
  // The job waiting for an answer shows as 等待答复, not 运行中.
  await expect(list(page).getByRole('button')).toHaveText([/#280/]);
  await pickStatuses(page, ['运行中', '已完成']);
  await expect(button).toHaveText('2 项');
  await expect(list(page).getByRole('button')).toHaveText([/#280/, /#285/]);
  await pickStatuses(page, ['等待答复', '已完成']);
  await expect(list(page).getByRole('button')).toHaveText([/#286.*等待答复$/, /#285/]);
  await pickStatuses(page, ['等待答复']);
  await expect(button).toHaveText('等待答复');
  await expect(list(page).getByRole('button')).toHaveText([/#286/]);
  // The last status checked cannot be unchecked: there is always something to list.
  await button.click();
  await expect(group.getByRole('checkbox', { name: '等待答复', exact: true })).toBeDisabled();
  await group.getByRole('checkbox', { name: '全部', exact: true }).check();
  await expect(button).toHaveText('状态');
  await expect(list(page).getByRole('button')).toHaveCount(4);
  // Esc closes it, focus back on the button.
  await page.keyboard.press('Escape');
  await expect(group).toHaveCount(0);
  await expect(button).toBeFocused();
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  // The keyboard: Enter opens it on the first box that can change, ↓ moves, Space toggles, Esc closes.
  await page.keyboard.press('Enter');
  await expect(group.getByRole('checkbox', { name: '进行中', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(group.getByRole('checkbox', { name: '草稿', exact: true })).toBeFocused();
  await page.keyboard.press('Space');
  await expect(group.getByRole('checkbox', { name: '草稿', exact: true })).not.toBeChecked();
  await expect(button).toHaveText('10 项');
  await page.keyboard.press('Escape');
  await expect(button).toBeFocused();
  // A press outside closes it too.
  await button.click();
  await expect(group).toBeVisible();
  await page.locator('.work-content').click({ position: { x: 4, y: 4 } });
  await expect(group).toHaveCount(0);
  const statuses = pageReads(requests).map(line => new URL(line.slice(4), 'http://x').searchParams.get('status'));
  // One read per distinct list: a change the host's list already holds (等待答复 beside 运行中) filters the rows read.
  expect(statuses).toEqual(['all', 'active', 'needs_owner,ready,running,paused,parked,wrapping', 'ready,running,paused,parked,wrapping',
    'running,paused,parked,wrapping', 'running,paused,parked', 'running', 'running,done', 'running,paused,parked,done', 'awaiting', 'all',
    'needs_owner,ready,running,paused,parked,wrapping,done,canceled,failed']);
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
  // A short title stays one line.
  const short = list(page).getByRole('button', { name: /#284/ }).locator('.work-row-title');
  expect(await short.evaluate(element => element.getBoundingClientRect().height)).toBeLessThanOrEqual(
    await short.evaluate(element => parseFloat(getComputedStyle(element).lineHeight)) + 1);
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-work-title-clamp-1280x800.png') });
});

test('记忆列表栏与工单列表栏同宽（1280/1440/1920）', async ({ page }) => {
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
  }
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
  // The list fills the column; the rest waits below its end.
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
  // A long project name shrinks the dropdown, not the row.
  await pickProject(page, `public.${longProject}`, 'polyforge');
  await noOverflow(page, '.memory-filters');
  await noOverflow(page, '.memory-workspace');
  // At 1280 the search is a magnifier (D26-E2).
  expect((await box(page, '.memory-search')).width).toBeLessThan(collapsedWidth);
  await page.mouse.move(1, 1);
  await page.screenshot({ path: testInfo.outputPath('client-memory-toolbar-long-project-1280x800.png') });
  await pickProject(page, 'public.polyforge', 'polyforge');
  await expect(rows).toHaveCount(20);
  // 规则 is on the last page: the end stays in view and reads on until it is found and the list ends.
  await pickChoice(select, '记忆类型', '规则');
  await expect(rows).toHaveText([/界面文字用中文/]);
  await expect(list(page, '记忆').locator('.list-end')).toHaveText('已全部加载');
  await expect(detail(page, '记忆').getByRole('heading')).toHaveText('界面文字用中文');
  // 经验 is the kind, without the work-item summaries that have their own label (工单总结).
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
  // The type filters on this page: the host reads the same list.
  expect(requests.filter(line => line.startsWith('GET /api/memory?')).every(line => !line.includes('type='))).toBe(true);
});

test('筛选条只在列表栏上方：一行，下拉在前、搜索框占满余宽；详情栏与之顶齐，手机同样一行且不横向溢出', async ({ page }, testInfo) => {
  await mock(page);
  await page.goto(url);
  await expect(list(page).getByRole('button')).toHaveCount(4);
  // One 项目 dropdown (D26-E2): the choices in the short dotted form under their workspace, each workspace's 全部项目 first.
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
    // Desktop: the filter row heads the list column only (design work.js:141) and the detail column's top is level with it.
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

// D26-E2 (owner 2026-12-02): one 项目 dropdown grouped by workspace, short closed labels, a search that collapses to a
// magnifier where the list column is narrow.
const projectButton = (page: Page) => scopeButton(page);
const projectMenu = (page: Page) => scopeMenu(page);
const pickProject = (page: Page, label: string, workspace?: string) => pickScope(page, label, { workspace });
const projectChoices = (page: Page) => scopeChoices(page);
const workTypeButton = (page: Page) => page.getByRole('button', { name: /^工单类型：/ });
const memoryTypeButton = (page: Page) => page.getByRole('button', { name: /^记忆类型：/ });
/** Opens a single-choice dropdown and picks `label`. */
async function pickChoice(button: Locator, name: string, label: string) {
  const page = button.page();
  if (await button.getAttribute('aria-expanded') !== 'true') await button.click();
  await page.getByRole('group', { name, exact: true }).getByRole('radio', { name: label, exact: true }).click();
  await expect(page.getByRole('group', { name, exact: true })).toHaveCount(0);
}
/** How many characters of an element's own text fit in its content box (the rest ends in an ellipsis). */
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
    // One dropdown: no workspace select beside it.
    await expect(scopeGroup(page).getByRole('combobox')).toHaveCount(0);
    // Unfiltered, two workspaces: the workspace says which projects are listed.
    await expect(projectButton(page)).toHaveText('polyforge · 全部项目');
    await expect(projectButton(page)).toHaveAccessibleName('项目：polyforge · 全部项目');
    if (width === 1280) {
      expect(await projectChoices(page)).toEqual({
        polyforge: ['全部项目', 'public.polyforge', 'lab.sandbox', `public.${longProject}`], web: ['全部项目', 'public.web'] });
    }
    await pickProject(page, `public.${longProject}`, 'polyforge');
    await expect(list(page).getByRole('button', { name: /#77/ })).toBeVisible();
    const button = projectButton(page);
    // Closed: the project's name; the workspace and AIHub in the tooltip and the accessible name.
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
  // The keyboard: Enter opens it on the selected choice, ↓ moves on into the next workspace's group, Enter picks and
  // returns focus to the button, Esc closes without a change.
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
  // Another workspace's 全部项目 reads that workspace whole.
  await pickProject(page, '全部项目', 'polyforge');
  await expect(projectButton(page)).toHaveText('polyforge · 全部项目');
  await expect(list(page).getByRole('button', { name: /#\d+/ }).first()).toBeVisible();
});

test('类型与状态收起时：未筛选只写「类型」「状态」，筛选后显示所选值；记忆类型未筛选时同样写「类型」', async ({ page }) => {
  await mock(page);
  await page.goto(url);
  await expect(list(page).getByRole('button')).toHaveCount(4);
  const type = workTypeButton(page);
  await expect(type).toHaveText('类型');
  await expect(type).toHaveAccessibleName('工单类型：全部类型');
  await type.click();
  await expect(page.getByRole('group', { name: '工单类型' }).locator('label')).toHaveText(['全部类型', '普通', 'Epic', '集成', '发布', '微改', '登记']);
  await expect(page.getByRole('group', { name: '工单类型' }).getByRole('radio', { name: '全部类型' })).toBeChecked();
  await pickChoice(type, '工单类型', 'Epic');
  await expect(type).toHaveText('Epic');
  await expect(type).toHaveAccessibleName('工单类型：Epic');
  await expect(list(page).getByRole('button')).toHaveText([/#280/]);
  await pickChoice(type, '工单类型', '全部类型');
  await expect(type).toHaveText('类型');

  const status = statusButton(page);
  await expect(status).toHaveText('状态');
  await expect(status).toHaveAccessibleName('工单状态：全部状态');
  await pickPreset(page, '进行中');
  await expect(status).toHaveText('进行中');
  await pickStatuses(page, ['已完成']);
  await expect(status).toHaveText('已完成');
  await expect(status).toHaveAccessibleName('工单状态：已完成');
  await pickStatuses(page, ['运行中', '已完成']);
  await expect(status).toHaveText('2 项');
  await pickPreset(page, '全部');
  await expect(status).toHaveText('状态');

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
  // Collapsed: a magnifier at the row's end, still the search box for the keyboard and screen readers.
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
  // Esc on an empty box collapses it; focus stays, and typing opens it again.
  await page.keyboard.press('Escape');
  await expect(search).toBeFocused();
  expect(await width()).toBeLessThan(collapsedWidth);
  await page.keyboard.type('286');
  expect(await width()).toBeGreaterThanOrEqual(149);
  await expect(list(page).getByRole('button')).toHaveText([/#286/]);
  // With text it stays open when focus leaves.
  await page.locator('.work-content').click({ position: { x: 4, y: 4 } });
  await expect(search).not.toBeFocused();
  expect(await width()).toBeGreaterThanOrEqual(149);
  // Esc with text clears it first.
  await search.focus();
  await page.keyboard.press('Escape');
  await expect(search).toHaveValue('');
  await expect(list(page).getByRole('button')).toHaveCount(4);
  expect(await width()).toBeGreaterThanOrEqual(149);
  // Empty, it collapses when focus leaves.
  await page.locator('.work-content').click({ position: { x: 4, y: 4 } });
  expect(await width()).toBeLessThan(collapsedWidth);
  // Tab from the status dropdown reaches it and opens it.
  await statusButton(page).focus();
  await page.keyboard.press('Tab');
  await expect(search).toBeFocused();
  expect(await width()).toBeGreaterThanOrEqual(149);
  await page.keyboard.press('Shift+Tab');
  await expect(statusButton(page)).toBeFocused();
  expect(await width()).toBeLessThan(collapsedWidth);
  // 「/」 from the page opens it, the slash not typed.
  await page.locator('.work-content').click({ position: { x: 4, y: 4 } });
  await page.keyboard.press('/');
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  expect(await width()).toBeGreaterThanOrEqual(149);
  // 1440 is narrow too; 1920 keeps it open.
  for (const [viewport, open] of [[1440, false], [1920, true]] as const) {
    await page.setViewportSize({ width: viewport, height: 800 });
    await page.goto(url);
    await expect(list(page).getByRole('button')).toHaveCount(4);
    if (open) expect(await width(), `${viewport}`).toBeGreaterThanOrEqual(149);
    else expect(await width(), `${viewport}`).toBeLessThan(collapsedWidth);
    await oneRow();
  }
  // The task page (one dropdown) has the room at 1280; the memory page (two) collapses it as the work items' does.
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

test('工单、任务与记忆筛选条在 1280/1440/1920 与手机 390 一行不溢出；项目下拉展开按工作空间分组', async ({ page }, testInfo) => {
  await mock(page, { long: true });
  const shot = (name: string) => page.screenshot({ path: testInfo.outputPath(`e2-${name}.png`) });
  for (const [width, height] of [[1280, 800], [1440, 900], [1920, 1000], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.goto(url);
    await expect(list(page).getByRole('button', { name: /#\d+/ }).first()).toBeVisible();
    for (const toolbar of ['.work-toolbar']) {
      expect((await box(page, toolbar)).height).toBeLessThan((await box(page, '.work-search')).height + 2);
      await noOverflow(page, toolbar);
    }
    await noOverflow(page, '.work-workspace');
    await page.mouse.move(1, 1);
    await shot(`work-${width}`);
    if (width === 1440 || width === 390) {
      await projectButton(page).click();
      await expect(projectMenu(page)).toBeVisible();
      await noOverflow(page, '.work-workspace');
      await shot(`work-project-open-${width}`);
      await page.keyboard.press('Escape');
      await workTypeButton(page).click();
      await shot(`work-type-open-${width}`);
      await page.keyboard.press('Escape');
    }
    if (width === 390) {
      await page.locator('.work-search').click();
      expect((await box(page, '.work-toolbar')).height).toBeLessThan((await box(page, '.work-search')).height + 2);
      await noOverflow(page, '.work-toolbar');
      await shot('work-search-open-390');
      await page.keyboard.press('Escape');
    }
    await subpage(page, '任务').click();
    await expect(list(page, '任务').getByRole('button').first()).toBeVisible();
    await noOverflow(page, '.work-toolbar');
    await shot(`task-${width}`);
    await page.goto(url + '?view=memory');
    await expect(list(page, '记忆').getByRole('button').first()).toBeVisible();
    expect((await box(page, '.memory-filters')).height).toBeLessThan((await box(page, '.memory-search')).height + 2);
    await noOverflow(page, '.memory-filters');
    await noOverflow(page, '.memory-workspace');
    await page.mouse.move(1, 1);
    await shot(`memory-${width}`);
  }
});

test('工作空间与 AIHub·项目筛选决定工单与任务的读取范围', async ({ page }) => {
  const { requests } = await mock(page);
  await page.goto(url);
  await expect(list(page).getByRole('button')).toHaveCount(4);
  await expect(projectButton(page)).toHaveText('polyforge · 全部项目');
  await pickProject(page, '全部项目', 'web');
  // The page's description lives in an empty list's note (UI-COPY A9).
  await expect(list(page).locator('.work-note')).toHaveText('暂无工单这里显示工单的进度、交付与待答问题。');
  await expect(projectButton(page)).toHaveText('web · 全部项目');
  await subpage(page, '任务').click();
  await expect(list(page, '任务').locator('.work-note')).toHaveText('暂无任务这里显示一次性任务的状态与报告。');
  const web = `?${new URLSearchParams({ workspace: '/workspace/web' })}`;
  expect(requests).toEqual([`GET /api/polyforge/work-items${scoped({ status: 'all' })}`, `GET /api/polyforge/work-items${web}&status=all`, `GET /api/polyforge/tasks${web}`]);
  // A general conversation has no workspace: the page starts from the first registered one.
  await page.goto(`${url}?scope=none`);
  await expect(projectButton(page)).toHaveText('polyforge · 全部项目');
  await expect(list(page).getByRole('button')).toHaveCount(4);
});

test('步骤对话按类型显示：思考与工具默认折叠，截断有标记，可加载更多', async ({ page }, testInfo) => {
  const { transcripts } = await mock(page);
  await page.goto(url);
  await list(page).getByRole('button', { name: /#286/ }).click();
  const chat = detail(page).getByRole('region', { name: '审查进度' }).getByRole('region', { name: 'Agent 对话' });
  const entries = chat.getByRole('list', { name: '对话记录' }).getByRole('listitem');
  await expect(entries).toHaveCount(3);
  await expect(entries.nth(0)).toContainText('用户');
  await expect(entries.nth(0)).toContainText('# 审查 polyforge#286');
  await expect(entries.nth(0)).toContainText('已截断 · 原文 9,120 字');
  await expect(entries.nth(1).getByText('先核对构建交接。')).toBeHidden();
  await entries.nth(1).locator('summary').click();
  await expect(entries.nth(1).getByText('先核对构建交接。')).toBeVisible();
  // A tool call and its result share one folded row (design step-agent-preview.js), the result joining when it is read.
  await expect(entries.nth(2).locator('summary')).toContainText('工具bash等待结果');
  await expect(entries.nth(2).locator('pre')).toBeHidden();
  await entries.nth(2).locator('summary').click();
  await expect(entries.nth(2).locator('pre')).toHaveText('{\n  "command": "go test ./..."\n}');
  await chat.getByRole('button', { name: '加载更多' }).click();
  await expect(entries).toHaveCount(4);
  await expect(entries.nth(2).locator('summary')).toContainText('工具bash出错');
  await expect(entries.nth(2).locator('pre')).toHaveText(['{\n  "command": "go test ./..."\n}', '--- FAIL: TestX']);
  await expect(entries.nth(3)).toContainText('Agent');
  await expect(entries.nth(3)).toContainText('测试失败，需要确认首期支持平台。');
  await expect(chat.getByRole('button', { name: '加载更多' })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('client-step-transcript-1440x980.png') });
  const steps = detail(page).getByRole('group', { name: '工单步骤' });
  await steps.getByRole('button', { name: '构建' }).click();
  await expect(detail(page).getByRole('region', { name: '构建进度' }).getByRole('region', { name: 'Agent 对话' })
    .getByRole('listitem')).toHaveText(['Agent构建完成。']);
  await steps.getByRole('button', { name: '同步' }).click();
  await expect(detail(page).getByRole('region', { name: '同步进度' }).getByText('暂无对话记录', { exact: true })).toBeVisible();
  expect(transcripts).toEqual([transcriptQuery({ step: 'review' }), transcriptQuery({ step: 'review', after: '3' }),
    transcriptQuery({ step: 'build' }), transcriptQuery({ step: 'sync' })]);
});

test('运行中的步骤每 3 秒增量读取对话，步骤结束后停止', async ({ page }) => {
  const { transcripts, appendTranscript, finishTranscript } = await mock(page, { transcript: 'running' });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#286/ }).click();
  const chat = detail(page).getByRole('region', { name: 'Agent 对话' });
  await expect(chat.getByText('运行中 · 自动刷新')).toBeVisible();
  // Five entries, the tool call and its result on one row.
  await expect(chat.getByRole('listitem')).toHaveCount(4, { timeout: 8_000 });
  appendTranscript('新的进展。');
  await expect(chat.getByText('新的进展。')).toBeVisible({ timeout: 8_000 });
  expect(transcripts).toContain(transcriptQuery({ step: 'review', after: '5' }));
  finishTranscript();
  await expect(chat.getByText('运行中 · 自动刷新')).toHaveCount(0, { timeout: 8_000 });
  const reads = transcripts.length;
  await page.waitForTimeout(4_000);
  expect(transcripts).toHaveLength(reads);
  await expect(chat.getByRole('listitem')).toHaveCount(5);
});

test('步骤对话不可读时如实说明（本机无此工单的步骤记录）', async ({ page }) => {
  await mock(page, { transcript: 'not-found' });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#286/ }).click();
  const chat = detail(page).getByRole('region', { name: 'Agent 对话' });
  await expect(chat.getByRole('status')).toHaveText('本机无此工单的步骤记录');
  await expect(chat.getByRole('list')).toHaveCount(0);
});

test('未记录轮次的派发按派发编号读取，不发 round=0', async ({ page }) => {
  const { transcripts } = await mock(page, { transcript: 'unrounded' });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#286/ }).click();
  const chat = detail(page).getByRole('region', { name: '审查进度' }).getByRole('region', { name: 'Agent 对话' });
  const rounds = chat.getByRole('combobox', { name: '轮次' });
  await expect(rounds.locator('option')).toHaveText(['未记录轮次 · 派发 #2', '第 1 轮']);
  await expect(rounds).toHaveValue('round:1');
  await expect(chat.getByRole('listitem')).toHaveCount(3);
  await rounds.selectOption({ label: '未记录轮次 · 派发 #2' });
  await expect(chat.getByRole('listitem')).toHaveText(['Agent旧派发的记录。']);
  await expect(rounds).toHaveValue('spawn:2');
  await rounds.selectOption({ label: '第 1 轮' });
  await expect(chat.getByRole('listitem')).toHaveCount(3);
  expect(transcripts).toEqual([transcriptQuery({ step: 'review' }), transcriptQuery({ spawn: '2' }),
    transcriptQuery({ step: 'review', round: '1' })]);
});

test('打开时尚未开始的步骤，开始运行后自动读取对话', async ({ page }) => {
  const { transcripts, startSync } = await mock(page, { transcript: 'starting' });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#286/ }).click();
  await detail(page).getByRole('group', { name: '工单步骤' }).getByRole('button', { name: '同步' }).click();
  const chat = detail(page).getByRole('region', { name: '同步进度' }).getByRole('region', { name: 'Agent 对话' });
  await expect(chat.getByText('暂无对话记录', { exact: true })).toBeVisible();
  await expect(chat.getByText('等待步骤开始 · 自动刷新')).toBeVisible();
  startSync();
  await expect(chat.getByText('同步开始。')).toBeVisible({ timeout: 15_000 });
  await expect(chat.getByText('运行中 · 自动刷新')).toBeVisible();
  expect(transcripts.filter(query => query.includes('step=sync')).length).toBeGreaterThanOrEqual(2);
});

test('运行工单侧栏是全局视图：读取不带工作空间，也不挂步骤对话', async ({ page }) => {
  const { requests, transcripts } = await mock(page, { pane: true });
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  await jobs.getByRole('button', { name: /polyforge#286/ }).click();
  await expect(jobs.getByRole('region', { name: '审查进度' })).toBeVisible();
  await expect(jobs.getByRole('region', { name: 'Agent 对话' })).toHaveCount(0);
  const pane = () => requests.filter(request => /\/api\/polyforge\/(cards|watch|override)/.test(request));
  // The dispatch settings are read after the progress shows, so a slow run may not have asked for them yet.
  await expect.poll(pane).toEqual(expect.arrayContaining(['GET /api/polyforge/cards', 'GET /api/polyforge/watch?wi=wi_286&profile=public',
    'GET /api/polyforge/override?wi=wi_286&profile=public']));
  expect(pane().some(request => request.includes('workspace='))).toBe(false);
  expect(transcripts).toEqual([]);
});

test('工单链接不在当前 AIHub·项目筛选内时，先恢复全部；已结束的工单不在列表里，按编号单独读取后打开', async ({ page }) => {
  const { requests } = await mock(page, { team: { aboutWi: 'sandbox#285', text: '请看 sandbox#285。' } });
  await page.goto(url + '?answers=1');
  await page.getByRole('button', { name: '工单入口' }).click();
  // 进行中: the list holds no ended work item.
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
  // wi_285 is done: 进行中 does not list it, so it is read by its slug through the Cell that maps sandbox.
  await expect(list(page).getByRole('button', { name: /#285/ })).toHaveCount(0);
  expect(requests).toContain(`GET /api/polyforge/work-items/${encodeURIComponent('sandbox#285')}?${new URLSearchParams({ profile: 'lab', workspace: home })}`);
  await expect(page.locator('.work-notice')).toHaveCount(0);
});

/** What 「复制详情」 copies: navigator.clipboard.writeText is recorded on the page. */
async function recordCopies(page: Page) {
  await page.evaluate(() => {
    const copies: string[] = [];
    (window as unknown as { copies: string[] }).copies = copies;
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (text: string) => { copies.push(text); } } });
  });
  return () => page.evaluate(() => (window as unknown as { copies: string[] }).copies);
}

// The host's reasons, as workstation/service/work-items.ts words them: pf declined, pf timed out, pf printed broken JSON.
const hostFailures = {
  declined: { reason: 'public·polyforge：pf 返回 CORE-404：project polyforge not found。', detail: ['public·polyforge', '步骤：读取工单队列',
    '命令：pf --profile public --json queue --project polyforge --status queued', '时限：65 秒', '错误码：CORE-404',
    '信息：project polyforge not found', '退出码：1', '--- pf 输出末尾 ---', 'pf: queue: token=***'].join('\n') },
  timeout: { reason: 'public·polyforge：pf 未在 65 秒内返回。', detail: ['public·polyforge', '步骤：读取工单队列',
    '命令：pf --profile public --json queue --project polyforge --status queued', '时限：65 秒', '信息：pf 未在时限内返回。', '退出码：无'].join('\n') },
  broken: { reason: 'public·polyforge：pf 返回了无法解析的输出。', detail: ['public·polyforge', '步骤：读取工单队列',
    '命令：pf --profile public --json queue --project polyforge --status queued', '时限：65 秒', '信息：pf 返回了无法解析的输出。', '退出码：0'].join('\n') },
};

for (const [kind, failure] of Object.entries(hostFailures)) {
  test(`读取失败（${kind}）时原句下显示主机的原因，「复制详情」复制原因与详情：工单页、任务页与右栏`, async ({ page }) => {
    await mock(page, { pane: true });
    // Every list read fails the same way: the work page's queue and tasks, the side panel's cards and tasks.
    await page.route(url => ['/api/polyforge/work-items', '/api/polyforge/tasks', '/api/polyforge/cards'].includes(url.pathname), route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/api/polyforge/cards') return route.fulfill({ json: { pfPresent: true, cards: null, error: '无法读取运行工单。', ...failure, pairs: [] } });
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
    const jobs = page.getByRole('complementary', { name: '工单', exact: true });
    await expect(jobs.getByText('无法读取运行工单。', { exact: true })).toBeVisible();
    await expect(jobs.getByText(failure.reason, { exact: true })).toBeVisible();
    await jobs.getByRole('button', { name: '复制详情', exact: true }).click();
    await expect(jobs.getByText('已复制', { exact: true })).toBeVisible();
    expect(await copies()).toEqual(Array(3).fill(`${failure.reason}\n${failure.detail}`));
  });
}

test('状态下拉的每种选择向主机读取对应列表：等待答复按有待答问题的工单，已完成读已结束的工单；部分失败时列表上方带原因', async ({ page }) => {
  await mock(page);
  const views: (string | null)[] = [];
  const partial = { reason: 'lab·sandbox：pf 以状态 1 退出：daemon: read unix socket: i/o timeout。',
    detail: 'lab·sandbox\n步骤：读取工单队列\n命令：pf --profile lab --json queue --project sandbox --summary --limit 50\n退出码：1' };
  await page.route(url => url.pathname === '/api/polyforge/work-items', route => {
    const status = new URL(route.request().url()).searchParams.get('status');
    views.push(status);
    const rows = items.filter(row => inView(status ?? 'active', row));
    if (status === 'all') {
      return route.fulfill({ json: { items: rows.filter(row => row.profile === 'public'), pairs: [], unavailable: '无法读取 lab·sandbox 的工单。', ...partial } });
    }
    return route.fulfill({ json: { items: rows, pairs: [] } });
  });
  await page.goto(url);
  await expect(statusButton(page)).toHaveText('状态');
  await expect(list(page).getByRole('button')).toHaveCount(2);
  const notice = page.locator('.work-notice');
  await expect(notice.getByRole('alert')).toHaveText('无法读取 lab·sandbox 的工单。');
  await expect(notice.getByText(partial.reason, { exact: true })).toBeVisible();
  const copies = await recordCopies(page);
  await notice.getByRole('button', { name: '复制详情', exact: true }).click();
  expect(await copies()).toEqual([`${partial.reason}\n${partial.detail}`]);
  // 运行中 lists the running work items; the one whose job waits for an answer shows under 等待答复.
  await pickStatuses(page, ['运行中']);
  await expect(list(page).getByRole('button')).toHaveText([/#280/]);
  expect(views.at(-1)).toBe('running');
  await pickStatuses(page, ['等待答复']);
  await expect(list(page).getByRole('button')).toHaveText([/#286.*等待答复$/]);
  expect(views.at(-1)).toBe('awaiting');
  await pickStatuses(page, ['草稿']);
  await expect(list(page).getByRole('button')).toHaveText([/#284/]);
  expect(views.at(-1)).toBe('draft');
  await pickPreset(page, '全部');
  await expect(list(page).getByRole('button')).toHaveCount(2);
  await pickStatuses(page, ['已完成']);
  await expect(list(page).getByRole('button')).toHaveCount(1);
  await expect(list(page)).toContainText('干净环境部署验证');
  expect(views.at(-1)).toBe('done');
  await pickPreset(page, '进行中');
  await expect(list(page).getByRole('button')).toHaveCount(3);
  expect(views.at(-1)).toBe('active');
  // No page is a capped sample any more: the end of each list says it was read to its end.
  await expect(page.getByText(/仅显示最近创建/)).toHaveCount(0);
  await expect(list(page).locator('.list-end')).toHaveText('已全部加载');
  expect(views[0]).toBe('all');
});

const workRows = (page: Page) => list(page).locator('.work-row');
const listEnd = (page: Page, name = '工单') => list(page, name).locator('.list-end');
const pageReads = (requests: string[]) => requests.filter(request => request.startsWith('GET /api/polyforge/work-items?'));
/** Scrolls a scrolling column (the list or the detail) to its end, the way a wheel would. */
const scrollToEnd = (locator: Locator) => locator.evaluate(element => { element.scrollTop = element.scrollHeight; });

test('工单列表滚到底自动加载下一页：加载中转圈，读完显示「已全部加载」', async ({ page }, testInfo) => {
  const { requests, holdPages } = await mock(page, { more: 120 });
  await page.goto(url);
  await expect(workRows(page)).toHaveCount(50);
  // The arrow sits centered under the last row, out of view until the list scrolls to its end.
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
  // The failure stays in view without reading again by itself.
  await page.waitForTimeout(300);
  expect(pageReads(requests)).toHaveLength(2);
  await failed.click();
  await expect(workRows(page)).toHaveCount(64);
  await expect(listEnd(page)).toHaveText('已全部加载');
  expect(pageReads(requests)).toEqual([`GET /api/polyforge/work-items${scoped({ status: 'all' })}`, `GET /api/polyforge/work-items${scoped({ status: 'all', cursor: 'p50' })}`,
    `GET /api/polyforge/work-items${scoped({ status: 'all', cursor: 'p50' })}`]);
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
  // Every row of this list is ready: the host filtered each page.
  await expect(workRows(page).locator('.work-status')).toHaveText(Array(70).fill('就绪'));
  // 就绪 with 运行中: one list of both statuses, newest first, paged on (wi_286 waits for an answer: not 运行中).
  await pickStatuses(page, ['运行中', '就绪']);
  await expect(workRows(page)).toHaveCount(29);
  await scrollToEnd(list(page));
  await expect(workRows(page)).toHaveCount(59);
  await scrollToEnd(list(page));
  await expect(workRows(page)).toHaveCount(71);
  await expect(listEnd(page)).toHaveText('已全部加载');
  await pickPreset(page, '全部');
  await expect(workRows(page)).toHaveCount(30);
  expect(await list(page).evaluate(element => element.scrollTop)).toBe(0);
  const search = page.getByRole('searchbox', { name: '搜索工单、项目或编号' });
  // A search covers the rows read so far; while its few matches leave the end in view, the next pages are read too.
  await search.fill('#940');
  await expect(workRows(page)).toHaveText([/#940/]);
  await expect(listEnd(page)).toHaveText('已全部加载');
  const reads = pageReads(requests);
  const of = (status: string) => reads.filter(line => new URL(line.slice(4), 'http://x').searchParams.get('status') === status)
    .map(line => new URL(line.slice(4), 'http://x').searchParams.get('cursor'));
  expect(of('ready')).toEqual([null, 'p30', 'p60']);
  expect(of('ready,running')).toEqual([null, 'p30', 'p60']);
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
  // The page itself does not scroll; the list fits the window and scrolls inside.
  expect(await workspace.evaluate(element => element.scrollHeight - element.clientHeight)).toBeLessThanOrEqual(1);
  const listRect = await box(page, '.work-list');
  expect(listRect.y + listRect.height).toBeLessThanOrEqual(980);
  expect(await listPane.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(500);
  await list(page).getByRole('button', { name: /#286/ }).click();
  await detail(page).getByRole('button', { name: '展开全文' }).click();
  expect(await detailPane.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(300);
  const detailRect = await box(page, '.work-detail');
  expect(detailRect.y + detailRect.height).toBeLessThanOrEqual(980);
  // Each column scrolls alone: the other column, the page head and the filters stay where they are.
  await detailPane.evaluate(element => { element.scrollTop = 300; });
  expect(await listPane.evaluate(element => element.scrollTop)).toBe(0);
  await listPane.evaluate(element => { element.scrollTop = 600; });
  expect(await detailPane.evaluate(element => element.scrollTop)).toBe(300);
  expect(await workspace.evaluate(element => element.scrollTop)).toBe(0);
  expect(await fixed()).toEqual(before);
  await page.screenshot({ path: testInfo.outputPath('client-work-columns-scrolled-1440x980.png') });
  // Another selection starts the detail at its top; the list keeps its place.
  await list(page).getByRole('button', { name: /#990/ }).click();
  await expect(detail(page).getByRole('heading', { name: /#990/ })).toBeFocused();
  expect(await detailPane.evaluate(element => element.scrollTop)).toBe(0);
  expect(await listPane.evaluate(element => element.scrollTop)).toBe(600);
  // One column: the page scrolls as a whole, the list grows with its rows.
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
  // The Mac app's default window with the right panel open: the work page is about 510 px wide.
  await page.setViewportSize({ width: 1280, height: 840 });
  await page.goto(url + '?answers=1');
  await page.getByRole('button', { name: '工单入口' }).click();
  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '工单', exact: true }).click();
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  await expect(jobs).toBeVisible();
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
  // Both columns show: the list where it was, the detail to its right.
  await expect(list(page)).toBeVisible();
  const [listRect, detailRect] = await Promise.all([box(page, '.work-list'), box(page, '.work-detail')]);
  expect(detailRect.x).toBeGreaterThanOrEqual(listRect.x + listRect.width);
  await expect(first).toHaveAttribute('aria-pressed', 'true');
  await expect(detail(page).getByRole('button', { name: '返回列表' })).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: '关闭详情' })).toBeVisible();
  expect(await list(page).evaluate(element => element.scrollTop)).toBe(scrolled);
  await page.screenshot({ path: testInfo.outputPath('client-work-detail-pane-1280x840-panel.png') });
  // Another row changes only the detail.
  await second.click();
  await expect(detail(page).getByRole('heading', { name: /批量工单 969/ })).toBeVisible();
  await expect(first).toHaveAttribute('aria-pressed', 'false');
  await expect(second).toHaveAttribute('aria-pressed', 'true');
  expect(await list(page).evaluate(element => element.scrollTop)).toBe(scrolled);
  await expect(workRows(page)).toHaveCount(60);
  await expect(statusButton(page)).toHaveText('就绪');
  // Closing the detail pane leaves the list as it was, the row focused.
  await detail(page).getByRole('button', { name: '关闭详情' }).click();
  await expect(detail(page)).toContainText('从左侧选择一张工单。');
  await expect(second).toBeFocused();
  await expect(second).toHaveAttribute('aria-pressed', 'false');
  expect(await list(page).evaluate(element => element.scrollTop)).toBe(scrolled);
  await expect(workRows(page)).toHaveCount(60);
  // A link (the right panel's 「完整工单」) selects its row in the list, scrolled into view, and shows it on the right.
  await pickPreset(page, '全部');
  await expect(workRows(page)).toHaveCount(50);
  await scrollToEnd(list(page));
  await expect(workRows(page)).toHaveCount(64);
  await jobs.getByRole('button', { name: /polyforge#286/ }).click();
  await jobs.getByRole('button', { name: '完整工单' }).click();
  await expect(detail(page).getByRole('heading', { name: '#286 新 App 首期架构与最小闭环' })).toBeVisible();
  const linked = list(page).getByRole('button', { name: /#286/ });
  await expect(linked).toHaveAttribute('aria-pressed', 'true');
  await expect(linked).toBeInViewport();
  await expect(list(page)).toBeVisible();
  await expect(workRows(page)).toHaveCount(64);
  // Too narrow for two columns, the detail takes the list's place until 返回列表 (no 关闭详情 there).
  await jobs.getByRole('button', { name: '关闭工单栏' }).click();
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
  // The last page added rows under the end seen before: show the end again, then pick a row in view.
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
    // The host answers a page pf could not read with no rows and its reason (memory.ts).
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
  // The bash fence's card; the ```svg fence's picture is in a card of the same look (MarkdownDiagram.tsx).
  await expect(body.locator('.session-code').first()).toContainText('pf version');
  await expect(body.getByRole('link', { name: '说明' })).toHaveAttribute('href', 'https://example.com/doc');
  await expect(body.getByRole('link', { name: '本地' })).toHaveCount(0);
  await expect(body.locator('img, b')).toHaveCount(0);
  await expect(body).toContainText('粗体');
  // A ```svg fence is a picture (SafeSessionMarkdown's diagrams), its source one click away.
  const diagram = body.locator('.session-diagram');
  await expect(diagram.locator('.svg-picture-host svg text')).toHaveText('流程图');
  await expect(diagram.getByRole('button', { name: '源代码', exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
  await page.screenshot({ path: testInfo.outputPath('client-memory-markdown-1440x980.png') });
  // The reference still carries the memory's original text.
  await expect(detail(page, '记忆').getByRole('button', { name: '引用到当前会话' })).toBeEnabled();
});

/** Two real work items' bodies: headings, lists, tables, a ```svg diagram and work-item references. */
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
  // The ```svg fence is a picture, sanitised as a session's.
  await expect(body.locator('.session-diagram .svg-picture-host svg text').first()).toContainText('review 打回 build');
  // The start shows, about a screen's worth; the rest after 展开全文.
  const clamped = await box(page, '.work-body-text');
  expect(clamped.height).toBeLessThanOrEqual(520);
  await expect(body.getByText('正文最后一段。')).not.toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('client-work-body-294-1440x980.png') });
  await body.getByRole('button', { name: '展开全文' }).click();
  expect((await box(page, '.work-body-text')).height).toBeGreaterThan(clamped.height * 2);
  await expect(body.locator('.session-code').filter({ hasText: 'pf watch' })).toContainText('pf watch polyforge#286 --once');
  await body.getByText('正文最后一段。').scrollIntoViewIfNeeded();
  await expect(body.getByText('正文最后一段。')).toBeInViewport();
  await detail(page).screenshot({ path: testInfo.outputPath('client-work-body-294-expanded.png') });
  await body.getByRole('button', { name: '收起正文' }).click();
  await expect(body.getByRole('button', { name: '展开全文' })).toBeVisible();
  // Another real body: its tables.
  await list(page).getByRole('button', { name: /#280/ }).click();
  await expect(body.getByRole('heading', { name: '验收', level: 2 })).toBeVisible();
  await expect(body.getByRole('table').first()).toContainText('草稿');
  await page.screenshot({ path: testInfo.outputPath('client-work-body-346-1440x980.png') });
  // A short body is no different: no 展开全文.
  await list(page).getByRole('button', { name: /#285/ }).click();
  await expect(body).toContainText('工单正文由主机返回。');
  await expect(body.getByRole('button', { name: /展开全文|收起正文/ })).toHaveCount(0);
});

test('工单正文里的票号可点：#123 指本项目、项目#123 指那个项目，点了在工单页打开那张票', async ({ page }) => {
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
  // A bare number names the project of the work item it stands in.
  await body.getByRole('button', { name: '#343', exact: true }).click();
  await expect(page.locator('.work-notice').getByRole('alert')).toHaveText('工作空间「polyforge」中没有工单 polyforge#343。');
  expect(requests.some(request => request.startsWith(`GET /api/polyforge/work-items/${encodeURIComponent('polyforge#343')}?`))).toBe(true);
});

test('工单评论按时间排、按 Markdown 显示，回复先引出所回的那条；评论里的票号同样可点', async ({ page }, testInfo) => {
  await mock(page, { comments: { wi_280: [
    { id: 'c_1', author: 'owner', body: '## 验收补充\n\n| 项 | 要求 |\n|---|---|\n| 截图 | 1440 与 390 |\n\n先看 #286。', createdAt: '2026-11-29T09:40:00Z' },
    { id: 'c_2', author: '周遥', body: '同意，**今天**补上。', createdAt: '2026-11-29T09:45:00Z', replyTo: 'c_1' },
    { id: 'c_3', author: 'owner', body: '旧讨论的结论照旧。', createdAt: '2026-11-29T09:50:00Z', replyTo: 'c_0' },
  ] } });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#280/ }).click();
  const thread = detail(page).getByRole('region', { name: '评论' });
  await expect(thread.getByRole('heading', { name: '评论' })).toBeVisible();
  const comments = thread.getByRole('listitem').filter({ has: page.locator('.work-comment-head') });
  await expect(comments).toHaveCount(3);
  await expect(comments.locator('.work-comment-head strong')).toHaveText(['owner', '周遥', 'owner']);
  await expect(comments.nth(0).getByRole('heading', { name: '验收补充' })).toBeVisible();
  await expect(comments.nth(0).getByRole('table')).toContainText('1440 与 390');
  // A reply first names the comment it answers, then its own text.
  await expect(comments.nth(1).locator('.work-comment-reply')).toHaveText(/^回复 owner（.+）：验收补充$/);
  await expect(comments.nth(1).locator('.session-markdown strong')).toHaveText('今天');
  await expect(comments.nth(2).locator('.work-comment-reply')).toHaveText('回复一条较早的评论');
  await page.screenshot({ path: testInfo.outputPath('client-work-comments-1440x980.png') });
  await comments.nth(0).getByRole('button', { name: '#286', exact: true }).click();
  await expect(detail(page).getByRole('heading', { name: '#286 新 App 首期架构与最小闭环' })).toBeVisible();
  // A work item without comments has no 评论 section.
  await expect(detail(page).getByRole('region', { name: '评论' })).toHaveCount(0);
});

test('工单详情列出运行记录：类型、状态、步骤与时间、正文与证据、收尾与结论；没有就不显示，读不到写原因', async ({ page }, testInfo) => {
  await mock(page, { notes: {
    wi_280: [
      { id: 'win_a', kind: 'decision', state: 'pending', title: '选了保守的默认值', body: '两种做法都可以，选了可撤销的那种。', evidence: 'go test ./... → 0',
        step: 'build', round: 2, notedAt: '2026-11-29T09:40:00Z', markReason: '要维护者拍板' },
      { id: 'win_b', kind: 'out_of_scope', state: 'disagreed', title: '旧脚本也有同样的问题', notedAt: '2026-11-29T09:45:00Z',
        resolutionReason: '另开票处理', followupWi: 'wi_299' },
      { id: 'win_c', kind: 'risk', state: 'deferred', title: '并发写可能丢一条', notedAt: '2026-11-29T09:50:00Z', deferMilestone: 'rc.3' },
    ],
    wi_286: '无法读取此工单的运行记录：AIHub 的版本还没有运行记录。',
  } });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#280/ }).click();
  const notes = detail(page).getByRole('region', { name: '运行记录' });
  await expect(notes.getByRole('heading', { name: '运行记录' })).toBeVisible();
  const rows = notes.getByRole('listitem');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toHaveAccessibleName('自行决定：选了保守的默认值');
  await expect(rows.nth(0).locator('.work-run-note-state')).toHaveText('待确认');
  await expect(rows.nth(0).locator('.work-run-note-meta')).toHaveText(/^步骤 build · 第 2 轮 · .+$/);
  await expect(rows.nth(0)).toContainText('两种做法都可以，选了可撤销的那种。');
  await expect(rows.nth(0).getByRole('region', { name: '证据' })).toHaveText('go test ./... → 0');
  await expect(rows.nth(0).locator('.work-run-note-outcome')).toHaveText('收尾：要维护者拍板');
  await expect(rows.nth(1).locator('.work-run-note-state')).toHaveText('已不同意');
  await expect(rows.nth(1).locator('.work-run-note-outcome')).toHaveText('结论：另开票处理 · 后续工单 wi_299');
  await expect(rows.nth(2)).toHaveAccessibleName('风险：并发写可能丢一条');
  await expect(rows.nth(2).locator('.work-run-note-outcome')).toHaveText('延后到 rc.3');
  // Read-only: no answer is given here (the 「待确认」 tab concludes a note).
  await expect(notes.getByRole('button')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('client-work-run-notes-1440x980.png') });
  // A work item whose notes could not be read says why; the rest of its detail is there.
  await list(page).getByRole('button', { name: /#286/ }).click();
  await expect(detail(page).getByRole('region', { name: '运行记录' })).toContainText('无法读取此工单的运行记录：AIHub 的版本还没有运行记录。');
  await expect(detail(page).getByText('工单正文由主机返回。')).toBeVisible();
  // None: no 运行记录 section.
  await list(page).getByRole('button', { name: /#285/ }).click();
  await expect(detail(page).getByRole('heading', { name: /#285/ })).toBeVisible();
  await expect(detail(page).getByRole('region', { name: '运行记录' })).toHaveCount(0);
});

test('工单正文与问题卡的 Markdown 不执行脚本、不加载外部资源；问题卡与步骤结论同样按 Markdown 显示', async ({ page }, testInfo) => {
  const external: string[] = [];
  page.on('request', request => { if (new URL(request.url()).hostname.endsWith('evil.example')) external.push(request.url()); });
  page.on('dialog', dialog => { external.push(`dialog:${dialog.message()}`); void dialog.dismiss(); });
  const hostile = ['# 恶意正文', '', '<script>window.pwned = 1</script>', '',
    '<img src="https://evil.example/a.png" onerror="window.pwned = 2">', '', '![远程图](https://evil.example/b.png)', '',
    '[外链](https://evil.example/c) 与 [脚本](javascript:alert(1))', '',
    '```svg', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20"><script>window.pwned = 3</script>' +
    '<image href="https://evil.example/d.png" width="10" height="10"/><rect width="10" height="10" onclick="window.pwned = 4"/>' +
    '<text x="12" y="14">安全图</text></svg>', '```'].join('\n');
  const { appendTranscript } = await mock(page, { answer: 'ack', bodies: { wi_286: hostile },
    questionText: '请确认首期平台：\n\n| 平台 | 首期 |\n|---|---|\n| Mac | 是 |\n\n参考 #285。' });
  appendTranscript('## 结论\n\n- 构建**通过**\n- 待确认 `Mac`');
  const item = await openWaitingItem(page);
  const body = item.locator('.work-body');
  await expect(body.getByRole('heading', { name: '恶意正文' })).toBeVisible();
  // Raw HTML is text; a remote image its placeholder; a javascript: link no link.
  await expect(body).toContainText('<script>window.pwned = 1</script>');
  await expect(body.locator('img')).toHaveCount(0);
  await expect(body).toContainText('[图片：远程图]');
  await expect(body.getByRole('link', { name: '外链' })).toHaveAttribute('rel', 'noopener noreferrer');
  await expect(body.getByRole('link', { name: '脚本' })).toHaveCount(0);
  const picture = body.locator('.session-diagram .svg-picture-host svg');
  await expect(picture.locator('text')).toHaveText('安全图');
  // No script survives, and the picture keeps only #fragment references (svg-sanitize.ts): the remote image has no source.
  await expect(picture.locator('script')).toHaveCount(0);
  expect(await picture.locator('image').evaluate(node => node.getAttribute('href') ?? node.getAttribute('xlink:href'))).toBeNull();
  expect(await picture.locator('rect').evaluate(node => node.getAttribute('onclick'))).toBeNull();
  // The question card: a table, and a reference that opens on the work page.
  const form = item.locator('form.jobs-question');
  await expect(form.getByRole('table')).toContainText('Mac');
  await expect(form.getByRole('button', { name: '#285', exact: true })).toBeVisible();
  // The step agent's conclusion in the review step's conversation.
  const chat = item.getByRole('region', { name: '审查进度' }).getByRole('region', { name: 'Agent 对话' });
  await chat.getByRole('button', { name: '加载更多' }).click();
  const reply = chat.locator('.step-transcript-entry[data-role="assistant"]').last();
  await expect(reply.getByRole('heading', { name: '结论' })).toBeVisible();
  await expect(reply.getByRole('listitem')).toHaveText(['构建通过', '待确认 Mac']);
  await page.screenshot({ path: testInfo.outputPath('client-work-markdown-safety-1440x980.png') });
  expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
  expect(external).toEqual([]);
});

test('结束状态在右栏与工单页都显示中文：工单 done、canceled，任务 capped、interrupted', async ({ page }) => {
  const { setWatch } = await mock(page, { pane: true });
  await page.route(url => url.pathname === '/api/polyforge/cards', route => route.fulfill({ json: { pfPresent: true, cards: [
    { job: { wi: 'wi_285', slug: 'sandbox#285', profile: 'lab', status: 'done' }, goal: items[2].goal }] } }));
  setWatch('wi_285', { status: { wi: 'wi_285', slug: 'sandbox#285', workflowStatus: 'canceled', steps: [{ name: 'deploy', status: 'done' }] } });
  await page.route(url => url.pathname === '/api/polyforge/tasks', route => route.fulfill({ json: { pairs: [], tasks: [
    { id: 'task_00000000000000c1', project: 'polyforge', goal: '达到上限的任务', status: 'capped', profile: 'public' },
    { id: 'task_00000000000000c2', project: 'polyforge', goal: '被中断的任务', status: 'interrupted', profile: 'public' }] } }));
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  const row = jobs.getByRole('button', { name: /sandbox#285/ });
  await expect(row.locator('.work-status')).toHaveText('已完成');
  await row.click();
  await expect(jobs.locator('.jobs-detail-meta .work-status')).toHaveText('已取消');
  await subpage(page, '任务').click();
  await expect(list(page, '任务').getByRole('button', { name: /达到上限的任务/ }).locator('.work-status')).toHaveText('已达上限');
  await expect(list(page, '任务').getByRole('button', { name: /被中断的任务/ }).locator('.work-status')).toHaveText('已中断');
});

test('工单状态徽标只有一套配色：右栏里 done 与工单页一样是绿色，步骤记录也用它', async ({ page }) => {
  const { setWatch } = await mock(page, { pane: true });
  await page.route(url => url.pathname === '/api/polyforge/cards', route => route.fulfill({ json: { pfPresent: true, cards: [
    { job: { wi: 'wi_285', slug: 'sandbox#285', profile: 'lab', status: 'done' }, goal: items[2].goal }] } }));
  setWatch('wi_285', { status: { wi: 'wi_285', slug: 'sandbox#285', workflowStatus: 'running', currentStep: 'deploy',
    steps: [{ name: 'deploy', status: 'in_progress' }] } });
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  const tone = (name: string) => page.evaluate(variable => {
    const probe = document.querySelector('.app-shell')!.appendChild(document.createElement('i'));
    probe.style.color = `var(${variable})`;
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, name);
  const color = (badge: ReturnType<typeof page.locator>) => badge.evaluate(element => getComputedStyle(element).color);
  const row = jobs.getByRole('button', { name: /sandbox#285/ });
  const done = row.locator('span:not(.jobs-row-icon)[data-status="done"]');
  await expect(done).toHaveText('已完成');
  expect(await color(done)).toBe(await tone('--green'));
  await row.click();
  const running = jobs.locator('.jobs-detail-meta [data-status="running"]');
  await expect(running).toHaveText('运行中');
  expect(await color(running)).toBe(await tone('--blue'));
  // One class paints them all: the pane's rows, its detail and the step record.
  await expect(jobs.locator('.work-status')).not.toHaveCount(0);
  await expect(page.locator('.jobs-status, .step-status')).toHaveCount(0);
});

test('停在「已完成」或「全部状态」时点已结束工单的链接：状态筛选不变，该行被选中', async ({ page }) => {
  await mock(page, { team: { aboutWi: 'sandbox#285', text: '请看 sandbox#285。' } });
  await page.goto(url + '?answers=1');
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

test('右栏的工单链接只用一次：目标不在列表里时不切换标签；选中后重连不再跳进那张工单', async ({ page }) => {
  await mock(page, { answer: 'ack' });
  let cards = false;
  await page.route(url => url.pathname === '/api/polyforge/cards', route => cards ? route.fallback()
    : route.fulfill({ json: { pfPresent: true, cards: [] } }));
  await page.route(url => url.pathname === '/api/web-auth', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { enabled: true, authenticated: true } }) : route.fulfill({ json: { ok: true } }));
  await page.goto(url + '?answers=1');
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  const tabs = jobs.getByRole('tablist', { name: '工单', exact: true });
  const openRunning = async () => {
    await page.getByRole('button', { name: '工单入口' }).click();
    await list(page).getByRole('button', { name: /#286/ }).click();
    await detail(page).getByRole('button', { name: '打开运行工单' }).click();
  };

  // Not in the pane's list: the request is done, the tab the owner chose stays.
  await expect(jobs.getByText('暂无活动工单')).toBeVisible();
  await tabs.getByRole('tab', { name: /^任务/ }).click();
  await openRunning();
  await expect(jobs).toBeVisible();
  await expect(tabs.getByRole('tab', { name: /^任务/ })).toHaveAttribute('aria-selected', 'true');

  // Listed: the link selects it once; a new connection does not select it again.
  cards = true;
  await tabs.getByRole('tab', { name: /^工单/ }).click();
  await jobs.getByRole('button', { name: '刷新工单', exact: true }).click();
  await expect(jobs.getByRole('button', { name: /polyforge#286/ })).toBeVisible();
  await openRunning();
  await expect(jobs.getByRole('heading', { name: '#286 新 App 首期架构与最小闭环' })).toBeVisible();
  await jobs.getByRole('button', { name: '返回列表', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await goToSettings(page, '此主机');
  await settings.getByRole('button', { name: '退出此浏览器', exact: true }).click();
  await page.getByRole('dialog', { name: '退出此浏览器？' }).getByRole('button', { name: '退出', exact: true }).click();
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(jobs.getByRole('button', { name: /polyforge#286/ })).toBeVisible();
  await expect(jobs.getByRole('button', { name: '返回列表', exact: true })).toHaveCount(0);
});

// CU6: the 工单 pane's list notes, as the work page's and the memory page's: a read under way is a polite status, a failed
// read an alert, 刷新 reads again, and nothing to list a plain note (no alert, no status).
test('右栏工单列表的提示：读取中是状态，失败是警示，刷新后重读，空列表是普通提示', async ({ page }) => {
  await mock(page, { pane: true });
  let answer: 'held' | 'empty' = 'held';
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname === '/api/polyforge/cards', async route => {
    if (answer === 'empty') return route.fulfill({ json: { pfPresent: true, cards: [] } });
    await held;
    return route.fulfill({ status: 500, json: { error: '主机读取工单失败。' } });
  });
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  await expect(jobs.getByRole('status').filter({ hasText: '正在读取工单列表…' })).toBeVisible();
  await expect(jobs.getByRole('alert')).toHaveCount(0);
  release();
  await expect(jobs.getByRole('alert')).toBeVisible();
  await expect(jobs.getByText('正在读取工单列表…')).toHaveCount(0);
  answer = 'empty';
  await jobs.getByRole('button', { name: '刷新工单', exact: true }).click();
  const empty = jobs.getByText('暂无活动工单', { exact: true });
  await expect(empty).toBeVisible();
  await expect(jobs.getByRole('alert')).toHaveCount(0);
  await expect(jobs.getByRole('status').filter({ hasText: '暂无活动工单' })).toHaveCount(0);
});

test('右栏刷新：任务详情刷新时保持显示，两个刷新按钮都不抢走焦点', async ({ page }) => {
  const { requests } = await mock(page, { pane: true });
  let gate: Promise<void> | undefined;
  await page.route(url => url.pathname === '/api/polyforge/tasks' && !url.search, async route => {
    await gate;
    return route.fallback();
  });
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  const tabs = jobs.getByRole('tablist', { name: '工单', exact: true });
  await tabs.getByRole('tab', { name: /^任务/ }).click();
  await expect.poll(() => requests.filter(path => path === 'GET /api/polyforge/tasks')).toHaveLength(2);
  await jobs.locator('.jobs-row').click();
  const heading = jobs.getByRole('heading', { name: '分析会话工作台的导航' });
  await expect(heading).toBeVisible();
  const refreshTasks = jobs.getByRole('button', { name: '刷新任务', exact: true });
  let open!: () => void;
  gate = new Promise(resolve => { open = resolve; });
  await refreshTasks.click();
  await expect(heading).toBeVisible();
  await expect(refreshTasks).toBeFocused();
  await expect(jobs.getByText('正在读取任务列表…')).toHaveCount(0);
  open();
  gate = undefined;
  await expect.poll(() => requests.filter(path => path === 'GET /api/polyforge/tasks')).toHaveLength(3);
  await expect(heading).toBeVisible();
  await expect(refreshTasks).toBeFocused();

  await tabs.getByRole('tab', { name: /^工单/ }).click();
  await jobs.getByRole('button', { name: /polyforge#286/ }).click();
  const refreshJobs = jobs.getByRole('button', { name: '刷新工单', exact: true });
  await refreshJobs.click();
  await expect(jobs.getByRole('heading', { name: '#286 新 App 首期架构与最小闭环' })).toBeVisible();
  await expect(refreshJobs).toBeFocused();
});

test('右栏答复后，结果为「已收到」时也重读工单，与工单页一致', async ({ page }) => {
  const { requests } = await mock(page, { answer: 'ack', pane: true });
  await page.goto(url + '?pane=1');
  const jobs = page.getByRole('complementary', { name: '工单', exact: true });
  await jobs.getByRole('button', { name: /polyforge#286/ }).click();
  await jobs.getByRole('textbox', { name: '答复原文' }).fill('同意。');
  await jobs.getByRole('button', { name: '提交答复' }).click();
  await expect(jobs.getByRole('status').getByText(/已记录答复/)).toBeVisible();
  const afterAnswer = () => requests.slice(requests.lastIndexOf('POST /api/polyforge/answer') + 1);
  await expect.poll(afterAnswer).toEqual(expect.arrayContaining(['GET /api/polyforge/cards', 'GET /api/polyforge/watch?wi=wi_286&profile=public']));
});

test('滚到底时列表正在按新范围重读：新第一页行数不变也会继续自动加载下一页', async ({ page }) => {
  const { requests } = await mock(page, { more: 48 });
  let gate: Promise<void> | undefined;
  await page.route(url => url.pathname === '/api/polyforge/work-items' && !url.searchParams.has('cursor'), async route => {
    await gate;
    return route.fallback();
  });
  try {
    await page.goto(url + '?answers=1');
    await page.getByRole('button', { name: '工单入口' }).click();
    await expect(list(page).getByRole('button', { name: /^#|^\S+#\d+/ })).toHaveCount(50);
    let open!: () => void;
    gate = new Promise(resolve => { open = resolve; });
    const firstReads = () => requests.filter(path => path === `GET /api/polyforge/work-items${scoped({ status: 'all' })}`).length;
    const before = firstReads();
    // A workspace added elsewhere: the shell reads the index again, and the list reads its first page again in place.
    index.workspaces.push({ path: '/workspace/extra', name: 'extra', bindings: [{ profile: 'public', projects: ['extra'] }] });
    const sessions = page.getByLabel('会话列表', { exact: true });
    await sessions.evaluate(el => { el.scrollTop = 0; });
    await sessions.hover();
    await page.waitForTimeout(350);
    await page.mouse.wheel(0, -120);
    await expect.poll(async () => Object.keys(await projectChoices(page))).toEqual(['polyforge', 'web', 'extra']);
    // The end comes into view while the new first page is on its way.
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

test('答复原文与建工单的「目标」换行时续写 Markdown 列表，空项再换行结束列表', async ({ page }) => {
  const { answers } = await mock(page, { answer: 'ack', create: 'ok' });
  const item = await openWaitingItem(page);
  const input = item.getByRole('textbox', { name: '答复原文' });
  await input.pressSequentially('1. 先做 Linux');
  await input.press('Shift+Enter');
  await expect(input).toHaveValue('1. 先做 Linux\n2. ');
  await input.press('Shift+Enter');
  await expect(input).toHaveValue('1. 先做 Linux\n');
  expect(answers).toEqual([]);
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

// On a phone Enter only breaks the line; the send button submits (owner 2026-12-05).
test.describe('手机上', () => {
  test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });

  test('答复原文里回车换行并续写列表，提示随之改写，只有提交按钮提交', async ({ page }) => {
    const { answers } = await mock(page, { answer: 'ack' });
    const item = await openWaitingItem(page);
    const input = item.getByRole('textbox', { name: '答复原文' });
    await expect(item.locator('.jobs-answer-hint')).toHaveText('回车换行，点右侧按钮提交。');
    await input.pressSequentially('1. 先做 Linux');
    await input.press('Enter');
    await expect(input).toHaveValue('1. 先做 Linux\n2. ');
    await input.press('Enter');
    await input.pressSequentially('其余稍后');
    await expect(input).toHaveValue('1. 先做 Linux\n其余稍后');
    expect(answers).toEqual([]);
    await item.getByRole('button', { name: '提交答复' }).click();
    await expect(item.getByRole('status').getByText('已记录答复 · 尚未确认投递（已排队）')).toBeVisible();
    expect(answers).toEqual([{ wi: 'wi_286', profile: 'public', text: '1. 先做 Linux\n其余稍后' }]);
  });
});

test('版本票在等维护者确认发版：「确认发版」只发一次确认，主机按发版确认处理；拒绝时什么都没改', async ({ page }, testInfo) => {
  const { preps } = await mock(page, { version: 'ok' });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#293/ }).click();
  const box = detail(page).getByRole('group', { name: '确认发版' });
  await expect(box).toContainText('版本 v2 在等维护者确认发版');
  await expect(detail(page).getByRole('group', { name: '待人回答' })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('client-work-release-confirm-1440x980.png') });
  await box.getByRole('button', { name: '确认发版' }).click();
  await expect(page.getByText('已确认发版：版本 v2 转为就绪')).toBeVisible();
  expect(preps).toEqual([{ wi: 'wi_293', profile: 'public', workspace: home, action: 'confirm' }]);
});

test('版本票的确认被主机拒绝时，按钮下给出统一的拒绝说明', async ({ page }) => {
  await mock(page, { version: 'refused' });
  await page.goto(url);
  await list(page).getByRole('button', { name: /#293/ }).click();
  const box = detail(page).getByRole('group', { name: '确认发版' });
  await box.getByRole('button', { name: '确认发版' }).click();
  await expect(box.getByText('工单的状态已经变了，什么都没有改；请刷新后再看。')).toBeVisible();
});
