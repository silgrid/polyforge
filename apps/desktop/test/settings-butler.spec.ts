// carries: packages/ui/src/execution/SettingsButler.tsx, apps/desktop/src/renderer/settings/SettingsWorkstations.tsx, packages/ui/src/execution/butler-client.ts, apps/desktop/test/butler-fixture.mjs
// 设置 › 主机 › 此主机 › 运行 › 票管家换会话: the host's handover threshold of the ticket butlers, edited in place.
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { goToSettings, settingsTab } from './settings-nav.ts';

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
  await goToSettings(page, '此主机');
  await settingsTab(page, '运行').click();
  return settings(page).getByRole('region', { name: '超时与换会话', exact: true });
}

async function shot(page: Page, info: TestInfo, name: string) {
  const path = process.env.RUN_PANE_SHOTS ? `${process.env.RUN_PANE_SHOTS}/${name}.png` : info.outputPath(`${name}.png`);
  await settings(page).screenshot({ path });
}

test.use({ viewport: { width: 1280, height: 900 } });
test.describe.configure({ timeout: 60_000 });

test('票管家换会话 writes to the host; a value out of range or refused says why', async ({ page }, info) => {
  const section = await open(page, true);
  await shot(page, info, 'settings-butlers');
  const threshold = section.getByRole('textbox', { name: '票管家换会话（tokens）', exact: true });
  await expect(threshold).toHaveValue('600000');
  await threshold.fill('10');
  await threshold.press('Enter');
  await expect(section.getByRole('alert')).toHaveText('请输入 50000 到 2000000 之间的整数。');
  await page.route('**/api/butler/settings', route => route.fulfill({ status: 503, json: { error: '主机暂时写不了。' } }), { times: 1 });
  await threshold.fill('800000');
  await threshold.press('Enter');
  await expect(section.getByRole('alert')).toHaveText('主机暂时写不了。');
  await threshold.press('Enter');
  await expect(section.getByRole('alert')).toHaveCount(0);
  await expect(threshold).toHaveValue('800000');
  await expect.poll(async () => (await (await page.request.get('/__fixture/butler')).json())).toEqual([{ settings: { handoverThreshold: 800000 } }]);
  // The host's, so under no AIHub.
  await goToSettings(page, '连接');
  await settingsTab(page, '高级').click();
  await expect(settings(page).getByRole('textbox', { name: /换会话|交接阈值/ })).toHaveCount(0);
});

test('a failed read says why', async ({ page }) => {
  const section = await open(page, { refuse: '管家服务未启动。' });
  await expect(section.getByRole('alert')).toHaveText('管家服务未启动。');
});
