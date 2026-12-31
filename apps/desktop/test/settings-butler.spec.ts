// carries: packages/ui/src/execution/SettingsButler.tsx, apps/desktop/src/renderer/settings/SettingsWorkstations.tsx, packages/ui/src/execution/butler-client.ts, apps/desktop/test/butler-fixture.mjs
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { outage } from './page-requests.ts';
import { goToSettings, projectEntry, settingsPage, settingsTab } from './settings-nav.ts';

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const cell = (id: string) => ({ id, name: id, state: 'serving', server: `https://${id}.example.test/`, limit: 0, effectiveLimit: 8,
  workspaces: [] });

async function open(page: Page, butler: Record<string, unknown> | true, extra: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: { ...extra, butler, settings: { cells: [cell('default')], canAddCells: true, canWriteCells: true } } })).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '此主机');
  await settingsTab(page, '运行').click();
  return settings(page).getByRole('region', { name: '超时与换会话', exact: true });
}

async function shot(page: Page, info: TestInfo, name: string) {
  await settings(page).screenshot({ path: info.outputPath(`${name}.png`) });
}

test.use({ viewport: { width: 1280, height: 900 } });
test.describe.configure({ timeout: 60_000 });

test('票管家换会话 writes to the host; a value out of range or refused says why', async ({ page }, info) => {
  const section = await open(page, true);
  await shot(page, info, 'settings-butlers');
  const threshold = section.getByRole('textbox', { name: '启动智能体换会话（tokens）', exact: true });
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
  await goToSettings(page, '连接');
  await settingsTab(page, '高级').click();
  await expect(settings(page).getByRole('textbox', { name: /换会话|交接阈值/ })).toHaveCount(0);
});

test('会话自动交接 is on with its two lines; switched off they still say when to advise, and 0 leaves one out', async ({ page }) => {
  const section = await open(page, true), auto = section.getByRole('switch', { name: '会话自动交接' });
  const messages = section.getByRole('textbox', { name: '消息条数' }), size = section.getByRole('textbox', { name: '记录文件大小（MB）' });
  await expect(auto).toBeChecked();
  await expect(messages).toHaveValue('1800');
  await expect(size).toHaveValue('300');
  await messages.fill('5');
  await messages.press('Enter');
  await expect(section.getByRole('alert')).toContainText('100000');
  await messages.fill('0');
  await messages.press('Enter');
  await expect(section.getByRole('alert')).toHaveCount(0);
  await auto.click();
  await expect(auto).not.toBeChecked();
  await expect(messages).toHaveValue('0');
  await expect(size).toHaveValue('300');
  await expect.poll(async () => (await (await page.request.get('/__fixture/butler')).json())).toEqual([{ settings: { messages: 0 } }, { settings: { auto: false } }]);
});

test('a failed read says why', async ({ page }) => {
  const section = await open(page, { refuse: '管家服务未启动。' });
  await expect(section.getByRole('alert')).toHaveText('管家服务未启动。');
});

test('手册断网时打开，恢复后自己接着读；主机拒绝的照旧写原因', async ({ page }) => {
  await open(page, true, { workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }],
    cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }] } });
  const butler = settingsPage(page).getByRole('region', { name: '项目共用', exact: true });
  const book = butler.getByRole('group', { name: '手册内容', exact: true });
  const openBook = async () => {
    await (await projectEntry(page, 'polyforge')).click();
    await settingsTab(page, '概况').click();
    await butler.getByRole('button', { name: '修改', exact: true }).click();
  };
  const link = await outage(page, url => url.pathname === '/api/butler/handbook');
  await link.during(openBook);
  await expect(book.getByRole('status').first()).toHaveText('正在读取手册…');
  await expect(book.getByRole('alert')).toHaveCount(0);
  link.restore();
  await expect(book.getByRole('textbox', { name: '项目手册', exact: true })).toHaveValue(/清理台账前先确认/, { timeout: 20_000 });

  await page.reload();
  await page.route('**/api/butler/handbook?*', route => route.fulfill({ status: 403, json: { error: '没有权限读取手册。' } }));
  await openBook();
  await expect(book.getByRole('alert')).toHaveText('无法读取手册：没有权限读取手册。');
});
