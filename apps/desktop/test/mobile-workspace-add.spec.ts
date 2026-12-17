// carries: packages/ui/src/workspace/WorkspaceAdd.tsx, packages/ui/src/workspace/workspace-add-copy.ts, packages/ui/src/workspace/workspace-add.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/SessionNavigation.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { fromDrawer, openPhoneApp } from './phone-fixture.ts';
test.describe.configure({ timeout: 90_000 });
const dialog = (page: Page) => page.getByRole('dialog', { name: '添加工作空间', exact: true });
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const dirRow = (page: Page, name: string) => dialog(page).getByRole('option').filter({ has: page.locator('.workspace-add-dir-name', { hasText: new RegExp(`^${escape(name)}$`) }) });
const heightOf = async (locator: Locator) => { await expect(locator).toBeVisible(); return (await locator.boundingBox())!.height; };
test('a phone opens the picker from the drawer, taps 44px tree actions and creates and fixes a workspace', async ({ page }) => {
  await openPhoneApp(page); await fromDrawer(page, '添加工作空间');
  const picker = dialog(page); await expect(picker.getByLabel('目录路径')).toHaveValue('/fixture');
  const go = picker.getByRole('button', { name: '转到', exact: true }), footer = picker.locator('.desktop-dialog-footer');
  for (const target of [picker.getByLabel('目录路径'), go, dirRow(page, '.'), dirRow(page, '..'), dirRow(page, 'alpha'),
    footer.getByRole('button', { name: '取消', exact: true })]) expect(await heightOf(target)).toBeGreaterThanOrEqual(44);
  const dotActions = dirRow(page, '.').getByRole('button');
  await expect(dotActions).toHaveCount(4);
  for (let index = 0; index < 4; index++) {
    const box = (await dotActions.nth(index).boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44); expect(box.width).toBeGreaterThanOrEqual(44);
  }
  await expect(dirRow(page, '..').getByRole('button')).toHaveCount(0);
  const dialogBox = (await picker.boundingBox())!, listBox = (await picker.getByRole('listbox', { name: '目录' }).boundingBox())!;
  expect(listBox.width).toBeGreaterThanOrEqual(dialogBox.width - 4); expect(listBox.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(['auto', 'scroll']).toContain(await picker.locator('.desktop-dialog-body').evaluate(element => getComputedStyle(element).overflowY));
  await dirRow(page, 'beta').locator('.workspace-add-dir-name').tap(); await expect(picker.getByLabel('目录路径')).toHaveValue('/fixture/beta');
  await dirRow(page, '..').tap(); await expect(picker.getByLabel('目录路径')).toHaveValue('/fixture');
  await dirRow(page, '.').getByRole('button', { name: '新增', exact: true }).tap();
  const createForm = picker.locator('.workspace-add-create'), createInput = createForm.getByLabel('新文件夹名称'), create = createForm.getByRole('button', { name: '新建', exact: true });
  for (const target of [createInput, create, createForm.getByRole('button', { name: '取消', exact: true })]) expect(await heightOf(target)).toBeGreaterThanOrEqual(44);
  await createInput.fill('phone-ws'); await create.click();
  await expect(picker.getByLabel('目录路径')).toHaveValue('/fixture');
  await expect(dirRow(page, 'phone-ws')).toBeVisible();
  const sent = page.waitForRequest(request => new URL(request.url()).pathname === '/api/workspaces/register');
  await dirRow(page, 'phone-ws').getByRole('button', { name: '固定', exact: true }).tap();
  expect((await sent).postDataJSON()).toEqual({ path: '/fixture/phone-ws' }); await expect(picker.getByRole('status')).toContainText('已登记工作空间 phone-ws');
  await picker.getByRole('button', { name: '完成', exact: true }).tap(); await expect(picker).toHaveCount(0);
});
