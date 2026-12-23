// carries: packages/ui/src/execution/SettingsButler.tsx, packages/ui/src/hub/SettingsPolyforge.tsx, packages/ui/src/hub/settings-aihub.css, packages/ui/src/execution/butler-client.ts, apps/desktop/test/butler-fixture.mjs
// 设置 › AIHub › 自动运行: a status row per project of the AIHub shown (no switch: the host runs a butler for each mapped
// project), a restart per row, and the host's handover threshold edited in place.
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { goToSettings } from './settings-nav.ts';

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const cell = (id: string) => ({ id, name: id, state: 'serving', server: `https://${id}.example.test/`, limit: 0, effectiveLimit: 8,
  workspaces: [] });

async function open(page: Page, butler: Record<string, unknown> | true) {
  expect((await page.request.post('/__fixture/reset', { data: { butler, settings: { cells: [cell('default')], canAddCells: true, canWriteCells: true } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '连接');
  return settings(page).getByRole('region', { name: '自动运行' });
}

async function shot(page: Page, info: TestInfo, name: string) {
  const path = process.env.RUN_PANE_SHOTS ? `${process.env.RUN_PANE_SHOTS}/${name}.png` : info.outputPath(`${name}.png`);
  await settings(page).screenshot({ path });
}

test.use({ viewport: { width: 1280, height: 900 } });
test.describe.configure({ timeout: 60_000 });

test('a row per project with its state, model, context and last handover; restart and the threshold write to the host', async ({ page }, info) => {
  const section = await open(page, true);
  const rows = section.locator('.pf-set-row').filter({ has: page.locator('.pf-butler-line') });
  await expect(rows).toHaveCount(2);
  const polyforge = rows.filter({ hasText: 'polyforge' });
  await expect(polyforge).toContainText('● 在跑');
  await expect(polyforge).toContainText('claude · claude-opus-5-5 · 上下文 312k / 600k · 最近交接');
  await expect(polyforge).toContainText('待你确认 2 件');
  const sandbox = rows.filter({ hasText: 'sandbox' });
  await expect(sandbox).toContainText('● 没有可用模型：项目的模型链里没有可用的模型');
  await section.scrollIntoViewIfNeeded();
  await shot(page, info, 'settings-butlers');
  await sandbox.getByRole('button', { name: '重启', exact: true }).click();
  await expect(sandbox).toContainText('● 启动中');
  const threshold = section.getByRole('textbox', { name: '交接阈值' });
  const helpId = await section.getByRole('button', { name: '说明：上下文约到这个值（tokens）时，管家交接给新会话。', exact: true }).getAttribute('aria-controls');
  expect(helpId).toBeTruthy();
  expect((await threshold.getAttribute('aria-describedby'))?.split(' ')).toContain(helpId);
  await expect(threshold).toHaveValue('600000');
  await threshold.fill('10');
  await threshold.press('Enter');
  await expect(section.getByRole('alert')).toHaveText('请输入 50000 到 2000000 之间的整数。');
  await threshold.fill('800000');
  await threshold.press('Enter');
  await expect(threshold).toHaveValue('800000');
  await expect.poll(async () => (await (await page.request.get('/__fixture/butler')).json())).toEqual([
    { action: 'restart', cell: 'default', project: 'sandbox' }, { settings: { handoverThreshold: 800000 } }]);
});

test('an AIHub whose projects the host maps none of says so', async ({ page }) => {
  const section = await open(page, { rows: [] });
  await expect(section.getByText('没有映射的项目')).toBeVisible();
});

test('a failed read says why', async ({ page }) => {
  const section = await open(page, { refuse: '管家服务未启动。' });
  await expect(section.getByRole('alert')).toHaveText('无法读取管家：管家服务未启动。');
});

test('a project whose name has capitals, dots or underscores keeps its row, as the host allows such names', async ({ page }) => {
  const section = await open(page, { rows: [{ cell: 'default', project: 'Shop_v2.web', state: 'running', generation: 1, pending: [] }] });
  const row = section.locator('.pf-set-row').filter({ has: page.locator('.pf-butler-line') });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Shop_v2.web');
});
