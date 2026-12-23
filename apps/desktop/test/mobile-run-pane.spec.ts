// carries: packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/RunFlyout.tsx, packages/ui/src/workspace/StepSettings.tsx, packages/ui/src/execution/run-pane.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css, apps/desktop/test/butler-fixture.mjs, packages/ui/src/workitem/WorkItemParts.tsx, packages/ui/src/execution/**
// 运行态 on a phone, once per phone width: the panel fills the screen, a tap on a card opens the run detail over the
// whole screen with the step settings shown but not changed, and the butler's answers are touch targets.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const tool = (page: Page) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行态', exact: true });
const pane = (page: Page) => page.getByRole('complementary', { name: '运行态', exact: true });
const catalogs = {
  pi: [{ id: 'glm-5.3', name: 'GLM 5.3', provider: 'zai', efforts: ['off', 'low', 'medium', 'high'] }],
  claude: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['low', 'medium', 'high'] }],
};

test.describe.configure({ timeout: 60_000 });

test('所有卡片宽度都是 180：手机卡片一样宽且不超出容器', async ({ page, request }) => {
  const butler = { rows: [{ cell: 'default', project: 'polyforge', state: 'running', generation: 1, pending: [] }], analyses: [] };
  expect((await request.post('/__fixture/reset', { data: { butler, settings: { cells: [], harnessCatalogs: catalogs } } })).ok()).toBe(true);
  const cards = [
    { key: 'wi:default:wi_take', wi: 'wi_take', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#474', status: 'queued', group: 'queued', waiting: 'taking', goal: '接手票' },
    { key: 'wi:default:wi_wait', wi: 'wi_wait', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#476', status: 'queued', group: 'queued', waiting: 'waiting', goal: '等空位票' },
    { key: 'wi:default:wi_run', wi: 'wi_run', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#473', status: 'running', group: 'running', step: 'review', goal: '运行票' },
  ];
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards, failures: [] } }));
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveCount(0);
  if (await tool(page).getAttribute('aria-expanded') !== 'true') await tool(page).click();
  const region = pane(page).getByRole('region', { name: '运行卡片' });
  await expect(region.getByRole('region', { name: '等你处理' })).toHaveCount(0);
  const queued = region.getByRole('region', { name: '排队中' });
  await expect(queued.getByRole('button', { name: /^polyforge#474/ })).toContainText('管家正在接手');
  await expect(queued.getByRole('button', { name: /^polyforge#476/ })).toContainText('排队中，等空位');
  const running = region.getByRole('region', { name: '运行中' });
  await expect(running.getByRole('button', { name: /^polyforge#473/ })).toContainText('运行中');
  const all = region.locator('.run-card');
  await expect(all).toHaveCount(3);
  const widths = await all.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().width));
  for (const width of widths) expect(width).toBeCloseTo(180, 1);
  expect(new Set(widths.map(width => Math.round(width))).size).toBe(1);
  const strip = (await running.locator('.run-strip').boundingBox())!;
  for (const width of widths) expect(width).toBeLessThanOrEqual(strip.width + 0.5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  const { width } = page.viewportSize()!;
  if (process.env.RUN_PANE_SHOTS && width === 390) await page.screenshot({ path: `${process.env.RUN_PANE_SHOTS}/phone-cards-180.png` });
});

test('the panel and the run detail fill the screen; step settings read only; answers are touch-size', async ({ page, request }, info) => {
  expect((await request.post('/__fixture/reset', { data: { butler: true, settings: { cells: [], harnessCatalogs: catalogs } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('4');
  await tool(page).click();
  const { width, height } = page.viewportSize()!;
  const box = (await pane(page).boundingBox())!;
  expect(box.x).toBeLessThanOrEqual(1);
  expect(box.width).toBeGreaterThanOrEqual(width - 1);
  const ask = pane(page).getByRole('article', { name: /pf ops pull 还是/ });
  await ask.scrollIntoViewIfNeeded();
  for (const button of await ask.getByRole('button').all()) {
    const target = (await button.boundingBox())!;
    expect(target.height).toBeGreaterThanOrEqual(44);
    expect(target.x + target.width).toBeLessThanOrEqual(width);
  }
  if (process.env.RUN_PANE_SHOTS && width === 390) await page.screenshot({ path: `${process.env.RUN_PANE_SHOTS}/phone-pane.png` });

  const cards = pane(page).getByRole('region', { name: '运行卡片' });
  const running = pane(page).getByRole('region', { name: '运行中' });
  const job = running.getByRole('button', { name: /^polyforge#473/ });
  await expect.soft(cards.getByRole('combobox', { name: '按项目筛选' })).toHaveCount(0, { timeout: 1500 });
  await expect.soft(pane(page).getByRole('button', { name: /^分析 polyforge#480/ }).locator('.work-status'))
    .toHaveCSS('white-space', 'nowrap', { timeout: 1500 });
  const title = job.locator('.run-card-title');
  await expect.soft(title).toHaveCSS('-webkit-line-clamp', '2');
  expect.soft(await title.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  const strip = running.locator('.run-strip');
  expect((await job.boundingBox())!.width).toBeLessThanOrEqual((await strip.boundingBox())!.width);
  const tabs = cards.getByRole('tablist', { name: '项目管家' });
  await expect(tabs).toBeVisible({ timeout: 1500 });
  const tabsBox = (await tabs.boundingBox())!;
  expect(tabsBox.x + tabsBox.width).toBeLessThanOrEqual(width);
  expect(tabsBox.y + tabsBox.height).toBeLessThanOrEqual((await strip.boundingBox())!.y);
  await tabs.getByRole('tab', { name: /^sandbox/ }).click();
  await expect(cards.getByRole('button', { name: /sandbox#88/ })).toBeVisible();
  await expect(job).toHaveCount(0);
  await expect(pane(page).getByRole('tabpanel', { name: 'sandbox 的管家' })).toBeVisible();
  await tabs.getByRole('tab', { name: /^polyforge/ }).click();
  await expect(cards.getByRole('button', { name: /sandbox#88/ })).toHaveCount(0);
  await expect(pane(page).getByRole('tabpanel', { name: 'polyforge 的管家' }).getByText('#437 已合入，已领取 #473')).toBeVisible();

  await job.click();
  const detail = page.getByRole('dialog', { name: '运行详情 polyforge#473' });
  await expect(detail).toBeVisible();
  const full = (await detail.boundingBox())!;
  // Over the whole panel, under the top bar as the panel is.
  expect(full.x).toBeLessThanOrEqual(0);
  expect(full.width).toBeGreaterThanOrEqual(width - 1);
  expect(Math.abs(full.y - box.y)).toBeLessThanOrEqual(1);
  expect(full.y + full.height).toBeGreaterThanOrEqual(height - 1);
  await expect(detail.getByRole('tablist', { name: '步骤', exact: true })).toBeVisible();
  const settings = detail.getByRole('region', { name: '步骤设置' });
  await expect(settings.getByRole('table')).toHaveCount(0);
  const review = settings.locator('[data-step="review"]');
  await expect(review).toContainText('Opus 5.5');
  const nextSummary = review.locator('summary', { hasText: '下次模型' });
  expect((await nextSummary.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await nextSummary.click();
  await expect(review.getByRole('button', { name: /选择|删除|添加/ })).toHaveCount(0);
  await expect(review).toContainText('思考 高');
  await expect(review).toContainText('另有 1 个备用');
  await expect(review.getByLabel('备用模型')).toContainText('GLM 5.3 · zai · 思考 中');
  await expect(review).toContainText('Opus 5.5 · Claude Code · 思考 高');
  const skip = review.getByRole('checkbox', { name: '跳过 审查' });
  await expect(skip).toBeDisabled();
  await expect(skip).toHaveAttribute('title', '此步骤不可跳过');
  const ticket = detail.getByRole('region', { name: '票管家', exact: true });
  const hostToggle = ticket.getByRole('button', { name: '系统通知', exact: true });
  expect((await hostToggle.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await hostToggle.click();
  const copy = ticket.locator('.session-host-input-body').getByRole('button', { name: '复制', exact: true });
  await expect(copy).toBeVisible();
  await expect(copy).toHaveCSS('opacity', '1');
  expect((await copy.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  if (process.env.RUN_PANE_SHOTS && width === 390) await page.screenshot({ path: `${process.env.RUN_PANE_SHOTS}/phone-detail.png` });
  else await page.screenshot({ path: info.outputPath('phone-detail.png') });
  await detail.getByRole('button', { name: '关闭运行详情' }).click();
  await expect(detail).toHaveCount(0);
  await expect(pane(page)).toBeVisible();
});

test('a run awaiting the owner jumps to the butler card and keeps the answer there', async ({ page, request }) => {
  const at = '2026-12-08T10:10:00Z';
  const butler = {
    rows: [
      { cell: 'default', project: 'polyforge', state: 'running', generation: 1, pending: [] },
      { cell: 'default', project: 'sandbox', state: 'running', generation: 2, pending: [
        { id: 'q3', at, slug: 'sandbox#88', step: 'verification', title: '发布前要跑冒烟测试吗？', body: '步骤在等人确认。',
          options: [{ id: 'yes', label: '跑一遍', recommended: true }, { id: 'no', label: '直接发布' }] },
      ] },
    ],
    cards: [
      { key: 'wi:default:wi_run88', wi: 'wi_run88', profile: 'default', workspace: '/fixture/work', project: 'sandbox',
        slug: 'sandbox#88', status: 'running', group: 'running', goal: '登录页修复', step: 'verification' },
    ],
    analyses: [],
    runs: {
      wi_run88: { hub: 'default', project: 'sandbox',
        run: { wi: 'wi_run88', step: 'verification', round: 1, session: 'step-review', status: 'needs_owner', awaiting: 'owner',
          lane: { project: 'sandbox', header: { format: 1, lane: 'develop', summary: '开发', steps: [{ id: 'verification', run: 'session' }] } } },
        ledger: [
          { seq: 1, at, change: { kind: 'run.opened', lane: { project: 'sandbox',
            header: { format: 1, lane: 'develop', summary: '开发', steps: [{ id: 'verification', run: 'session' }] } }, settings: {} } },
          { seq: 2, at, change: { kind: 'decision', action: 'park', why: '等待答复', evidence: ['ask.md'] } },
        ] },
    },
  };
  expect((await request.post('/__fixture/reset', { data: { butler, settings: { cells: [], harnessCatalogs: catalogs } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('1');
  await tool(page).click();
  const card = pane(page).getByRole('button', { name: /^sandbox#88/ });
  await card.click();
  const detail = page.getByRole('dialog', { name: '运行详情 sandbox#88' });
  const jump = detail.getByRole('button', { name: '待你确认 · 去管家处回答' });
  await expect(jump).toBeVisible();
  expect((await jump.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await jump.click();
  await expect(detail).toHaveCount(0);
  await expect(pane(page).getByRole('tab', { name: /^sandbox/ })).toHaveAttribute('aria-selected', 'true');
  const ask = pane(page).getByRole('tabpanel', { name: 'sandbox 的管家' }).getByRole('article', { name: /^待你确认：发布前要跑冒烟测试吗/ });
  await expect(ask).toBeVisible();
  await expect(ask).toBeFocused();
  const box = (await ask.boundingBox())!;
  const { width } = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
});

test('phone: 项目管家历次会话下拉打开旧会话只读，回到当前会话草稿还在', async ({ page, request }) => {
  const startedAt = Date.now();
  const sessions = [
    { generation: 2, sessionId: 'butler-polyforge', startedAt: new Date(startedAt - 90 * 60_000).toISOString(), harness: 'claude', model: 'claude-opus-5-5' },
    { generation: 1, sessionId: 'butler-polyforge-1', startedAt: new Date(startedAt - 180 * 60_000).toISOString(), harness: 'claude', model: 'claude-opus-5-5' },
  ];
  const butlerData = { rows: [{ cell: 'default', project: 'polyforge', state: 'running', sessionId: 'butler-polyforge',
    harness: 'claude', model: 'claude-opus-5-5', generation: 2, messages: ['当前管家会话'], sessions, pending: [] }], cards: [], analyses: [] };
  expect((await request.post('/__fixture/reset', { data: { butler: butlerData, settings: { cells: [], harnessCatalogs: catalogs } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await tool(page).click();
  const butler = pane(page).getByRole('tabpanel', { name: 'polyforge 的管家' });
  const picker = butler.getByRole('button', { name: /^历次会话：第 2 个会话$/ });
  await expect(picker).toBeVisible();
  const status = butler.locator('.butler-status');
  const [stateBox, pickerBox] = await Promise.all([
    status.locator('.butler-state').boundingBox(), picker.boundingBox(),
  ]);
  expect(Math.abs((stateBox!.y + stateBox!.height / 2) - (pickerBox!.y + pickerBox!.height / 2))).toBeLessThanOrEqual(2);
  await butler.locator('.butler-session textarea').fill('手机上没发出的字');
  await picker.click();
  await butler.getByRole('menu', { name: '历次会话' }).getByRole('menuitemradio').filter({ hasText: '第 1 个会话' }).click();
  await expect(butler.getByText('第 1 个会话 · 只读', { exact: true })).toBeVisible();
  await expect(butler.locator('.butler-session textarea')).toHaveCount(0);
  await expect(butler.getByText('第 1 个会话的记录')).toBeVisible();
  await expect(butler.getByText('开场：读手册，起盯事件脚本。')).toBeVisible();
  await expect(butler.getByRole('button', { name: '派发说明', exact: true })).toHaveCount(0);
  const back = butler.getByRole('button', { name: '回到当前会话' });
  expect((await back.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await back.click();
  await expect(butler.locator('.butler-session textarea')).toHaveValue('手机上没发出的字');
});
