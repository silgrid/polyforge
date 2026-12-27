// carries: packages/ui/src/execution/**, apps/desktop/test/run-world.ts, apps/desktop/test/butler-fixture.mjs
// A step or ticket butler whose allowance is used up: who waits and until when on the card, in the step row, the step's
// flyout and the work page, on a desktop and on a phone, and nothing of it once it goes on.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { broadcast, cardOf, conversation, openPane, pane, routeHistory, stepCell, stepFlyout, tool, world } from './run-world.ts';

const local = (time: string) => new Date(time).toISOString();
const goOn = '订阅额度恢复了，从停下的地方接着做；已经做完的不要重做。';
const resets = local('2026-12-23T16:05:00');
const hour = 3_600_000;
type Quota = Record<string, { until?: string; heldMs: number }>;

const shot = async (page: Page, name: string) => {
  const dir = process.env.QUOTA_SHOTS;
  if (dir) await page.screenshot({ path: `${dir}/${name}-${page.viewportSize()!.width}.png`, animations: 'disabled' });
};
const noAdvice = async (page: Page) => {
  await expect(page.locator('body')).not.toContainText(/换.{0,3}账号|切换账号/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
};

/** Build began at 06:00 and is refused; the page is read at 14:20. */
async function open(page: Page, card: { step: string; until: string }, quota: Quota) {
  await page.clock.setFixedTime('2026-12-23T14:20:00');
  const state = world({ wi: 'wi_a', slug: 'polyforge#500', goal: '登录页修复：输错密码后光标留在输入框里', card: { quota: card } });
  const found = state.runs.wi_a!;
  const run = { run: { ...found.run, awaiting: 'session' }, members: { agents: {}, butler: '', woken: {}, quota }, ledger: [
    { seq: 1, at: local('2026-12-23T05:59:00'), change: { kind: 'run.opened', lane: found.run.lane, settings: {} } as object },
    { seq: 2, at: local('2026-12-23T06:00:00'), change: { kind: 'step.started', step: 'build', session: 'step-build', model: 'claude:claude-opus-5-5:high' } }] };
  let cards = state.cards;
  await page.route('**/api/polyforge/runs/wi_a?*', route => route.fulfill({ json: run }));
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards, failures: [] } }));
  const row = { id: 'wi_a', slug: 'polyforge#500', project: 'polyforge', profile: 'default', status: 'running', goal: '登录页修复', bundle_name: 'develop', updatedAt: local('2026-12-23T14:00:00') };
  await page.route('**/api/polyforge/work-items**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/work-items')
    ? { pairs: [{ profile: 'default', project: 'polyforge' }], items: [row] } : { item: { ...row, content: '# 工单\n\n正文。' } } }));
  const history = [{ role: 'user', text: '构建这张票。' }, { role: 'assistant', text: '登录表单改好了，正在补测试。' }];
  await routeHistory(page, 'step-build', history);
  await openPane(page, state);
  const recover = async () => {
    cards = world({ wi: 'wi_a', slug: 'polyforge#500', goal: '登录页修复：输错密码后光标留在输入框里' }).cards;
    run.members.quota = Object.fromEntries(Object.entries(quota).map(([step, { heldMs }]) => [step, { heldMs }]));
    await routeHistory(page, 'step-build', [...history, { role: 'user', text: goOn }, { role: 'assistant', text: '接着补测试，表单不再动。' }]);
    await broadcast(page);
  };
  const finish = async () => {
    run.members.quota = {};
    run.ledger.push({ seq: 3, at: local('2026-12-23T14:31:00'), change: { kind: 'step.handed_off', session: 'step-build' } });
    await broadcast(page);
  };
  return { recover, finish };
}

async function openWorkPage(page: Page, phone: boolean) {
  if (await tool(page).getAttribute('aria-expanded') === 'true') await tool(page).click();
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('button', { name: '工单入口', exact: true }).click();
  await page.getByRole('region', { name: '工单列表', exact: true }).getByRole('button', { name: /#500/ }).click();
  const detail = page.getByRole('region', { name: '执行步骤', exact: true });
  await expect(detail.getByRole('tablist', { name: '步骤', exact: true })).toBeVisible();
  return detail;
}

for (const { device, phone, use } of [
  { device: 'desktop', phone: false, use: { viewport: { width: 1440, height: 900 } } },
  { device: 'phone', phone: true, use: { viewport: { width: 412, height: 915 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true } },
]) test.describe(device, () => {
  test.use(use);
  test.describe.configure({ timeout: 90_000 });

  test('a step that waits for its allowance says so and until when, counts no waiting, and goes back to running', async ({ page }) => {
    // Refused at 06:20, so 20 minutes were worked of its 60.
    const { recover, finish } = await open(page, { step: 'build', until: resets }, { build: { until: resets, heldMs: 8 * hour } });
    const card = cardOf(page, 'polyforge#500'), line = card.locator('small');
    await expect(pane(page).getByRole('region', { name: '运行中', exact: true })).toContainText('polyforge#500');
    await expect(line).toHaveText('构建在等额度，预计 16:05 恢复');
    expect(await line.evaluate(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)).toBe(true);
    await noAdvice(page);
    await shot(page, '1-card-step');

    await card.click();
    const build = stepCell(page, '构建'), box = stepFlyout(page), facts = box.locator('.step-flyout-facts');
    await expect(build.locator('small')).toHaveText('等额度');
    await expect(build).toHaveAccessibleName('构建，等额度，看这一步的会话');
    await shot(page, '2-step-row');
    await build.click();
    await expect(box.locator('.step-flyout-state')).toHaveText('等额度');
    await expect(facts).toHaveText('预计 16:05 恢复后自动继续 · 用时 20 分钟 · 06:00 开始 · 最多 60 分钟');
    // The page stands open, unread, for another hour: no more was worked.
    await page.clock.setFixedTime('2026-12-23T15:20:00');
    await page.waitForTimeout(1_500);
    await expect(facts).toContainText('用时 20 分钟');
    await noAdvice(page);
    await shot(page, '3-step-flyout');
    await box.getByRole('button', { name: '关闭步骤浮框' }).click();

    await page.clock.setFixedTime('2026-12-23T14:20:00');
    const detail = await openWorkPage(page, phone), tab = detail.getByRole('tab', { name: '构建 等额度', exact: true });
    await expect(tab).toContainText('等额度');
    const now = detail.locator('.run-step-time');
    await expect(now.locator('p')).toHaveText('等额度预计 16:05 恢复后自动继续 · 最多 1 小时 0 分 0 秒');
    await expect(detail).not.toContainText('已超时');
    await expect(detail.getByRole('button', { name: '正在运行的步骤 构建' })).toContainText('构建在等额度');
    await noAdvice(page);
    await shot(page, '4-work-page-step-card');

    await page.clock.setFixedTime('2026-12-23T14:30:00');
    await recover();
    await expect(detail.getByRole('tab', { name: '构建 运行中', exact: true })).toBeVisible();
    await expect(detail).not.toContainText('等额度');
    await expect(now).toContainText('30 分 0 秒');
    await expect(detail).not.toContainText('已超时');
    await shot(page, '5-work-page-running');
    await tool(page).click();
    await expect(pane(page)).not.toContainText('等额度');
    if (!await conversation(page).isVisible()) await cardOf(page, 'polyforge#500').click();
    await expect(build.locator('small')).toHaveText('30 分钟');
    await build.click();
    await expect(box.locator('.step-flyout-state')).toHaveText('运行中');
    await expect(facts).toHaveText('用时 30 分钟 · 06:00 开始 · 最多 60 分钟');
    await expect(box).toContainText(goOn);
    await noAdvice(page);
    await shot(page, '6-running-again');
    await box.getByRole('button', { name: '关闭步骤浮框' }).click();

    // Its ledger has no waits: a step that kept to its limit is not called over it for them.
    await finish();
    await tool(page).click();
    await detail.getByRole('tab', { name: '构建 完成', exact: true }).click();
    await expect(now).toContainText('8 小时 31 分');
    await expect(detail).not.toContainText('已超时');
  });

  test('a ticket butler that waits is named on the card, with the date when it is another day', async ({ page }) => {
    const until = local('2026-12-24T09:30:00');
    const { recover } = await open(page, { step: 'butler', until }, { butler: { until, heldMs: 0 } });
    const card = cardOf(page, 'polyforge#500'), line = card.locator('small');
    await expect(line).toHaveText('票管家在等额度，预计 12-24 09:30 恢复');
    expect(await line.evaluate(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)).toBe(true);
    await noAdvice(page);
    await shot(page, '7-card-butler');
    await recover();
    await expect(line).toHaveText('构建');
    await expect(pane(page)).not.toContainText('等额度');
    await shot(page, '8-card-running');
  });
});
