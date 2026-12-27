import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

// The 运行态 panel on the fake host (butler-fixture.mjs): tickets in any state, one a project, and what they are asked.
export const tool = (page: Page) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行态', exact: true });
export const pane = (page: Page) => page.getByRole('complementary', { name: '运行态', exact: true });
export const conversation = (page: Page) => pane(page).getByRole('region', { name: '票管家对话', exact: true });
export const composer = (page: Page) => conversation(page).getByLabel('消息', { exact: true });
export const thread = (page: Page) => conversation(page).getByRole('region', { name: '会话历史' });
export const steps = (page: Page) => conversation(page).getByRole('group', { name: '步骤', exact: true });
export const stepCell = (page: Page, name: string) => steps(page).getByRole('button', { name: new RegExp(`^${name}，`) });
export const stepFlyout = (page: Page) => page.locator('dialog.step-flyout');
export const ask = (root: Page | Locator, title: RegExp) => root.getByRole('article', { name: title });
export const toQueue = (page: Page) => pane(page).getByRole('tab', { name: /^队列/ }).click();
export const toRunning = (page: Page) => pane(page).getByRole('tab', { name: /^运行态/ }).click();
/** One of the 队列 tab's cards, whole. */
export const queueCard = (page: Page, ref: string) => pane(page).getByRole('region', { name: '队列卡片' }).getByRole('listitem').filter({ has: page.getByRole('button', { name: new RegExp(`^${ref} `) }) });
/** Where the parts of a 队列 card's first line and its title are painted, its buttons in order. */
export const headOf = (card: Locator) => card.evaluate(node => {
  const box = (part: Element) => { const { left, right, top, bottom } = part.getBoundingClientRect(); return { left, right, top, bottom }; };
  const all = (selector: string) => [...node.querySelectorAll(selector)].map(box);
  return { card: box(node), title: all('.queue-card-open')[0]!, number: all('b')[0]!, tags: all('.queue-tag'), acts: all('.desktop-button') };
});
export const cardOf = (page: Page, ref: string) => pane(page).getByRole('button', { name: new RegExp(`^${ref}`) });
export const at = (minutes: number) => new Date(Date.UTC(2026, 11, 23, 10, minutes)).toISOString();

export const header = { format: 1, lane: 'develop', summary: '开发', steps: [{ id: 'build', run: 'session', budget: '60m' },
  { id: 'review', run: 'session', budget: '30m' }, { id: 'verification', run: 'session' }, { id: 'publish', run: 'tool:publish' }] };
type Change = Record<string, unknown>;
export type Ticket = {
  wi: string; slug?: string; goal?: string; pending?: unknown[];
  /** The run stopped and waits for its owner. */
  waiting?: boolean;
  /** Its butler; null: none. */
  ticket?: Change | null; card?: Change;
  /** What its run did after it opened. */
  changes?: Change[];
};
const projectOf = (ticket: Ticket) => (ticket.slug ?? 'polyforge#500').split('#')[0]!;
export function cardFor({ wi, slug = 'polyforge#500', goal = '登录页修复', card, waiting, pending = [] }: Ticket) {
  return { key: `wi:default:${wi}`, wi, profile: 'default', workspace: '/fixture/work', project: slug.split('#')[0], slug, goal, step: 'build',
    ...(waiting || pending.length ? { status: 'awaiting_answer', group: 'waiting' } : { status: 'running', group: 'running' }), ...card };
}
const waits = (wi: string, slug: string, status: string, goal: string, more: Change = {}) => ({ key: `wi:default:${wi}`, wi, slug, goal, status, group: 'queue',
  profile: 'default', workspace: '/fixture/work', project: slug.split('#')[0]!, priority: 'normal', createdAt: at(0), ...more });
/** Tickets in every state of the 队列 tab, in the host's order. */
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
/** Only tickets that have not started, in two projects. */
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

/** A run on the develop lane's steps whose `woken` ones a letter woke. */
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
/** Signs in with `butler` as the host's state and opens the panel; answers what the page sends to a session from then on. */
export async function openPane(page: Page, butler: Record<string, unknown>, cells: Record<string, unknown>[] = []) {
  // One route stays for the whole test: Chromium can lose a request in flight when a one-shot route (`times: 1`) was the
  // last one and interception goes off with it.
  await page.route('**/__stays-routed', route => route.continue());
  // A second call signs in again.
  await page.context().clearCookies();
  const projects = (butler.rows as { project: string }[]).map(row => row.project);
  expect((await page.request.post('/__fixture/reset', { data: { butler, settings: { cells, harnessCatalogs: catalogs },
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects }] }],
      cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }] } } })).ok()).toBe(true);
  const prompts: string[] = [];
  page.on('request', request => {
    if (request.method() !== 'POST' || !/^\/api\/agent\/[^/]+$/.test(new URL(request.url()).pathname)) return;
    const body = request.postDataJSON() as { type?: string; message?: string };
    if (['prompt', 'steer', 'follow_up'].includes(body.type ?? '')) prompts.push(body.message ?? '');
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  if (await tool(page).getAttribute('aria-expanded') !== 'true') await tool(page).click();
  await expect(pane(page)).toBeVisible();
  return prompts;
}
export const writes = async (page: Page) => (await page.request.get('/__fixture/butler')).json() as Promise<Record<string, unknown>[]>;
/** Tells the page that the tickets, their runs, their butlers and their cards may have changed. */
export async function broadcast(page: Page) {
  // A page just opened may not listen yet: a notice sent then reaches nobody.
  let streams: Record<string, { topics?: string[] }>[] = [];
  await expect.poll(async () => {
    streams = await (await page.request.get('/__fixture/streams')).json() as typeof streams;
    return streams.some(stream => Object.values(stream).some(({ topics }) => topics?.length));
  }).toBe(true);
  for (const stream of streams) for (const [channel, { topics }] of Object.entries(stream)) {
    if (topics?.length) await page.request.post('/__fixture/broadcast', { data: { channel, event: { epoch: 'e', seq: Math.floor(Math.random() * 1e6) } } });
  }
}
/** `count` messages in a butler's session, taller than the panel. */
export const longHistory = (page: Page, session: string, count = 40) => page.route(new RegExp(`/api/sessions/${session}(\\?|$)`), route => route.fulfill({ json: {
  sessionId: session, context: { entryIds: Array.from({ length: count }, (_, index) => `m${index}`), hasMore: false,
    messages: Array.from({ length: count }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', ...(index % 2 ? {} : { requestId: `r${index}` }),
      content: [{ type: 'text', text: `第 ${index} 条记录` }] })) } } }));
/** An input of a ticket butler's session, as the host writes one event into it. */
export const wake = (kind: string, data: object) => JSON.stringify({ hub: 'default', project: 'polyforge', events: [{ kind, wi: 'wi_run473', data }] });
/** What the host wrote into a session, as the page reads it back. */
export async function routeHistory(page: Page, session: string, messages: { role: string; text: string; requestId?: string; timestamp?: number }[]) {
  await page.route(`**/api/sessions/${session}**`, route => {
    if (route.request().method() !== 'GET' || new URL(route.request().url()).pathname !== `/api/sessions/${session}`) return route.continue();
    return route.fulfill({ json: { sessionId: session, context: { hasMore: false, entryIds: messages.map((_, index) => `m${index}`),
      messages: messages.map(({ text, ...message }) => ({ ...message, content: [{ type: 'text', text }] })) } } });
  });
}
/** In the three themes, where `env` names a directory. */
export async function shot(page: Page, env: string, name: string) {
  const dir = process.env[env];
  if (!dir) return;
  for (const [theme, scheme] of [['浅色', 'light'], ['深色', 'dark'], ['雾青', 'mist']] as const) {
    await page.evaluate(value => document.documentElement.setAttribute('data-theme', value), scheme);
    await page.screenshot({ path: `${dir}/${name}-${theme}.png`, animations: 'disabled' });
  }
}

/** The two counts on the 运行态 button as boxes from its centre: what waits for the owner, and what runs. */
const toolCounts = (page: Page) => tool(page).evaluate(button => {
  const { left, top, width, height } = button.getBoundingClientRect();
  const from = (name: string) => {
    const count = button.querySelector(`.${name}`)?.getBoundingClientRect();
    return count && { left: count.left - left - width / 2, right: count.right - left - width / 2,
      top: count.top - top - height / 2, bottom: count.bottom - top - height / 2 };
  };
  return { attention: from('shell-tool-attention-count'), running: from('shell-tool-count') };
});

/** With both counts, then only the red one: the red at the button's top right, the running one at its bottom right, apart. */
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
  // A phone's bar is little taller than its buttons: the red one stays whole under the window's top edge.
  expect((await tool(page).locator('.shell-tool-attention-count').boundingBox())!.y).toBeGreaterThanOrEqual(0);

  await openPane(page, world(waiting));
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('1');
  await expect(tool(page).locator('.shell-tool-count')).toHaveCount(0);
  expect((await toolCounts(page)).attention).toEqual(both.attention);
}
