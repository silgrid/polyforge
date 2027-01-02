// carries: packages/ui/src/session/skills/*, packages/ui/src/session/skills/page/*, packages/ui/src/kit/library/*, packages/ui/src/kit/SplitEditor.tsx, packages/ui/src/kit/split-editor.css, packages/ui/src/kit/ui/Dialog.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/pages/SessionNavigation.tsx, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { openPhoneApp } from './phone-fixture.ts';
import { shot } from './run-world.ts';
import { aiWrites, body, button, content, detail, editor, head, history, inUse, list, message, row, saveMenu, state, text, told, update, updated, version, world } from './skills-fixture.ts';
import { diffOverflowSelectors, expectStackedDiff } from './text-diff-assertions.ts';

const fits = async (page: Page) => expect(await page.evaluate(extra => [
  ...document.querySelectorAll(`html, .agents-page, .agents-content, .split-editor, .split-editor > *, dialog, .desktop-dialog-body, ${extra}`),
].filter(element => element.scrollWidth > element.clientWidth).map(element => element.className), diffOverflowSelectors)).toEqual([]);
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
  await expectStackedDiff(page, { contextLine: '- 先问清用途和权限。' });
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

test('updates unsaved list and AI editing tags on a phone without squeezing the name @phone-390-only', async ({ page }) => {
  await open(page);
  await expect.poll(async () => {
    const streams = await (await page.request.get('/__fixture/streams')).json() as Record<string, { topics?: string[] }>[];
    return streams.some(stream => Object.values(stream).some(({ topics }) => topics?.includes('library/skill')));
  }, { timeout: 5_000 }).toBe(true);

  const initialSkills = (await (await page.request.get('/api/settings/skills')).json()).skills as { id: string; text: string }[];
  const originalText = initialSkills.find(item => item.id === 'ticket-talk')!.text;

  expect((await page.request.post('/__fixture/skill-draft', {
    data: { id: 'ticket-talk', create: true, editing: 'running' },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/skill', kind: 'copy.changed' },
  })).ok()).toBe(true);

  const savedWrap = list(page).locator('.library-row-wrap', { has: page.getByRole('button', { name: /^聊票/ }) });
  const runningTag = savedWrap.getByRole('button', { name: 'AI 正在编辑', exact: true });
  await expect(runningTag).toBeVisible();
  await fits(page);
  await shot(page, '手机-技能-AI正在编辑');
  const [nameBox, rowBox, tagBox] = await Promise.all([
    row(page, '聊票').locator('strong').boundingBox(),
    row(page, '聊票').boundingBox(),
    runningTag.boundingBox(),
  ]);
  expect(nameBox!.width).toBeGreaterThanOrEqual(28);
  expect(tagBox!.x >= rowBox!.x + rowBox!.width - 1 || tagBox!.y >= rowBox!.y + rowBox!.height - 1).toBe(true);
  expect(tagBox!.x + tagBox!.width).toBeLessThanOrEqual(390);

  expect((await page.request.post('/__fixture/skill-draft', {
    data: { id: 'ticket-talk', editing: 'awaiting' },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/skill', kind: 'copy.changed' },
  })).ok()).toBe(true);
  const awaitingTag = savedWrap.getByRole('button', { name: '等你回答', exact: true });
  await expect(awaitingTag).toBeVisible();
  await awaitingTag.tap();
  await expect(editor(page)).toBeVisible();
  await head(page, '返回列表').tap();
  await expect(editor(page)).toHaveCount(0);

  expect((await page.request.post('/__fixture/skill-draft', {
    data: { id: 'ticket-talk', text: `${originalText}\n手机修改。`, editing: 'running' },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/skill', kind: 'copy.changed' },
  })).ok()).toBe(true);
  const unsavedRegion = list(page).getByRole('region', { name: '未保存' });
  await expect(unsavedRegion.getByRole('button', { name: 'AI 正在编辑', exact: true })).toBeVisible();
  await expect(savedWrap.locator('.library-editing-tag')).toHaveCount(0);
  await fits(page);

  expect((await page.request.post('/__fixture/skill-draft', {
    data: { id: 'ticket-talk', text: originalText, editing: null },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/skill', kind: 'copy.changed' },
  })).ok()).toBe(true);
  await expect(unsavedRegion).toHaveCount(0);
  await expect(savedWrap.locator('.library-editing-tag')).toHaveCount(0);
});
