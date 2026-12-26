// carries: packages/ui/src/execution/PrepReady.tsx, packages/ui/src/workitem/WorkItemsView.tsx, packages/ui/src/workitem/work-items-view.css
// A ticket that was submitted and has not started, on the 工单 page: why, and 「重试」 where its start failed.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { button, expectFinger } from './finger-target.ts';
import { broadcast, openPane, queueCard, queueWorld, writes } from './run-world.ts';

const reason = '主机已暂停。到「设置 › 主机」恢复后再试。';
const row: Record<string, unknown> = { id: 'wi_fail', slug: 'polyforge#610', project: 'polyforge', profile: 'default', status: 'ready', displayStatus: 'start_failed',
  displayReason: reason, goal: '发版工具剩余四处', bundle_name: 'develop', updatedAt: '2026-12-23T10:00:00Z' };
/** Opens the ticket from its card, `first` what the host says of it; `set` changes that from then on. */
async function openFailed(page: Page, first: typeof row = {}) {
  let item = { ...row, ...first };
  await page.route('**/api/polyforge/work-items**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/work-items')
    ? { pairs: [{ profile: 'default', project: 'polyforge' }], items: [item] } : { item: { ...item, content: '# 发版工具剩余四处' } } }));
  await openPane(page, queueWorld());
  await queueCard(page, 'polyforge#610').getByRole('button', { name: /^polyforge#610 / }).click();
  const detail = page.getByRole('region', { name: '工单详情', exact: true });
  await expect(detail.getByText('# 发版工具剩余四处').or(detail.getByRole('heading', { name: /#610/ })).first()).toBeVisible();
  return { detail, box: detail.getByRole('group', { name: '没跑起来' }), set: (more: typeof row) => { item = { ...row, ...more }; } };
}
const shot = async (page: Page, name: string) => {
  if (process.env.START_FAILED_SHOTS) await page.screenshot({ path: `${process.env.START_FAILED_SHOTS}/${name}.png`, animations: 'disabled' });
};
test.use({ viewport: { width: 1440, height: 900 } });

test('没跑起来的票：工单页写原因，「重试」提交一次，排队时只写在等什么', async ({ page }) => {
  const { detail, box, set } = await openFailed(page);
  await expect(box.getByText(reason, { exact: true })).toBeVisible();
  await expect(box.getByRole('button')).toHaveText(['重试']);
  await shot(page, 'desktop-start-failed');
  set({ displayStatus: 'queued', displayReason: '前置票还没完成：polyforge#599' });
  await box.getByRole('button', { name: '重试' }).click();
  const line = detail.getByRole('group', { name: '排队中' });
  await expect(line.getByText('前置票还没完成：polyforge#599', { exact: true })).toBeVisible();
  await expect(line.getByRole('button')).toHaveCount(0);
  await expect(box).toHaveCount(0);
  await shot(page, 'desktop-queued');
  expect(await writes(page)).toEqual([{ prep: { wi: 'wi_fail', profile: 'default', workspace: '/fixture/work', action: 'submit' } }]);
});

test('就绪的票：被挡着或项目自动开跑时，工单页只写原因没有「开跑」；没被挡的才有', async ({ page }) => {
  const { detail, set } = await openFailed(page, { displayStatus: 'ready', displayReason: '等 polyforge#599 完成' });
  const held = detail.getByRole('group', { name: '还不能开跑' });
  await expect(held).toHaveText('已经就绪，现在还不能开跑等 polyforge#599 完成');
  await expect(held.getByRole('button')).toHaveCount(0);
  await shot(page, 'desktop-ready-held');
  set({ displayStatus: 'queued', displayReason: '轮到时自动开跑' });
  await broadcast(page);
  const line = detail.getByRole('group', { name: '排队中' });
  await expect(line).toHaveText('轮到时自动开跑');
  await expect(detail.getByRole('button', { name: '开跑', exact: true })).toHaveCount(0);
  set({ displayStatus: 'ready', displayReason: '正在读就绪队列' });
  await broadcast(page);
  await expect(held).toHaveText('已经就绪，现在还不能开跑正在读就绪队列');
  // The queue is read: the host tells the page, which reads the ticket again.
  set({ displayStatus: 'ready', displayReason: undefined });
  await broadcast(page);
  const free = detail.getByRole('group', { name: '还没开跑' });
  await expect(free).toContainText('已经就绪，还没开跑');
  // Refused because it is held after all: the page says why, and offers what cannot work no more.
  await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 409, json: { ok: false, outcome: 'refused', stage: 'after_ready', error: '只能在 mac 上跑' } }), { times: 1 });
  set({ displayStatus: 'ready', displayReason: '这张票只能在执行人的主力主机上跑' });
  await free.getByRole('button', { name: '开跑', exact: true }).click();
  await expect(held).toHaveText('已经就绪，现在还不能开跑这张票只能在执行人的主力主机上跑');
  await expect(page.getByText('polyforge#610 没有开跑：只能在 mac 上跑')).toBeVisible();
});

test('重试又被拒：换成新的原因，同一句只写一遍，不叫人点「开跑」', async ({ page }) => {
  const { box } = await openFailed(page);
  const next = '这台主机现在不接新票';
  await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 409, json: { ok: false, outcome: 'refused', stage: 'after_ready', error: next } }), { times: 1 });
  const retry = box.getByRole('button', { name: '重试' });
  await retry.click();
  await expect(box.getByText('没有跑起来，原因见下。')).toBeVisible();
  await expect(box.getByText(next, { exact: true }).filter({ visible: true })).toHaveCount(1);
  await expect(box.getByText(reason)).toHaveCount(0);
  await expect(box).not.toContainText('开跑');
  await expect(retry).toBeFocused();
});

test('重试后又没跑起来：主机一通知就换成新的原因，「重试」回来；没收到结果的话和旧的拒绝都不留', async ({ page }) => {
  const { detail, box, set } = await openFailed(page);
  const retry = box.getByRole('button', { name: '重试' });
  set({ displayStatus: 'queued', displayReason: undefined });
  await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 502, json: { error: '主机没有回应。' } }), { times: 1 });
  await retry.click();
  await expect(detail.locator('.work-status').first()).toHaveText('排队中');
  // The same reason once more: what was not known then is known now.
  set({});
  await broadcast(page);
  await expect(box.getByText(reason, { exact: true })).toBeVisible();
  await expect(box.getByRole('alert')).toHaveCount(0);
  await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 409, json: { ok: false, outcome: 'refused', stage: 'after_ready', error: '这台主机现在不接新票' } }), { times: 1 });
  await retry.click();
  await expect(box.getByRole('alert')).toBeVisible();
  set({ displayReason: '克隆仓库失败' });
  await broadcast(page);
  await expect(box.getByText('克隆仓库失败', { exact: true })).toBeVisible();
  await expect(box.getByRole('alert')).toHaveCount(0);
  await expect(retry).toBeEnabled();
});

test('票已经在跑：点「重试」被拒，不说「没有开跑」', async ({ page }) => {
  const { detail, box, set } = await openFailed(page);
  await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 409, json: { ok: false, outcome: 'refused', stage: 'before_ready', error: 'wi_fail is running, not ready' } }));
  set({ status: 'running', displayStatus: 'butler_starting', displayReason: undefined });
  await box.getByRole('button', { name: '重试' }).click();
  await expect(detail.locator('.work-status').first()).toHaveText('票管家启动中');
  await expect(box).toHaveCount(0);
  // A toast goes by itself: seen at all is wrong.
  expect(await page.getByText('没有开跑').waitFor({ timeout: 1500 }).then(() => true, () => false)).toBe(false);
});

test('开跑失败后又等你确认的票：照常显示说明和「确认并开跑」', async ({ page }) => {
  const { detail, box } = await openFailed(page, { status: 'needs_owner', approval: true, brief: { what: '收编升级说明', why: '散在四处', after: '只剩一处' } });
  const confirm = detail.getByRole('group', { name: '等你确认' });
  await expect(confirm).toContainText('收编升级说明');
  await expect(confirm).toContainText('也表示你同意做这件事');
  await expect(confirm.getByRole('button', { name: '确认并开跑' })).toBeVisible();
  await expect(box).toHaveCount(0);
});

test.describe('手机', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('就绪而被挡着的票：原因看得全，没有「开跑」', async ({ page }) => {
    const { detail } = await openFailed(page, { displayStatus: 'ready', displayReason: `等 ${Array.from({ length: 12 }, (_, n) => `polyforge#${600 + n}`).join('、')} 完成` });
    const held = detail.getByRole('group', { name: '还不能开跑' });
    await expect(held).toContainText('polyforge#611 完成');
    await expect(detail.getByRole('button', { name: '开跑', exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    await held.scrollIntoViewIfNeeded();
    await shot(page, 'phone-ready-held');
  });
  test('原因看得全，「重试」高 32、能点到 44', async ({ page }) => {
    const { box } = await openFailed(page);
    await expect(box.getByText(reason, { exact: true })).toBeVisible();
    await expectFinger(box.getByRole('button', { name: '重试' }), button);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    await box.scrollIntoViewIfNeeded();
    await shot(page, 'phone-start-failed');
  });
});
