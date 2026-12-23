// carries: packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/RunFlyout.tsx, packages/ui/src/workspace/StepSettings.tsx, packages/ui/src/execution/run-pane.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css, apps/desktop/test/butler-fixture.mjs, packages/ui/src/workitem/WorkItemParts.tsx, packages/ui/src/execution/**
// 运行态 on a phone, once per phone width: the panel fills the screen, a tap on a card opens the run detail over the
// whole screen with the step settings shown but not changed.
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
  const butler = { rows: [{ cell: 'default', project: 'polyforge', pending: [] }], analyses: [] };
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

test('the panel and the run detail fill the screen; step settings read only', async ({ page, request }, info) => {
  expect((await request.post('/__fixture/reset', { data: { butler: true, settings: { cells: [], harnessCatalogs: catalogs } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('3');
  await tool(page).click();
  const { width, height } = page.viewportSize()!;
  const box = (await pane(page).boundingBox())!;
  expect(box.x).toBeLessThanOrEqual(1);
  expect(box.width).toBeGreaterThanOrEqual(width - 1);
  if (process.env.RUN_PANE_SHOTS && width === 390) await page.screenshot({ path: `${process.env.RUN_PANE_SHOTS}/phone-pane.png` });

  const cards = pane(page).getByRole('region', { name: '运行卡片' });
  const running = pane(page).getByRole('region', { name: '运行中' });
  const job = running.getByRole('button', { name: /^polyforge#473/ });
  await expect.soft(cards.getByRole('combobox', { name: '按项目筛选' })).toHaveCount(0, { timeout: 1500 });
  await expect.soft(pane(page).getByRole('button', { name: /^polyforge#480/ }).locator('.work-status'))
    .toHaveCSS('white-space', 'nowrap', { timeout: 1500 });
  const title = job.locator('.run-card-title');
  await expect.soft(title).toHaveCSS('-webkit-line-clamp', '2');
  expect.soft(await title.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  const strip = running.locator('.run-strip');
  expect((await job.boundingBox())!.width).toBeLessThanOrEqual((await strip.boundingBox())!.width);
  const tabs = cards.getByRole('group', { name: '按项目筛选' });
  await expect(tabs).toBeVisible({ timeout: 1500 });
  const tabsBox = (await tabs.boundingBox())!;
  expect(tabsBox.x + tabsBox.width).toBeLessThanOrEqual(width);
  expect(tabsBox.y + tabsBox.height).toBeLessThanOrEqual((await strip.boundingBox())!.y);
  await tabs.getByRole('button', { name: /^sandbox/ }).click();
  await expect(cards.getByRole('button', { name: /sandbox#88/ })).toBeVisible();
  await expect(job).toHaveCount(0);
  await tabs.getByRole('button', { name: /^polyforge/ }).click();
  await expect(cards.getByRole('button', { name: /sandbox#88/ })).toHaveCount(0);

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
