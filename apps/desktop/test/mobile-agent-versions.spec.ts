// carries: packages/ui/src/session/agents/*, packages/ui/src/session/agents/page/*, packages/ui/src/session/versions/*, packages/ui/src/kit/ui/Dialog.tsx, packages/ui/src/kit/desktop-surfaces.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { box, button, content, detail, editor, history, inUse, prepare, row, save, saveMenu, saved, stacked, told, updated, version, world } from './agents-fixture.ts';
import { openPhoneApp } from './phone-fixture.ts';
import { shot } from './run-world.ts';

const fits = async (page: Page) => expect(await page.evaluate(() => [...document.querySelectorAll('html, .agents-page, .agents-content, dialog, .desktop-dialog-body, .agents-changes')]
  .filter(element => element.scrollWidth > element.clientWidth).map(element => element.className))).toEqual([]);

async function open(page: Page, more: object) {
  await prepare(page);
  await openPhoneApp(page, { ...world, ...more });
  await page.reload();
  await expect(row(page, '代码审查')).toBeVisible({ timeout: 30_000 });
}

async function editAndPutBack(page: Page) {
  await open(page, updated);
  await expect(row(page, '代码审查')).toContainText('官方有更新');
  await shot(page, '手机-列表');
  await row(page, '代码审查').tap();
  await expect(detail(page).getByRole('region', { name: '官方有更新' })).toBeVisible();
  await fits(page);
  await shot(page, '手机-官方有更新');
  await button(page, '看改了什么').tap();
  const dialog = page.getByRole('dialog'), close = dialog.getByRole('button', { name: '关闭' }).last();
  await expect(dialog).toContainText('4. 没有问题就直接说没有，不要凑数。');
  await fits(page);
  await dialog.getByRole('button', { name: '继续用我的' }).tap();
  await expect(dialog).toHaveCount(0);

  await button(page, '编辑').tap();
  await editor(page).getByRole('tab', { name: '智能体内容' }).tap();
  await expect(content(page).getByText('内置的不能改名：别的智能体和技能按这个名字派它。')).toBeVisible();
  await box(page, '默认开场消息').fill('看一下当前分支。');
  await editor(page).getByRole('button', { name: '保存', exact: true }).tap();
  await expect(saveMenu(page)).toBeVisible();
  await fits(page);
  await saveMenu(page).getByRole('menuitem', { name: /^新版本/ }).tap();
  await told(page, '已保存，现在用的是本地 20261231.1。');
  await inUse(page, '本地 20261231.1');
  await stacked(page);
  await fits(page);

  await version(page, '本地 20261231.1').getByRole('button', { name: '和官方对照' }).tap();
  await expect(dialog).toContainText('最要紧的放最前面。');
  await expect(close).toBeInViewport({ ratio: 1 });
  await fits(page);
  await shot(page, '手机-对照');
  await close.tap();
  await version(page, '官方').getByRole('button', { name: '用这个版本' }).tap();
  await inUse(page, '官方');
  await expect(history(page).getByRole('listitem')).toHaveCount(3);
}

test('on a phone a built-in agent is edited, compared and put back, its versions above its settings', async ({ page }) => editAndPutBack(page));

test('the same at the usual width @phone-390-only', async ({ page }) => editAndPutBack(page));

test('an agent of one\'s own is compared with its present version, and a save asks when another came into use @phone-390-only', async ({ page }) => {
  await open(page, { agentVersions: { notes: { versions: saved(2) } } });
  await row(page, '整理发布说明').tap();
  await version(page, '20261224.1').getByRole('button', { name: '与当前对比' }).tap();
  await expect(page.getByRole('dialog')).toContainText('＋写成 2 组。');
  await fits(page);
  await page.getByRole('dialog').getByRole('button', { name: '关闭' }).last().tap();
  await button(page, '编辑').tap();
  const saveOver = async (version: string) => {
    await box(page, '提示词').fill('分三组写。');
    await page.request.post('/api/settings/agents', { data: { action: 'use', id: 'notes', version } });
    await save(page);
  };
  await editor(page).getByRole('tab', { name: '智能体内容' }).tap();
  await saveOver('20261224.1');
  const notice = editor(page).getByRole('region', { name: '在用的内容换过了' });
  for (const name of ['重新编辑', '存成新版本']) await expect(notice.getByRole('button', { name })).toBeInViewport({ ratio: 1 });
  await fits(page);
  await shot(page, '手机-换过了');
  await notice.getByRole('button', { name: '重新编辑' }).tap();
  await page.getByRole('dialog').getByRole('button', { name: '重新编辑' }).tap();
  await expect(notice).toHaveCount(0);
  await editor(page).getByRole('tab', { name: '智能体内容' }).tap();
  await expect(box(page, '提示词')).toHaveValue('写成 1 组。');
  await saveOver('20261224.2');
  await notice.getByRole('button', { name: '存成新版本' }).tap();
  await told(page, '已保存，现在用的是 20261231.1。');
  await inUse(page, '20261231.1');
});
