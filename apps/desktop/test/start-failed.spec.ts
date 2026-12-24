// carries: packages/ui/src/execution/PrepReady.tsx, packages/ui/src/workitem/WorkItemsView.tsx, packages/ui/src/workitem/work-items-view.css
// A ticket that was submitted and has not started, on the 工单 page: why, and 「重试」 where its start failed.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { openPane, queueCard, queueWorld, writes } from './run-world.ts';

const reason = '主机已暂停。到「设置 › 主机」恢复后再试。';
const row = { id: 'wi_fail', slug: 'polyforge#610', project: 'polyforge', profile: 'default', status: 'ready', displayStatus: 'start_failed',
  displayReason: reason, goal: '发版工具剩余四处', bundle_name: 'develop', updatedAt: '2026-12-23T10:00:00Z' };
/** Opens the failed ticket from its card; `set` changes what the host answers for it from then on. */
async function openFailed(page: Page) {
  let item = row;
  await page.route('**/api/polyforge/work-items**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/work-items')
    ? { pairs: [{ profile: 'default', project: 'polyforge' }], items: [item] } : { item: { ...item, content: '# 发版工具剩余四处' } } }));
  await openPane(page, queueWorld());
  await queueCard(page, 'polyforge#610').getByRole('button', { name: /^polyforge#610 / }).click();
  const detail = page.getByRole('region', { name: '工单详情', exact: true });
  await expect(detail.getByText('# 发版工具剩余四处').or(detail.getByRole('heading', { name: /#610/ })).first()).toBeVisible();
  return { detail, box: detail.getByRole('group', { name: '没跑起来' }), set: (more: Partial<typeof row>) => { item = { ...row, ...more }; } };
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

test.describe('手机', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('原因看得全，「重试」高 44', async ({ page }) => {
    const { box } = await openFailed(page);
    await expect(box.getByText(reason, { exact: true })).toBeVisible();
    expect((await box.getByRole('button', { name: '重试' }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    await box.scrollIntoViewIfNeeded();
    await shot(page, 'phone-start-failed');
  });
});
