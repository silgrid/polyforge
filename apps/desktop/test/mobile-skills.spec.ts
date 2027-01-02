// carries: packages/ui/src/session/skills/*, packages/ui/src/session/skills/page/*, packages/ui/src/kit/library/*, packages/ui/src/kit/SplitEditor.tsx, packages/ui/src/kit/split-editor.css, packages/ui/src/kit/ui/Dialog.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/pages/SessionNavigation.tsx, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { openPhoneApp } from './phone-fixture.ts';
import { shot } from './run-world.ts';
import { aiWrites, body, button, content, detail, editor, head, history, inUse, list, message, row, saveMenu, state, text, told, update, updated, version, world } from './skills-fixture.ts';

const fits = async (page: Page) => expect(await page.evaluate(() => [
  ...document.querySelectorAll('html, .agents-page, .agents-content, .split-editor, .split-editor > *, dialog, .desktop-dialog-body, .agents-changes, .agents-diff-table, .agents-diff-row, .agents-diff-cell'),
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
const side = (page: Page, name: string) => editor(page).getByRole('tab', { name });
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });

async function open(page: Page, skills = {}) {
  await openPhoneApp(page, { ...world, skills });
  await page.getByRole('button', { name: '会话导航', exact: true }).tap();
  await expect(rail(page)).toBeVisible();
  await shot(page, '手机-左侧栏');
  await rail(page).getByRole('button', { name: '技能', exact: true }).tap();
  await expect(rail(page)).toBeHidden();
  await expect(row(page, '聊票')).toBeVisible({ timeout: 30_000 });
}

async function editAndPutBack(page: Page) {
  await open(page, { ...updated, polyforge: { places: ['~/.claude/skills/polyforge'] } });
  await expect(detail(page)).toBeHidden();
  await fits(page);
  await shot(page, '手机-列表');

  await row(page, '用 Polyforge').tap();
  await expect(list(page)).toBeHidden();
  await expect(detail(page)).toContainText('要和主机的版本对得上');
  await expect(detail(page)).toContainText('Claude Code 正在使用你手动放置的版本');
  await expect(button(page, '编辑')).toHaveCount(0);
  await fits(page);
  await button(page, '返回列表').tap();

  await row(page, '写智能体').tap();
  await expect(update(page)).toBeVisible();
  await fits(page);
  await shot(page, '手机-官方有更新');
  await button(page, '查看改动').tap();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('写好再给用户看。');
  await expectStackedDiff(page, { contextLine: '用户说想让它做什么，你来写提示词。' });
  await fits(page);
  await dialog.getByRole('button', { name: '和我的对照' }).tap();
  await expectStackedDiff(page, { contextLine: '用户说想让它做什么，你来写提示词。', paired: true });
  await fits(page);
  await dialog.getByRole('button', { name: '继续用我的' }).tap();
  await expect(dialog).toHaveCount(0);

  const opened = page.waitForResponse('**/api/agent/new');
  await button(page, '编辑').tap();
  const { sessionId } = await (await opened).json() as { sessionId: string };
  await expect(message(page)).toBeInViewport({ ratio: 1 });
  await expect(content(page)).toHaveCount(0);
  await fits(page);
  await message(page).fill('加一条');
  await editor(page).getByRole('button', { name: '发送', exact: true }).tap();
  await expect(state(page)).toHaveText('AI 正在回复 · 回复后可编辑');
  await aiWrites(page, 'agent-authoring', '# 写智能体\n\n- 只说结论。');
  expect((await page.request.post('/__fixture/release', { data: { id: sessionId } })).ok()).toBe(true);
  await expect(state(page)).toHaveText('未保存');
  await side(page, '技能内容').tap();
  await expect(text(page)).toHaveValue('# 写智能体\n\n- 只说结论。');
  await text(page).fill('# 写智能体\n\n- 只说结论，再给下一步。');
  await fits(page);
  await shot(page, '手机-编辑');
  await head(page, '保存').tap();
  await expect(saveMenu(page)).toBeVisible();
  await fits(page);
  await saveMenu(page).getByRole('menuitem', { name: /^新版本/ }).tap();
  await told(page, '已保存，当前使用的是自定义 20261231.1。');
  await expect(body(page)).toContainText('只说结论，再给下一步。');
  await fits(page);

  await version(page, '自定义 20261231.1').getByRole('button', { name: '和官方对照' }).tap();
  await expect(dialog).toContainText('＋- 只说结论，再给下一步。');
  await expectStackedDiff(page, { paired: true });
  await fits(page);
  await dialog.getByRole('button', { name: '关闭' }).last().tap();
  await version(page, '官方').getByRole('button', { name: '用这个版本' }).tap();
  await inUse(page, '官方');
  await expect(history(page).getByRole('listitem')).toHaveCount(3);
}

test('on a phone a skill is changed with the AI and by hand, compared and put back', async ({ page }) => editAndPutBack(page));

test('the same at the usual width @phone-390-only', async ({ page }) => editAndPutBack(page));
