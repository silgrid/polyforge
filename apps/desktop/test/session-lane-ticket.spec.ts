// carries: packages/ui/src/workitem/WorkItemsView.tsx, packages/ui/src/workitem/labels.tsx, packages/ui/src/workitem/dashboard/*, packages/ui/src/execution/PrepReady.tsx, packages/ui/src/execution/QueueTab.tsx, packages/contract/src/session-lane.ts
// A ticket the main session works by hand, on the work page, in the 运行态 panel and on the AIHub page: its workflow reads
// 「主会话」, no page starts it, and once the session holds it 「会话在做」 stands where a workflow's step would.
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { dashState, routeDashboard } from './aihub-dashboard-fixture.ts';
import { at, cardOf, openPane, pane, queueCard, tool, toQueue, toRunning } from './run-world.ts';

test.describe.configure({ timeout: 60_000 });

const reason = '由主会话做，在会话里说一声就开始';
const brief = { what: '把设置页上写错的开关名字改对。', why: '用户看到会以为是另一个开关。', after: '设置页显示正确的名字。' };
// The rows and cards as the host answers them (packages/workitem/src/work-items.ts).
const ticket = (n: number, goal: string, more: Record<string, unknown>) => ({ id: `wi_h${n}`, slug: `polyforge#${n}`, project: 'polyforge', profile: 'default',
  goal, bundle_name: 'session', updatedAt: new Date().toISOString(), ...more });
const items = [
  ticket(711, '设置页错别字', { status: 'ready', displayStatus: 'ready' }),
  ticket(712, '安装说明补一句', { status: 'running', displayStatus: 'running', currentStep: 'session' }),
  ticket(713, '开关的名字写错了', { status: 'needs_owner', displayStatus: 'awaiting_analysis', brief, approval: true }),
  ticket(714, '登录页修复', { status: 'ready', displayStatus: 'ready', bundle_name: 'develop' }),
  ticket(715, '帮助页的链接', { status: 'draft', displayStatus: 'draft' }),
];
const notes = [{ id: 'win_1', kind: 'notice', title: '顺手改了标点', body: '', state: 'open', step: 'session', round: 0, notedAt: '2026-12-26T10:00:00Z' },
  { id: 'win_2', kind: 'notice', title: '构建记的一条', body: '', state: 'open', step: 'build', round: 2, notedAt: '2026-12-26T10:01:00Z' }];
const reasons: Record<string, string> = { wi_h711: reason, wi_h713: reason };
const card = ({ id, slug, goal }: typeof items[number], more: Record<string, unknown>) => ({ key: `wi:default:${id}`, wi: id, slug, goal, profile: 'default',
  workspace: '/fixture/work', project: 'polyforge', group: 'queue', priority: 'normal', createdAt: at(0), ...more });
const cards = [card(items[1]!, { status: 'running', group: 'running', step: 'session' }), card(items[0]!, { status: 'ready', reason }),
  card(items[3]!, { status: 'ready' }), card(items[2]!, { status: 'awaiting_analysis', reason, brief, approval: true })];

const list = (page: Page) => page.getByRole('region', { name: '工单列表', exact: true });
const detail = (page: Page) => page.getByRole('region', { name: '工单详情', exact: true });
const row = (page: Page, n: number) => list(page).getByRole('button', { name: new RegExp(`#${n}`) });
const field = (page: Page, name: string) => detail(page).locator('.work-fields dt', { hasText: new RegExp(`^${name}$`) }).locator('+ dd');
const starts = (page: Page) => detail(page).getByRole('button', { name: /开跑/ });

async function shot(page: Page, name: string) {
  const dir = process.env.SESSION_LANE_SHOTS;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png`, animations: 'disabled' });
}
async function open(page: Page) {
  await page.route('**/api/polyforge/work-items**', route => {
    const { pathname } = new URL(route.request().url()), item = items.find(({ id }) => pathname.endsWith(`/${id}`));
    return route.fulfill({ json: item ? { item: { ...item, content: '# 要改什么\n\n改一处文字。', ...(reasons[item.id] && { displayReason: reasons[item.id] }), ...(item.id === 'wi_h712' && { notes }) } }
      : { pairs: [{ profile: 'default', project: 'polyforge' }], items } });
  });
  await openPane(page, { analyses: [], runs: {}, cards, rows: [{ cell: 'default', project: 'polyforge', pending: [] }] });
}

/** The panel's cards, then the list and each ticket's detail. */
async function walk(page: Page, size: string, phone: boolean) {
  await open(page);
  await toRunning(page);
  await expect(cardOf(page, 'polyforge#712')).toHaveText(/运行中会话在做$/);
  await shot(page, `${size}-运行态-会话在做`);
  await toQueue(page);
  const start = (n: number) => queueCard(page, `polyforge#${n}`).getByRole('button', { name: /^(确认并)?开跑/ });
  await expect(queueCard(page, 'polyforge#711')).toContainText(reason);
  await expect(queueCard(page, 'polyforge#713')).toContainText(reason);
  await expect(queueCard(page, 'polyforge#713')).not.toContainText('确认并开跑');
  for (const [n, count] of [[711, 0], [713, 0], [714, 1]] as const) await expect(start(n)).toHaveCount(count);
  await shot(page, `${size}-运行态队列-就绪`);

  await tool(page).click();
  await expect(pane(page)).toBeHidden();
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('button', { name: '工单入口', exact: true }).click();
  await expect(row(page, 711)).toContainText('主会话');
  await expect(row(page, 711).locator('.work-status')).toHaveText('就绪');
  await expect(row(page, 712)).toContainText('会话在做');
  await expect(row(page, 712).locator('.work-status')).toHaveText('运行中');
  await expect(row(page, 714)).not.toContainText('主会话');
  await shot(page, `${size}-工单列表`);

  const back = async () => { if (phone) await detail(page).getByRole('button', { name: '返回列表' }).click(); };
  await row(page, 711).click();
  await expect(field(page, '工作流')).toHaveText('主会话');
  await expect(detail(page).locator('.work-prep-decision')).toHaveText(`已经就绪${reason}`);
  await expect(starts(page)).toHaveCount(0);
  await shot(page, `${size}-详情-就绪`);
  await back();
  await row(page, 712).click();
  await expect(field(page, '工作流')).toHaveText('主会话');
  await expect(field(page, '当前步骤')).toHaveText('会话在做');
  await expect(starts(page)).toHaveCount(0);
  await expect(detail(page).locator('.work-run-note-meta')).toHaveText([/^会话记的 · /, /^步骤 build · 第 2 轮 · /]);
  await shot(page, `${size}-详情-会话在做`);
  await back();
  await row(page, 713).click();
  await expect(detail(page).locator('.work-prep-decision')).toContainText(reason);
  await expect(detail(page)).not.toContainText('确认并开跑');
  await expect(starts(page)).toHaveCount(0);
  await back();
  // Filed as a draft, or put back to one by a refused claim: no review stands before it.
  await row(page, 715).click();
  await expect(detail(page).locator('.work-prep-decision')).toContainText(`${reason}。`);
  await expect(detail(page)).not.toContainText('审查');
  await back();
  // Any other ticket is as it was.
  await row(page, 714).click();
  await expect(field(page, '工作流')).toHaveText('develop');
  await expect(starts(page)).toHaveText('开跑');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
}

test('主会话的票：工作流写「主会话」，就绪时写明在会话里开始、没有开跑的按钮，认领后写「会话在做」', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await walk(page, '1440', false);
});

async function onPhone(browser: Browser, baseURL: string | undefined, run: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ baseURL, viewport: { width: 412, height: 800 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  try { await run(await context.newPage()); } finally { await context.close(); }
}
test('主会话的票在 412 宽的手机上一样', ({ browser, baseURL }) => onPhone(browser, baseURL, page => walk(page, '412', true)));

test('AIHub 页上主会话的票：列表、按工作流筛选和分组、详情都写「主会话」，筛选发的仍是 session', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const state = dashState();
  // The longest running one: it stands on the first page.
  state.rows.running[0] = { ...state.rows.running[0]!, id: 'wi_h712', slug: 'polyforge#712', goal: '安装说明补一句', bundle: 'session', live: undefined,
    startedAt: '2026-12-01T00:00:00Z' };
  const requests = await routeDashboard(page, state);
  const cell = { id: 'default', name: 'default', state: 'serving', server: 'https://aihub.example.test/', limit: 0, effectiveLimit: 8, workspaces: [] };
  expect((await page.request.post('/__fixture/reset', { data: { settings: { cells: [cell], canAddCells: true, canWriteCells: true },
    workspaces: { cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }] } } })).ok()).toBe(true);
  expect((await page.request.post('/api/web-auth', { data: { password: 'fixture-secret' } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: 'AIHub', exact: true }).click();
  const dash = page.getByRole('main', { name: 'AIHub', exact: true });
  await dash.getByRole('navigation', { name: 'AIHub 子页' }).getByRole('button', { name: '执行', exact: true }).click();
  const line = dash.getByRole('table', { name: '执行列表' }).locator('tbody tr', { hasText: '#712' });
  await expect(line.locator('td[data-label="项目 · 工作流"] small')).toHaveText('主会话');
  await dash.getByRole('combobox', { name: '分组' }).selectOption('bundle');
  await expect(dash.locator('.dash-group').filter({ hasText: '主会话' })).toHaveCount(1);
  await dash.getByRole('combobox', { name: '工作流', exact: true }).selectOption({ label: '主会话' });
  await expect.poll(() => requests.some(({ path, params }) => path === '/api/dashboard/active' && params.bundle === 'session')).toBe(true);
  await line.getByRole('button').click();
  await expect(dash.getByRole('region', { name: '工单详情' }).locator('.dash-fields')).toContainText('工作流主会话');
});
