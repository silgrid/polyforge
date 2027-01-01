// carries: packages/ui/src/workitem/WorkItemsView.tsx, packages/ui/src/workitem/labels.tsx, packages/ui/src/execution/PrepReady.tsx, packages/ui/src/execution/QueueTab.tsx, packages/contract/src/session-lane.ts
import { expect, test } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import { at, cardOf, openPane, pane, queueCard, tool, toQueue, toRunning } from './run-world.ts';

test.describe.configure({ timeout: 60_000 });

const reason = '在会话里直接做，说一声就开始';
const brief = { what: '把设置页上写错的开关名字改对。', why: '用户看到会以为是另一个开关。', after: '设置页显示正确的名字。' };
const ticket = (n: number, goal: string, more: Record<string, unknown>) => ({ id: `wi_h${n}`, slug: `polyforge#${n}`, project: 'polyforge', profile: 'default',
  goal, bundle_name: 'session', updatedAt: new Date().toISOString(), ...more });
const items = [
  ticket(711, '设置页错别字', { status: 'ready', displayStatus: 'ready' }),
  ticket(712, '安装说明补一句', { status: 'running', displayStatus: 'running', currentStep: 'session' }),
  ticket(713, '开关的名字写错了', { status: 'needs_owner', displayStatus: 'awaiting_analysis', brief, approval: true }),
  ticket(714, '登录页修复', { status: 'ready', displayStatus: 'ready', bundle_name: 'develop' }),
  ticket(715, '帮助页的链接', { status: 'draft', displayStatus: 'draft' }),
  ticket(716, '修复缓存失效', { status: 'running', displayStatus: 'running', bundle_name: 'develop', currentStep: 'build' }),
  ticket(717, '临时排查日志', { status: 'running', displayStatus: 'running', bundle_name: 'develop', currentStep: 'session' }),
];
const notes = [{ id: 'win_1', kind: 'notice', title: '顺手改了标点', body: '', state: 'open', step: 'session', round: 0, notedAt: '2026-12-26T10:00:00Z' },
  { id: 'win_2', kind: 'notice', title: '构建记的一条', body: '', state: 'open', step: 'build', round: 2, notedAt: '2026-12-26T10:01:00Z' }];
const reasons: Record<string, string> = { wi_h711: reason, wi_h713: reason };
const card = ({ id, slug, goal }: typeof items[number], more: Record<string, unknown>) => ({ key: `wi:default:${id}`, wi: id, slug, goal, profile: 'default',
  workspace: '/fixture/work', project: 'polyforge', group: 'queue', priority: 'normal', createdAt: at(0), ...more });
const cards = [
  card(items[5]!, { status: 'running', group: 'running', workflow: 'develop', workflowVersion: '20261231.1', step: 'build', stepIndex: 1, stepCount: 6 }),
  card(items[0]!, { status: 'ready', reason }),
  card(items[3]!, { status: 'ready' }), card(items[2]!, { status: 'awaiting_analysis', reason, brief, approval: true }),
];

const list = (page: Page) => page.getByRole('region', { name: '工单列表', exact: true });
const detail = (page: Page) => page.getByRole('region', { name: '工单详情', exact: true });
const row = (page: Page, n: number) => list(page).getByRole('button', { name: new RegExp(`#${n}`) });
const field = (page: Page, name: string) => detail(page).locator('.work-fields dt', { hasText: new RegExp(`^${name}$`) }).locator('+ dd');
const starts = (page: Page) => detail(page).getByRole('button', { name: /执行/ });

async function shot(page: Page, name: string) {
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: 'disabled' });
}
async function open(page: Page) {
  await page.route('**/api/polyforge/work-items**', route => {
    const { pathname } = new URL(route.request().url()), item = items.find(({ id }) => pathname.endsWith(`/${id}`));
    return route.fulfill({ json: item ? { item: { ...item, content: '# 要改什么\n\n改一处文字。', ...(reasons[item.id] && { displayReason: reasons[item.id] }), ...(item.id === 'wi_h712' && { notes }) } }
      : { pairs: [{ profile: 'default', project: 'polyforge' }], items } });
  });
  await openPane(page, { analyses: [], runs: {}, cards, rows: [{ cell: 'default', project: 'polyforge', pending: [] }] });
}

async function walk(page: Page, size: string, phone: boolean) {
  await open(page);
  await toRunning(page);
  await expect(tool(page).locator('.shell-tool-count')).toHaveText('1');
  await expect(pane(page).getByRole('heading', { level: 2 }).locator('.side-tab-count')).toHaveText('1');
  await expect(pane(page).getByRole('group', { name: '按项目筛选卡片' }).getByRole('button')).toHaveText(['全部 1', 'default 1']);
  await expect(cardOf(page, 'polyforge#716')).toBeVisible();
  await expect(cardOf(page, 'polyforge#712')).toHaveCount(0);
  await shot(page, `${size}-在跑的工作流-无会话票`);
  await toQueue(page);
  const start = (n: number) => queueCard(page, `polyforge#${n}`).getByRole('button', { name: /^(确认并)?执行/ });
  await expect(queueCard(page, 'polyforge#711')).toContainText(reason);
  await expect(queueCard(page, 'polyforge#713')).toContainText(reason);
  await expect(queueCard(page, 'polyforge#713')).not.toContainText('确认并执行');
  for (const [n, count] of [[711, 0], [713, 0], [714, 1]] as const) await expect(start(n)).toHaveCount(count);
  await shot(page, `${size}-在跑的工作流队列-就绪`);

  await tool(page, '工单队列').click();
  await expect(pane(page)).toBeHidden();
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('button', { name: '工单入口', exact: true }).click();
  await expect(row(page, 711)).toContainText('会话直接做');
  await expect(row(page, 711).locator('.work-status')).toHaveText('就绪');
  await expect(row(page, 712)).toContainText('会话进行中');
  await expect(row(page, 712).locator('.work-status')).toHaveText('运行中');
  await expect(row(page, 714)).not.toContainText('会话直接做');
  await shot(page, `${size}-工单列表`);

  const back = async () => { if (phone) await detail(page).getByRole('button', { name: '返回列表' }).click(); };
  await row(page, 711).click();
  await expect(field(page, '工作流')).toHaveText('会话直接做');
  await expect(detail(page).locator('.work-prep-decision')).toHaveText(`已经就绪${reason}`);
  await expect(starts(page)).toHaveCount(0);
  await shot(page, `${size}-详情-就绪`);
  await back();
  await row(page, 712).click();
  await expect(field(page, '工作流')).toHaveText('会话直接做');
  await expect(field(page, '当前步骤')).toHaveText('会话进行中');
  await expect(starts(page)).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: '打开运行工单' })).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: '运行中的工作流' })).toHaveCount(0);
  await expect(detail(page).locator('.work-run-note-meta')).toHaveText([/^会话记的 · /, /^步骤 build · 第 2 轮 · /]);
  await shot(page, `${size}-详情-会话在做`);
  await back();
  await row(page, 717).click();
  await expect(field(page, '当前步骤')).toHaveText('会话进行中');
  await expect(detail(page).getByRole('button', { name: '打开运行工单' })).toHaveCount(0);
  await expect(detail(page).getByRole('button', { name: '运行中的工作流' })).toHaveCount(0);
  await back();
  await row(page, 716).click();
  await expect(detail(page).getByRole('button', { name: '打开运行工单' })).toBeVisible();
  await expect(detail(page).getByRole('button', { name: '运行中的工作流' })).toBeVisible();
  await back();
  await row(page, 713).click();
  await expect(detail(page).locator('.work-prep-decision')).toContainText(reason);
  await expect(detail(page)).not.toContainText('确认并执行');
  await expect(starts(page)).toHaveCount(0);
  await back();
  await row(page, 715).click();
  await expect(detail(page).locator('.work-prep-decision')).toContainText(`${reason}。`);
  await expect(detail(page)).not.toContainText('审查');
  await back();
  await row(page, 714).click();
  await expect(field(page, '工作流')).toHaveText('develop');
  await expect(starts(page)).toHaveText('执行');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
}

test('主会话的票：工作流写「主会话」，就绪时写明在会话里开始、没有开跑的按钮，认领后不进在跑的工作流而工单页写「会话在做」', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await walk(page, '1440', false);
});

async function onPhone(browser: Browser, baseURL: string | undefined, run: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ baseURL, viewport: { width: 412, height: 800 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  try { await run(await context.newPage()); } finally { await context.close(); }
}
test('主会话的票在 412 宽的手机上一样', ({ browser, baseURL }) => onPhone(browser, baseURL, page => walk(page, '412', true)));
