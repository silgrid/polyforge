// carries: packages/ui/src/session/agents/*, packages/ui/src/session/agents/page/*, packages/ui/src/kit/library/*, packages/ui/src/kit/ui/Dialog.tsx, packages/ui/src/kit/desktop-surfaces.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { box, button, content, detail, editor, history, inUse, prepare, row, save, saveMenu, saved, stacked, told, updated, version, world } from './agents-fixture.ts';
import { openPhoneApp } from './phone-fixture.ts';
import { shot } from './run-world.ts';

const fits = async (page: Page) => expect(await page.evaluate(() => [
  ...document.querySelectorAll('html, .agents-page, .agents-content, dialog, .desktop-dialog-body, .agents-changes, .agents-diff-table, .agents-diff-row, .agents-diff-cell'),
].filter(element => element.scrollWidth > element.clientWidth).map(element => element.className))).toEqual([]);

async function expectStackedDiff(page: Page, options: { contextLine?: string; paired?: boolean } = {}) {
  const dialog = page.getByRole('dialog');
  const empties = dialog.locator('[data-empty]');
  for (let i = 0; i < await empties.count(); i++) await expect(empties.nth(i)).toBeHidden();
  const dups = dialog.locator('[data-context-dup]');
  for (let i = 0; i < await dups.count(); i++) await expect(dups.nth(i)).toBeHidden();
  if (options.contextLine) {
    const visible = await dialog.locator('.agents-diff-cell').evaluateAll(
      (cells, expected) => cells.filter(el => el.checkVisibility() && el.textContent?.includes(expected)).length,
      options.contextLine,
    );
    expect(visible).toBe(1);
  }
  const paired = dialog.locator('.agents-diff-row').filter({
    has: page.locator('[data-side="before"][data-change="remove"]'),
  }).filter({
    has: page.locator('[data-side="after"][data-change="add"]'),
  });
  if (options.paired) expect(await paired.count()).toBeGreaterThan(0);
  if (await paired.count() > 0) {
    const first = paired.first();
    const removeBox = await first.locator('[data-side="before"][data-change="remove"]').boundingBox();
    const addBox = await first.locator('[data-side="after"][data-change="add"]').boundingBox();
    expect(removeBox).not.toBeNull();
    expect(addBox).not.toBeNull();
    expect(addBox!.y).toBeGreaterThanOrEqual(removeBox!.y + removeBox!.height - 1);
  }
  const colors = await page.evaluate(() => {
    const probe = document.createElement('div');
    document.body.append(probe);
    const resolve = (bg: string, color: string) => {
      probe.style.backgroundColor = `var(${bg})`;
      probe.style.color = `var(${color})`;
      const style = getComputedStyle(probe);
      return { bg: style.backgroundColor, color: style.color };
    };
    const red = resolve('--red-bg', '--red');
    const green = resolve('--green-bg', '--green');
    probe.remove();
    const rem = document.querySelector('dialog .agents-diff-cell[data-change="remove"]');
    const add = document.querySelector('dialog .agents-diff-cell[data-change="add"]');
    return {
      remOk: !rem || (getComputedStyle(rem).backgroundColor === red.bg && getComputedStyle(rem).color === red.color),
      addOk: !add || (getComputedStyle(add).backgroundColor === green.bg && getComputedStyle(add).color === green.color),
    };
  });
  expect(colors).toEqual({ remOk: true, addOk: true });
}

async function open(page: Page, more: object) {
  await prepare(page);
  await openPhoneApp(page, { ...world, ...more });
  await page.reload();
  await expect(row(page, '联络员')).toBeVisible({ timeout: 30_000 });
}

async function editAndPutBack(page: Page) {
  await open(page, updated);
  await expect(row(page, '联络员')).toContainText('有更新');
  await shot(page, '手机-列表');
  await row(page, '联络员').tap();
  await expect(detail(page).getByRole('region', { name: '官方有更新' })).toBeVisible();
  await fits(page);
  await shot(page, '手机-官方有更新');
  await button(page, '查看改动').tap();
  const dialog = page.getByRole('dialog'), close = dialog.getByRole('button', { name: '关闭' }).last();
  await expect(dialog).toContainText('- 没有合适的，留给用户。');
  await expect(dialog.locator('[data-empty]')).toHaveCount(1);
  await expectStackedDiff(page, { contextLine: '- 只有一个明显合适的，就转给它。' });
  await fits(page);
  await dialog.getByRole('button', { name: '和我的对照' }).tap();
  await expectStackedDiff(page, { contextLine: '- 看清信要什么、说的是哪个项目。', paired: true });
  await fits(page);
  await dialog.getByRole('button', { name: '继续用我的' }).tap();
  await expect(dialog).toHaveCount(0);

  await button(page, '编辑').tap();
  await editor(page).getByRole('tab', { name: '智能体内容' }).tap();
  await expect(content(page).getByText('全主机只有这一个联络员，不能改名。')).toBeVisible();
  await box(page, '说明').fill('收信并转给合适的会话');
  await editor(page).getByRole('button', { name: '保存', exact: true }).tap();
  await expect(saveMenu(page)).toBeVisible();
  await fits(page);
  await saveMenu(page).getByRole('menuitem', { name: /^新版本/ }).tap();
  await told(page, '已保存，当前使用的是自定义 20261231.1。');
  await inUse(page, '自定义 20261231.1');
  await fits(page);

  await version(page, '自定义 20261231.1').getByRole('button', { name: '和官方对照' }).tap();
  await expect(dialog).toContainText('先说转给了谁。');
  await expect(close).toBeInViewport({ ratio: 1 });
  await expectStackedDiff(page, { contextLine: '- 看清信要什么、说的是哪个项目。', paired: true });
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
  await expectStackedDiff(page, { paired: true });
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
  const notice = editor(page).getByRole('region', { name: '当前使用的版本已更新' });
  for (const name of ['重新编辑', '保存为新版本']) await expect(notice.getByRole('button', { name })).toBeInViewport({ ratio: 1 });
  await fits(page);
  await shot(page, '手机-换过了');
  await notice.getByRole('button', { name: '重新编辑' }).tap();
  await page.getByRole('dialog').getByRole('button', { name: '重新编辑' }).tap();
  await expect(notice).toHaveCount(0);
  await editor(page).getByRole('tab', { name: '智能体内容' }).tap();
  await expect(box(page, '提示词')).toHaveValue('写成 1 组。');
  await saveOver('20261224.2');
  await notice.getByRole('button', { name: '保存为新版本' }).tap();
  await told(page, '已保存，当前使用的是 20261231.1。');
  await inUse(page, '20261231.1');
});
