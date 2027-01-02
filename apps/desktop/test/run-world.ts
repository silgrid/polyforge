import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';

type ToolName = '运行中的工作流' | '工单队列';
type PanelName = '运行中的工作流' | '工单队列';
const panelOf: Record<ToolName, PanelName> = { '运行中的工作流': '运行中的工作流', '工单队列': '工单队列' };
export const tool = (page: Page, name: ToolName = '运行中的工作流') => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
export const pane = (page: Page) => page.getByRole('complementary', { name: /^(运行中的工作流|工单队列)$/ });
export const panelTitle = (page: Page, name: PanelName) => pane(page).getByRole('heading', { level: 2, name: new RegExp(`^${name}`) });
export const conversation = (page: Page) => pane(page).getByRole('region', { name: /启动智能体对话$/ });
export const composer = (page: Page) => conversation(page).getByLabel('消息', { exact: true });
export const thread = (page: Page) => conversation(page).getByRole('region', { name: '会话历史' });
export const steps = (page: Page) => conversation(page).getByRole('group', { name: '步骤', exact: true });
export const stepCell = (page: Page, name: string) => steps(page).getByRole('button', { name: new RegExp(`^${name}，`) });
export const stepFlyout = (page: Page) => page.locator('dialog.step-flyout');
export const ask = (root: Page | Locator, title: RegExp) => root.getByRole('article', { name: title });
async function toPanel(page: Page, name: ToolName) {
  if (await tool(page, name).getAttribute('aria-expanded') !== 'true') await tool(page, name).click();
  await expect(panelTitle(page, panelOf[name])).toBeVisible();
}
export const toQueue = (page: Page) => toPanel(page, '工单队列');
export const toRunning = (page: Page) => toPanel(page, '运行中的工作流');
export const queueCard = (page: Page, ref: string) => pane(page).getByRole('region', { name: '队列卡片' }).getByRole('listitem').filter({ has: page.getByRole('button', { name: new RegExp(`^${ref} `) }) });
export const headOf = (card: Locator) => card.evaluate(node => {
  const box = (part: Element) => { const { left, right, top, bottom } = part.getBoundingClientRect(); return { left, right, top, bottom }; };
  const all = (selector: string) => [...node.querySelectorAll(selector)].map(box);
  return { card: box(node), title: all('.queue-card-open')[0]!, number: all('b')[0]!, tags: all('.pf-tag:not(.work-status)'), acts: all('.desktop-button') };
});
export const cardOf = (page: Page, ref: string) => {
  const run = /· (run_\d+)$/.exec(ref)?.[1];
  return run ? pane(page).locator(`.run-card[data-card="@runs/${run}"]`)
    : pane(page).getByRole('region', { name: '运行卡片' }).getByRole('button', { name: ref });
};
export const at = (minutes: number) => new Date(Date.UTC(2026, 11, 23, 10, minutes)).toISOString();

export const header = { format: 1, lane: 'develop', summary: '开发', steps: [{ id: 'build', run: 'session', budget: '60m' },
  { id: 'review', run: 'session', budget: '30m' }, { id: 'verification', run: 'session' }, { id: 'publish', run: 'tool:publish' }] };
export const dagDevelopHeader = {
  format: 1,
  lane: 'develop',
  summary: '开发',
  pipelines: [{ steps: ['build', 'review'], concurrent: ['build'], progress: 'artifacts/build/units.json' }],
  steps: [
    { id: 'build', run: 'session', brief: 'steps/build.md', budget: '180m' },
    { id: 'review', run: 'session', brief: 'steps/review.md', metric: 'review', back: ['build'], budget: '60m', next: [{ to: 'sync', when: '全部审过' }] },
    { id: 'sync', run: 'tool:sync', brief: 'steps/sync.md', budget: '20m' },
    { id: 'verify', run: 'tool:script', metric: 'verification', back: ['build'], budget: '150m', next: [{ to: 'publish', when: '全部通过' }, { to: 'diagnose', when: '没过' }] },
    { id: 'diagnose', run: 'session', brief: 'steps/diagnose.md', back: ['build'], budget: '60m', next: [{ to: 'publish', when: '补跑通过' }] },
    { id: 'publish', run: 'tool:publish', back: ['build'] },
    { id: 'merge', run: 'tool:merge', back: ['sync'], next: [] },
  ],
};
type Change = Record<string, unknown>;
export type Ticket = {
  wi: string; slug?: string; goal?: string; pending?: unknown[];
  waiting?: boolean;
  ticket?: Change | null; card?: Change;
  changes?: Change[];
};
const projectOf = (ticket: Ticket) => (ticket.slug ?? 'polyforge#500').split('#')[0]!;
export function cardFor({ wi, slug = 'polyforge#500', goal = '登录页修复', card, waiting, pending = [] }: Ticket) {
  const step = card && 'step' in card ? card.step as string | undefined : 'build';
  const atIndex = step ? header.steps.findIndex(item => item.id === step) : -1;
  return { key: `wi:default:${wi}`, wi, profile: 'default', workspace: '/fixture/work', project: slug.split('#')[0], slug, goal,
    workflow: 'develop', workflowVersion: '20261231.1', step, ...(atIndex >= 0 ? { stepIndex: atIndex + 1 } : {}), stepCount: header.steps.length,
    ...(waiting || pending.length ? { status: 'awaiting_answer', group: 'waiting' } : { status: 'running', group: 'running' }), ...card };
}
const waits = (wi: string, slug: string, status: string, goal: string, more: Change = {}) => ({ key: `wi:default:${wi}`, wi, slug, goal, status, group: 'queue',
  profile: 'default', workspace: '/fixture/work', project: slug.split('#')[0]!, priority: 'normal', createdAt: at(0), ...more });
export const queueCards = () => [
  waits('wi_fail', 'polyforge#610', 'start_failed', '发版工具剩余四处：升级说明收编、续跑读状态', { reason: '主机已暂停', retry: 'submit' }),
  waits('wi_line', 'polyforge#611', 'queued', '编码成检查：集成时的标题要带票号', { reason: '前置票还没完成：polyforge#610', waitingFor: ['polyforge#610', 'polyforge#612'] }),
  waits('wi_take', 'sandbox#90', 'queued', '备份提醒改成每周一次', { waiting: 'taking' }),
  waits('wi_ready', 'polyforge#612', 'ready', '票收尾补漏：临时目录里的仓库副本不挡关票', { priority: 'urgent' }),
  waits('wi_check', 'polyforge#654', 'awaiting_check', '本机安装报「主机操作器不能运行」：真 Mac 上装一次', { priority: 'high', reason: '已经做完，等你核对；核对通过后关票' }),
  waits('wi_ask', 'polyforge#633', 'awaiting_analysis', '清理跟进台账：6 条逐条了结，让整套单元测试在 pf-dev 上能全绿', { priority: 'high', butlerMade: true, approval: true, verdict: 'pass',
    brief: { what: '修好两处小问题，让整套单元测试在这台主机上能稳定全绿，再改掉三份过时说明。', why: '测试读到了主机自己装的工具和配置，所以总有几条红，真问题容易被盖住。',
      after: '六条各有结论；测试的红只剩另一张票负责的那条。' } }),
  waits('wi_old', 'sandbox#91', 'awaiting_analysis', '登录页的旧入口', { noWorkflow: true, verdict: 'reject' }),
  waits('wi_d1', 'polyforge#560', 'draft', '原生 N-1 兼容矩阵：新旧客户端和主机四个方向、兼容声明提示、升级与坏候选回滚', { priority: 'high' }),
  waits('wi_d2', 'polyforge#634', 'draft', '管家手册：查东西只取需要的部分', { butlerMade: true }),
  waits('wi_d3', 'sandbox#92', 'draft', '构建环境改为仓库声明可重建', { priority: 'low' }),
];
export const queueWorld = () => ({ analyses: [], cards: queueCards(), runs: {}, rows: ['polyforge', 'sandbox'].map(project => ({ cell: 'default', project, pending: [] })) });
export function world(...tickets: Ticket[]) {
  return { analyses: [], cards: tickets.map(cardFor),
    dispatch: Object.fromEntries(tickets.map(({ wi }) => [wi, { wi, posture: 'running', steps: header.steps.map(({ id }, index) => ({ id,
      status: index ? 'pending' : 'in_progress', skippable: index > 1, canOverrideModels: true, effective: ['pi:zai/glm-5.3:medium'], source: 'host.default_models' })) }])),
    rows: tickets.map(item => ({ cell: 'default', project: projectOf(item), pending: item.pending ?? [],
      ...(item.ticket !== null && { ticket: { wi: item.wi, state: 'running', generation: 1, sessionId: `butler-${item.wi}`, harness: 'claude',
        cwd: '/fixture/work', ...item.ticket } }) })),
    runs: Object.fromEntries(tickets.map(item => [item.wi, { hub: 'default', project: projectOf(item),
      run: { wi: item.wi, step: 'build', round: 1, lane: { project: projectOf(item), header }, status: item.waiting ? 'needs_owner' : 'active',
        awaiting: item.waiting ? 'owner' : 'butler' },
      ledger: [{ kind: 'run.opened', lane: { project: projectOf(item), header }, settings: {} }, ...(item.changes ?? []),
        ...(item.waiting ? [{ kind: 'decision', action: 'park', why: '返工次数已用完' }] : [])].map((change, index) => ({ seq: index + 1, at: at(index), change })) }])) };
}

export type FakeRun = {
  wi: string; workflow?: string; title?: string; text?: string; state?: 'running' | 'waiting' | 'stopped' | 'done' | 'failed'; at?: string;
  header?: Change; settings?: Change;
  changes?: Change[]; members?: Change; session?: string | null; reason?: string; more?: Change;
};
export const noteHeader = { format: 1, lane: 'note', summary: '写周报', description: '收集材料，写一份周报', ticket: 'none', steps: [{ id: 'write', run: 'session', budget: '30m' }, { id: 'check', run: 'session', budget: '15m' }] };
export const asks = (question: string, options: Change[] = []) => ({ kind: 'decision', action: 'park', why: '要你定', question, options });
export const withRuns = (butler: Record<string, unknown>, ...runs: FakeRun[]) => ({ ...butler, header: noteHeader, open: runs.map(run => ({ header: noteHeader, ...run })) });
const laneRow = (name: string, more: Change = {}) => ({ name, source: 'workspace', version: 1, hash: `sha256:${name}`, builtin: false, versionLabel: '2', header: { ...noteHeader, lane: name }, ...more });
export async function openWorkflow(page: Page, name = 'note') {
  await page.route('**/api/lanes/read?*', route => {
    const lane = new URL(route.request().url()).searchParams.get('name')!;
    return route.fulfill({ json: { files: { 'LANE.md': `# ${lane}` }, header: { ...noteHeader, lane, params: { audience: '全组' } }, pin: { source: 'workspace', name: lane, version: 1, hash: `sha256:${lane}` },
      hash: `sha256:${lane}`, builtin: false, versionLabel: '2' } });
  });
  const flows = page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '工作流', exact: true });
  if (!await flows.isVisible()) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await flows.click();
  await page.getByRole('button', { name: new RegExp(`^${name}`) }).first().click();
  await expect(page.getByRole('region', { name: '工作流详情' }).getByRole('heading', { level: 1, name })).toBeVisible();
  return page.getByRole('region', { name: '工作流详情' });
}
export const lanes = [laneRow('note'), laneRow('ship', { ticketOnly: true })];
export const change = (page: Page, input: Change & { wi: string }) => page.request.post('/__fixture/run', { data: input });

export function wokenRun(wi: string, changes: Change[], woken: Record<string, { session: string; live: boolean; model?: string }>) {
  const lane = { project: 'polyforge', header: { ...header, steps: [{ id: 'build', run: 'session', budget: '180m' }, { id: 'review', run: 'session', budget: '60m', metric: 'review' },
    { id: 'sync', run: 'tool:sync' }, { id: 'verify', run: 'session' }, { id: 'publish', run: 'tool:publish' }, { id: 'merge', run: 'tool:merge' }] } };
  return { run: { wi, step: 'build', round: 1, lane, status: 'active', awaiting: 'session' }, members: { agents: {}, butler: '', woken },
    ledger: [{ kind: 'run.opened', lane, settings: {} }, ...changes].map((change, index) => ({ seq: index + 1, at: new Date(Date.now() - (40 - index) * 60_000).toISOString(), change })) };
}
export const catalogs = {
  pi: [{ id: 'glm-5.3', name: 'GLM 5.3', provider: 'zai', efforts: ['off', 'low', 'medium', 'high'] }],
  claude: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['low', 'medium', 'high'] }],
};
export type Hub = { name: string; projects: string[]; builtin?: string; disabled?: true };
export const hubs: Hub[] = [{ name: 'acme-engineering', projects: ['mobile-gateway', 'billing', 'docs-site', 'infra'] }, { name: 'lab', projects: ['billing'] },
  { name: 'default', projects: ['notes', 'home-lab'], builtin: 'unknown' }];
export const hubRows = (list: readonly Hub[] = hubs) => list.flatMap(({ name, projects }) => projects.map(project => ({ cell: name, project, pending: [] })));
export const inHub = (hub: string, slug: string, more: Change = {}) => {
  const wi = `wi_run${slug.split('#')[1]}`;
  return { ...cardFor({ wi, slug, goal: `${hub} 的 ${slug}` }), key: `wi:${hub}:${wi}`, profile: hub, ...more };
};
const hubQueue = (hub: string, slug: string) => inHub(hub, slug, { status: 'draft', group: 'queue', step: undefined, priority: 'normal', createdAt: at(0) });
export const hubWorld = () => ({ ...world(), rows: hubRows(), cards: [inHub('acme-engineering', 'mobile-gateway#1'), inHub('acme-engineering', 'billing#2'), inHub('lab', 'billing#3'),
  ...['mobile-gateway#11', 'mobile-gateway#12', 'mobile-gateway#13', 'billing#14', 'docs-site#15'].map(slug => hubQueue('acme-engineering', slug)),
  hubQueue('lab', 'billing#16')] });
export const filterOf = (cards: Locator) => cards.getByRole('group', { name: '按项目筛选卡片' });
export const hubTab = (cards: Locator, hub: string) => filterOf(cards).getByRole('button', { name: new RegExp(`^${hub}`) });
export async function pickProject(cards: Locator, hub: string, project: string) {
  await hubTab(cards, hub).click();
  await filterOf(cards).getByRole('radio', { name: new RegExp(`^${project}`) }).click();
}
export async function openPane(page: Page, butler: Record<string, unknown>, cells: Record<string, unknown>[] = [], list?: readonly Hub[], more: Change = {}) {
  // One route for the whole test: Chromium can lose a request in flight when the last `times: 1` route goes.
  await page.route('**/__stays-routed', route => route.continue());
  await page.context().clearCookies();
  const known = list ?? [{ name: 'default', projects: (butler.rows as { project: string }[]).map(row => row.project) }];
  const bindings = (hubs: readonly Hub[]) => hubs.map(({ name, projects }) => ({ profile: name, projects }));
  expect((await page.request.post('/__fixture/reset', { data: { butler, settings: { cells, harnessCatalogs: catalogs },
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: bindings(known.filter(hub => !hub.disabled)) },
      { path: '/fixture/old', name: 'old', bindings: bindings(known.filter(hub => hub.disabled)), disabled: true }].filter(row => !row.disabled || row.bindings.length),
      cells: known.map(({ name, builtin }) => ({ profile: name, state: 'serving', configHash: 'sha-1', ...(builtin && { builtin }) })) }, ...more } })).ok()).toBe(true);
  const prompts: string[] = [];
  page.on('request', request => {
    if (request.method() !== 'POST' || !/^\/api\/agent\/[^/]+$/.test(new URL(request.url()).pathname)) return;
    const body = request.postDataJSON() as { type?: string; message?: string };
    if (['prompt', 'steer', 'follow_up'].includes(body.type ?? '')) prompts.push(body.message ?? '');
  });
  await signIn(page);
  if (await tool(page).getAttribute('aria-expanded') !== 'true') await tool(page).click();
  await expect(pane(page)).toBeVisible();
  const cards = (butler.cards ?? []) as { group?: string }[];
  if (cards.length && cards.every(({ group }) => group === 'queue')) await toQueue(page);
  return prompts;
}
export const writes = async (page: Page) => (await page.request.get('/__fixture/butler')).json() as Promise<Record<string, unknown>[]>;
export async function broadcast(page: Page) {
  let streams: Record<string, { topics?: string[] }>[] = [];
  await expect.poll(async () => {
    streams = await (await page.request.get('/__fixture/streams')).json() as typeof streams;
    return streams.some(stream => Object.values(stream).some(({ topics }) => topics?.length));
  }).toBe(true);
  for (const stream of streams) for (const [channel, { topics }] of Object.entries(stream)) {
    if (topics?.length) await page.request.post('/__fixture/broadcast', { data: { channel, event: { epoch: 'e', seq: Math.floor(Math.random() * 1e6) } } });
  }
}
export const longHistory = (page: Page, session: string, count = 40) => page.route(new RegExp(`/api/sessions/${session}(\\?|$)`), route => route.fulfill({ json: {
  sessionId: session, context: { entryIds: Array.from({ length: count }, (_, index) => `m${index}`), hasMore: false,
    messages: Array.from({ length: count }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', ...(index % 2 ? {} : { requestId: `r${index}` }),
      content: [{ type: 'text', text: `第 ${index} 条记录` }] })) } } }));
export const wake = (kind: string, data: object) => JSON.stringify({ hub: 'default', project: 'polyforge', events: [{ kind, wi: 'wi_run473', data }] });
export async function routeHistory(page: Page, session: string, messages: { role: string; text: string; requestId?: string; timestamp?: number }[]) {
  await page.route(`**/api/sessions/${session}**`, route => {
    if (route.request().method() !== 'GET' || new URL(route.request().url()).pathname !== `/api/sessions/${session}`) return route.continue();
    return route.fulfill({ json: { sessionId: session, context: { hasMore: false, entryIds: messages.map((_, index) => `m${index}`),
      messages: messages.map(({ text, ...message }) => ({ ...message, content: [{ type: 'text', text }] })) } } });
  });
}
export async function shot(page: Page, name: string) {
  if (process.env.CLIENT_SHOTS !== '1') return;
  for (const [theme, scheme] of [['浅色', 'light'], ['深色', 'dark'], ['雾青', 'mist']] as const) {
    await page.evaluate(value => document.documentElement.setAttribute('data-theme', value), scheme);
    await page.screenshot({ path: test.info().outputPath(`${name}-${theme}.png`), animations: 'disabled' });
  }
}

const toolCounts = (page: Page, button = tool(page)) => button.evaluate(button => {
  const { left, top, width, height } = button.getBoundingClientRect();
  const from = (name: string) => {
    const count = button.querySelector(`.${name}`)?.getBoundingClientRect();
    return count && { left: count.left - left - width / 2, right: count.right - left - width / 2,
      top: count.top - top - height / 2, bottom: count.bottom - top - height / 2 };
  };
  return { attention: from('shell-tool-attention-count'), running: from('shell-tool-count') };
});

export async function expectCountCorners(page: Page) {
  const running: Ticket = { wi: 'wi_a', slug: 'polyforge#500', goal: '登录页修复' };
  const waiting: Ticket = { wi: 'wi_c', slug: 'docs#700', goal: '安装说明分页', waiting: true };
  const middle = (from: number, to: number) => (from + to) / 2;
  await openPane(page, world(running, waiting));
  await expect(tool(page).locator('.shell-tool-count')).toHaveText('1');
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('1');
  const both = await toolCounts(page);
  for (const count of [both.attention!, both.running!]) expect(middle(count.left, count.right)).toBeGreaterThan(0);
  expect(middle(both.attention!.top, both.attention!.bottom)).toBeLessThan(0);
  expect(middle(both.running!.top, both.running!.bottom)).toBeGreaterThan(0);
  expect(both.attention!.bottom).toBeLessThanOrEqual(both.running!.top);
  expect((await tool(page).locator('.shell-tool-attention-count').boundingBox())!.y).toBeGreaterThanOrEqual(0);

  await page.route(/\/api\/team-messages\?/, route => route.fulfill({ json: { owner: { id: 'me', name: '我' }, contacts: [], projects: [],
    conversations: [{ id: 'c1', kind: 'direct', name: '周遥', unread: 1 }] } }));
  await openPane(page, world(waiting));
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('1');
  await expect(tool(page).locator('.shell-tool-count')).toHaveCount(0);
  expect((await toolCounts(page)).attention).toEqual(both.attention);
  const mail = tool(page).locator('xpath=..').getByRole('button', { name: '团队消息', exact: true });
  await expect(mail.locator('.shell-tool-attention-count')).toHaveText('1');
  expect((await toolCounts(page, mail)).attention).toEqual(both.attention);
}
