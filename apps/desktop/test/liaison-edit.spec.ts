// carries: packages/ui/src/session/agents/LiaisonRestart.tsx, packages/ui/src/session/agents/AgentMenu.tsx, packages/ui/src/session/agents/page/*, packages/ui/src/kit/library/*, packages/ui/src/session/Handover.tsx, packages/ui/src/messaging/Liaison.tsx, packages/ui/src/messaging/TeamMessages.tsx, packages/ui/src/kit/requests/page-client.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx
import { expect as quick, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { box, button, changes, content, detail, history, inUse, list, model, models, prepare, row, saveAs, told, version } from './agents-fixture.ts';
import { finishRestart, handoverOf, liaisonHost, pending, restart, routeLetters, talk } from './liaison-fixture.ts';
import { signIn } from './page-fixture.ts';
import { installFakeClock, stepListPoll } from './page-requests.ts';
import { shot } from './run-world.ts';

const expect = quick.configure({ timeout: 20_000 });
const tags = (page: Page) => row(page, '联络员').locator('.pf-tag');
const step = (page: Page) => restart(detail(page)).locator('[aria-current="step"]');

async function open(page: Page, more: object = {}) {
  await liaisonHost(page, {}, more);
  await routeLetters(page, pending);
  await prepare(page);
  await signIn(page);
  await page.reload();
  await expect(row(page, '联络员')).toBeVisible();
}
async function changePrompt(page: Page, text: string) {
  await button(page, '编辑').click();
  await box(page, '提示词').fill(text);
  await saveAs(page, '新版本');
}

test.use({ viewport: { width: 1920, height: 1000 } });
test.describe.configure({ timeout: 90_000 });

test('the liaison is changed, saved and restarted, and says how far it is', async ({ page }) => {
  await installFakeClock(page);
  await open(page);
  await row(page, '联络员').click();
  await expect(tags(page)).toHaveText(['内置', '值守']);
  await expect(detail(page).getByRole('region', { name: '会话', exact: true })).toHaveCount(0);
  await expect(button(page, '开始会话')).toHaveCount(0);
  await expect(detail(page).getByRole('region', { name: '主机固定的一段' })).toContainText('附加在末尾，不可修改');
  await expect(detail(page).getByRole('region', { name: '主机固定的一段' })).toContainText('你只联络：不调查');
  await expect(detail(page).getByRole('switch')).toHaveCount(0);
  await expect(detail(page).getByRole('region', { name: '固定设置' })).toContainText('一直公开');

  await button(page, '和它聊').click();
  await expect(talk(page).getByRole('textbox', { name: '消息', exact: true })).toBeVisible();
  await expect(restart(talk(page))).toHaveCount(0);
  await talk(page).getByRole('button', { name: '编辑', exact: true }).click();
  await expect(content(page).getByRole('region', { name: '主机固定的一段' })).toBeVisible();
  await expect(content(page).getByRole('heading', { name: '开场消息' })).toHaveCount(0);
  await expect(box(page, '名称')).toHaveCount(0);
  await shot(page, '电脑-联络员-编辑');
  await box(page, '提示词').fill('提到价格表的信，一律先告诉我。');
  await saveAs(page, '新版本');
  await told(page, '已保存，当前使用的是自定义 20261231.1。');
  await expect(tags(page)).toHaveText(['内置', '值守', '已修改', '重启后生效']);
  for (const within of [detail(page), talk(page)]) await expect(restart(within).getByRole('status')).toHaveText('联络员已修改，重启后生效');
  await shot(page, '电脑-联络员-等重启');

  await version(page, '官方').getByRole('button', { name: '用这个版本' }).click();
  await inUse(page, '官方');
  await expect(restart(detail(page))).toHaveCount(0);
  await expect(tags(page)).toHaveText(['内置', '值守']);
  await version(page, '自定义 20261231.1').getByRole('button', { name: '用这个版本' }).click();
  await restart(talk(page)).getByRole('button', { name: '重启联络员' }).click();
  await expect(step(page)).toHaveText('等手上的事做完');
  await expect(restart(detail(page)).getByRole('status')).toHaveText('正在应用新配置来信照常接收，不会丢失。');
  await restart(detail(page)).getByRole('button', { name: '暂不切换' }).click();
  await restart(detail(page)).getByRole('button', { name: '重启联络员' }).click();
  await handoverOf(page, 'liaison-1', { step: 'writing', since: Date.now() - 42_000, byUser: true });
  await stepListPoll(page);
  await expect(step(page)).toContainText('写交接说明');
  await expect(restart(detail(page)).locator('[data-state="done"]')).toHaveText('等手上的事做完');
  await shot(page, '电脑-联络员-正在换');
  await handoverOf(page, 'liaison-1', { step: 'moving', byUser: true });
  await stepListPoll(page);
  await expect(step(page)).toHaveText('换到新会话');
  await expect(restart(detail(page)).getByRole('button', { name: '暂不切换' })).toBeDisabled();
  await finishRestart(page, 'liaison-1');
  await stepListPoll(page);
  await told(page, '联络员已切换。');
  for (const within of [detail(page), talk(page)]) await expect(restart(within)).toHaveCount(0);
  await expect(tags(page)).toHaveText(['内置', '值守', '已修改']);
  await expect(talk(page)).toContainText('还差一封没转。');
});

test('a change of its models waits for a restart as well, and nothing else of it can be set', async ({ page }) => {
  await open(page);
  const sent = changes(page);
  await row(page, '联络员').click();
  await models(page).getByRole('button', { name: '＋ 选一个模型' }).click();
  await models(page).getByRole('combobox', { name: 'Harness' }).selectOption('Pi');
  await expect(tags(page)).toHaveText(['内置', '值守', '重启后生效']);
  expect(sent).toEqual([{ action: 'change', id: 'liaison', change: { picks: { models: [{ harness: 'pi' }] } } }]);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '在 web-app 新建会话', exact: true }).click();
  const menu = page.getByRole('menu', { name: '新建会话' });
  await expect(menu.getByRole('menuitem', { name: /^写代码/ })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: /^联络员/ })).toHaveCount(0);
});

test('a restart that comes to nothing says why and is tried again', async ({ page }) => {
  await installFakeClock(page);
  await open(page);
  await row(page, '联络员').click();
  await changePrompt(page, '先说结论。');
  await handoverOf(page, 'liaison-1', { failed: 'API Error: 529' });
  await stepListPoll(page);
  const strip = restart(detail(page));
  await expect(strip.getByRole('alert')).toHaveText('切换失败：API Error: 529。原会话仍在收信，继续使用修改前的配置。');
  await shot(page, '电脑-联络员-没换成');
  await page.route('**/api/agent/liaison-1', route => route.fulfill({ status: 503, json: { error: '主机没有回应。' } }), { times: 1 });
  await strip.getByRole('button', { name: '重试' }).click();
  await expect(strip).toContainText('主机没有回应。');
  await strip.getByRole('button', { name: '重试' }).click();
  await expect(step(page)).toHaveText('等手上的事做完');
});

test('one whose model fails is restarted with a note written by hand', async ({ page }) => {
  await installFakeClock(page);
  await open(page);
  await row(page, '联络员').click();
  await changePrompt(page, '先说结论。');
  await handoverOf(page, 'liaison-1', { failed: '402: usage limit' });
  await stepListPoll(page);
  const strip = restart(detail(page));
  await expect(strip.getByRole('button')).toHaveText(['自己写说明', '重试']);
  await strip.getByRole('button', { name: '自己写说明' }).click();
  const dialog = page.getByRole('dialog', { name: '交接给新会话' });
  const note = dialog.getByRole('textbox', { name: '交接说明' });
  await expect(note).toBeFocused();
  await note.fill('还差一封没转。');
  await shot(page, '电脑-联络员-自己写说明');
  await page.route('**/api/agent/liaison-1', route => route.fulfill({ status: 409, json: { error: '新会话没起来。' } }), { times: 1 });
  await dialog.getByRole('button', { name: '交接', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('新会话没起来。');
  await expect(note).toHaveValue('还差一封没转。');
  await dialog.getByRole('button', { name: '交接', exact: true }).click();
  await told(page, '联络员已切换。');
  await expect(dialog).toHaveCount(0);
  await expect(strip).toHaveCount(0);
  await expect(tags(page)).toHaveText(['内置', '值守', '已修改']);
});

test('a spare that takes over before the restart is not told as restarted', async ({ page }) => {
  await installFakeClock(page);
  await open(page);
  await row(page, '联络员').click();
  await button(page, '和它聊').click();
  await changePrompt(page, '先说结论。');
  await restart(detail(page)).getByRole('button', { name: '重启联络员' }).click();
  await expect(step(page)).toHaveText('等手上的事做完');
  const tried = [{ model: 'claude-opus-5-6（Claude Code）', why: '额度用完了' }];
  await page.request.post('/__fixture/row', { data: { id: 'liaison-1', modelOut: { tried, next: { harness: 'pi' } } } });
  const answer = await page.request.post('/api/agent/liaison-1', { data: { type: 'next_model' } });
  const { sessionId } = await answer.json() as { sessionId: string };
  await stepListPoll(page);
  await expect(talk(page)).toContainText('这份说明是主机写的。');
  await expect(step(page)).toHaveText('等手上的事做完');
  expect(await page.getByText('联络员已切换。').count()).toBe(0);
  await finishRestart(page, sessionId);
  await stepListPoll(page);
  await told(page, '联络员已切换。');
  await expect(restart(detail(page))).toHaveCount(0);
});

test('a page left open shows what another device changed, at once and after its restart', async ({ page }) => {
  await installFakeClock(page);
  await open(page);
  await row(page, '联络员').click();
  const elsewhere = async (...harnesses: string[]) => {
    const change = { picks: { models: harnesses.map(harness => ({ harness })) } };
    expect((await page.request.post('/api/settings/agents', { data: { action: 'change', id: 'liaison', change } })).ok()).toBe(true);
  };
  const first = model(page, '首选').getByRole('combobox', { name: 'Harness' }).locator('option:checked');
  await elsewhere('pi');
  await stepListPoll(page);
  await expect(first).toHaveText('Pi');
  await elsewhere('claude');
  await finishRestart(page, 'liaison-1');
  await stepListPoll(page);
  await expect(first).toHaveText('Claude Code');
});

test('an update of the liaison is told in the list and on its page like any other built-in agent', async ({ page }) => {
  await open(page, { agentVersions: { liaison: { versions: [{ at: '2026-12-26 10:12', prompt: '先说结论。' }], seen: { prompt: '旧的写法。' } } } });
  await expect(tags(page)).toHaveText(['内置', '值守', '已修改', '有更新']);
  await row(page, '联络员').click();
  const update = detail(page).getByRole('region', { name: '官方有更新' });
  await expect(update).toBeVisible();
  await expect(restart(detail(page))).toHaveCount(0);
  await shot(page, '电脑-联络员-官方有更新');
  await version(page, '官方').getByRole('button', { name: '用这个版本' }).click();
  await inUse(page, '官方');
  await expect(update).toHaveCount(0);
  await expect(tags(page)).toHaveText(['内置', '值守', '重启后生效']);
  await expect(history(page).getByRole('listitem')).toHaveCount(2);
});
