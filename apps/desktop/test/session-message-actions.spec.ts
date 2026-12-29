// carries: apps/desktop/src/renderer/**, apps/desktop/src/shared/**
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { body } from './actions-chips.ts';
import { lockedActionsSayWhy } from './edit-refusal.ts';
import { signIn } from './page-fixture.ts';
import { fontSize, fontWeight, screens } from './screens.ts';

const forkPost = /\/api\/agent\/seed-pi$/;
const receipt = { success: true, sessionId: 'forked-pi', harness: 'pi', cwd: '/fixture/fork' };
const sourceRow = (page: Page) => page.getByRole('button', { name: 'Pi 历史 Pi', exact: true });
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const prompt = (page: Page, text: string) => thread(page).getByRole('article').filter({ hasText: text });
const actions = (page: Page, text: string) => prompt(page, text).getByRole('group', { name: '消息操作' });
const composer = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
type Trace = { pathname: string; type?: string; editOf?: string; entryId?: string }[];
const trace = async (request: APIRequestContext): Promise<Trace> => (await request.get('/__fixture/trace')).json();

async function connect(page: Page) {
  await signIn(page);
  await expect(sourceRow(page)).toBeVisible();
}

async function routeForks(page: Page, answer: (body: Record<string, unknown>) => Parameters<import('@playwright/test').Route['fulfill']>[0] | 'abort') {
  const posts: unknown[] = [];
  await page.route(forkPost, route => {
    const body = route.request().postDataJSON();
    if (body?.type !== 'fork') return route.fallback();
    posts.push(body);
    const reply = answer(body);
    return reply === 'abort' ? route.abort('failed') : route.fulfill(reply);
  });
  await page.route('**/api/sessions/forked-pi?*', route => route.fulfill({ json: {
    sessionId: receipt.sessionId, context: { messages: [], entryIds: [] },
  } }));
  await page.route('**/api/agent/forked-pi/lease', route => route.fulfill({ json: { success: true, running: false } }));
  return posts;
}

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test.describe(`on a ${screens[0].name}`, () => {
  const [screen] = screens;
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('prompts and replies carry pi-web\'s actions in its order, shown on hover, with the time always where pi-web shows it', async ({ page }) => {
    const at = (minute: number) => Date.UTC(2026, 10, 30, 8, minute);
    await page.route('**/api/sessions/seed-pi?*', route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
      messages: [
        { role: 'user', content: [{ type: 'text', text: '第一问' }], timestamp: at(1) },
        { role: 'assistant', content: [{ type: 'text', text: '先查一下' }], timestamp: at(2) },
        { role: 'assistant', content: [{ type: 'text', text: '查完了' }], timestamp: at(3) },
        { role: 'user', content: [{ type: 'text', text: '第二问' }], timestamp: at(4) },
      ],
      entryIds: ['row-1', 'row-2', 'row-3', 'row-4'], hasMore: false,
    } } }));
    await connect(page);
    await sourceRow(page).click();
    await expect(prompt(page, '第二问')).toBeVisible();
    const asked = actions(page, '第一问');
    await expect(asked.getByRole('button')).toHaveText(['复制', '从此处编辑', '新会话']);
    await expect(asked.getByRole('button', { name: '从此处编辑' })).toHaveAttribute('title', '从此处编辑，此会话内创建分支');
    await expect(asked.getByRole('button', { name: '新会话' })).toHaveAttribute('title', '新会话，从此处创建独立副本');
    expect(await asked.evaluate(group => [...group.children].map(child => child.tagName))).toEqual(['BUTTON', 'BUTTON', 'BUTTON', 'TIME']);
    await expect(prompt(page, '先查一下')).toHaveCount(0);
    await thread(page).getByRole('button', { name: /^过程详情：\s*1 条消息 · 耗时 2 分 0 秒$/ }).click();
    await expect(actions(page, '先查一下').getByRole('button')).toHaveText(['复制']);
    await expect(actions(page, '先查一下').locator('time')).toHaveCount(0);
    await expect(actions(page, '查完了').locator('time')).toHaveCount(1);
    const opacity = (text: string) => actions(page, text).getByRole('button', { name: '复制' }).evaluate(button => getComputedStyle(button).opacity);
    await page.mouse.move(1, 1);
    for (const text of ['第二问', '查完了', '先查一下']) await expect.poll(() => opacity(text)).toBe('0');
    await prompt(page, '第二问').hover();
    await expect.poll(() => opacity('第二问')).toBe('1');
    await prompt(page, '查完了').hover();
    await expect.poll(() => opacity('查完了')).toBe('1');
    await prompt(page, '先查一下').hover();
    await expect.poll(() => opacity('先查一下')).toBe('1');
    await expect(actions(page, '第二问').locator('time')).toBeVisible();
    expect(await actions(page, '第二问').locator('time').evaluate(time => getComputedStyle(time).opacity)).toBe('1');
    expect(await actions(page, '第二问').getByRole('button', { name: '复制' }).evaluate(button => {
      const style = getComputedStyle(button);
      return [style.fontSize, style.fontWeight];
    })).toEqual([fontSize(screen, 11), fontWeight(screen, 400, 11)]);
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await actions(page, '第二问').getByRole('button', { name: '复制' }).click();
    await expect(actions(page, '第二问').getByRole('button', { name: '已复制' })).toBeVisible();
    await expect(actions(page, '第二问').getByRole('button', { name: '复制' })).toBeVisible();
  });
});

test('新会话 forks from the message\'s history row and opens it in a new tab, keeping the source draft and history', async ({ page, request }) => {
  const posts = await routeForks(page, () => ({ json: receipt }));
  await connect(page);
  await sourceRow(page).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await composer(page).fill('源标签的草稿');
  await prompt(page, '历史提问').hover();
  await actions(page, '历史提问').getByRole('button', { name: '新会话' }).click();
  await expect(tab(page, '分支会话')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('Pi 历史回答')).toHaveCount(0);
  await expect(composer(page)).toHaveValue('');
  await expect(page.locator('.conversation-pane[data-selected="true"] .session-location').getByTitle(receipt.cwd)).toBeVisible();
  await tab(page, 'Pi 历史').click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await expect(composer(page)).toHaveValue('源标签的草稿');
  expect(posts).toEqual([{ type: 'fork', entryId: 'entry-0' }]);
  expect((await trace(request)).filter(row => row.type === 'prompt')).toHaveLength(0);
});

test('a refused 新会话 shows the workstation\'s reason, and a lost reply an unknown outcome that 已核对 clears', async ({ page }) => {
  let lose = false;
  const posts = await routeForks(page, () => lose ? 'abort'
    : { status: 404, json: { accepted: false, error: '这条消息不能续写：它是「/」命令，或已不在当前对话里。' } });
  await connect(page);
  await sourceRow(page).click();
  const fork = actions(page, '历史提问').getByRole('button', { name: '新会话' });
  await prompt(page, '历史提问').hover();
  await fork.click();
  await expect(page.getByRole('alert')).toContainText('这条消息不能续写：它是「/」命令，或已不在当前对话里。');
  await expect(tab(page, '分支会话')).toHaveCount(0);
  lose = true;
  await prompt(page, '历史提问').hover();
  await fork.click();
  await expect(page.getByRole('alert').filter({ hasText: '新会话结果未知' })).toBeVisible();
  await expect(fork).toBeDisabled();
  await expect(fork).toHaveAttribute('title', '新会话结果未知，请刷新会话列表核对。');
  await page.getByRole('button', { name: 'Claude 历史 Claude Code', exact: true }).click();
  await expect(page.getByText(/新会话结果未知/)).toHaveCount(0);
  await tab(page, 'Pi 历史').click();
  await expect(page.getByText(/新会话结果未知/)).toBeVisible();
  await page.getByRole('button', { name: '已核对' }).click();
  await expect(page.getByText(/新会话结果未知/)).toHaveCount(0);
  await expect(fork).toBeEnabled();
  expect(posts).toHaveLength(2);
});

test('从此处编辑 stages the message in the composer and continues the same session from before it', async ({ page, request }) => {
  await connect(page);
  await sourceRow(page).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  const asked = actions(page, '历史提问');
  await prompt(page, '历史提问').hover();
  await asked.getByRole('button', { name: '从此处编辑' }).click();
  await expect(composer(page)).toHaveValue('历史提问');
  await expect(composer(page)).toBeFocused();
  const notice = page.getByRole('status').filter({ hasText: '从此处编辑：发送后替换这条消息及之后的对话。' });
  await expect(notice).toBeVisible();
  await expect(prompt(page, '历史提问')).toHaveAttribute('data-editing', 'true');
  await page.mouse.move(1, 1);
  await asked.getByRole('button', { name: '取消' }).click();
  await expect(notice).toHaveCount(0);
  await expect(prompt(page, '历史提问')).not.toHaveAttribute('data-editing', 'true');
  await expect(composer(page)).toHaveValue('历史提问');
  await prompt(page, '历史提问').hover();
  await asked.getByRole('button', { name: '从此处编辑' }).click();
  await composer(page).fill('改过的提问');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(thread(page).getByText('历史提问', { exact: true })).toHaveCount(0);
  await expect(thread(page).getByText('Pi 历史回答', { exact: true })).toHaveCount(0);
  await expect(thread(page).getByText('改过的提问', { exact: true })).toBeVisible();
  await expect(notice).toHaveCount(0);
  await expect(composer(page)).toHaveValue('');
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.getByText('空闲', { exact: true })).toBeVisible();
  await expect(thread(page).getByRole('article')).toHaveCount(2);
  await expect(thread(page).getByRole('article').first()).toContainText('改过的提问');
  const prompts = (await trace(request)).filter(row => row.type === 'prompt');
  expect(prompts.map(row => row.editOf)).toEqual(['entry-0']);
});

test('a refused edit puts the history back; 改后重发 brings back the draft and the staged edit', async ({ page }) => {
  await page.route(/\/api\/agent\/seed-pi$/, route => {
    const body = route.request().postDataJSON();
    if (body?.type !== 'prompt' || body.editOf === undefined) return route.fallback();
    return route.fulfill({ status: 409, json: { accepted: false, error: 'Claude 无法从这条消息续写（首条消息或压缩前的消息），请用「新会话」。' } });
  });
  await connect(page);
  await sourceRow(page).click();
  await prompt(page, '历史提问').hover();
  await actions(page, '历史提问').getByRole('button', { name: '从此处编辑' }).click();
  await composer(page).fill('改过的提问');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const sent = thread(page).locator('article[data-pending]').filter({ hasText: '改过的提问' });
  await expect(sent.getByRole('alert')).toContainText('请用「新会话」');
  await expect(thread(page).getByText('Pi 历史回答', { exact: true })).toBeVisible();
  await expect(composer(page)).toHaveValue('');
  await sent.getByRole('button', { name: '改后重发', exact: true }).click();
  await expect(sent).toHaveCount(0);
  await expect(composer(page)).toHaveValue('改过的提问');
  await expect(prompt(page, '历史提问')).toHaveAttribute('data-editing', 'true');
});

test('only an idle writable session offers 从此处编辑 and 新会话', async ({ page }) => {
  let awaiting = false;
  await page.route('**/api/agent/seed-pi/lease', route => route.fulfill({ json: { success: true, running: false, awaitingInput: awaiting } }));
  await connect(page);
  await page.getByRole('button', { name: '未知会话 未知', exact: true }).click();
  await expect(thread(page).getByRole('button', { name: '从此处编辑' })).toHaveCount(0);
  awaiting = true;
  await sourceRow(page).click();
  await expect(page.getByText('等待权限或输入', { exact: true })).toBeVisible();
  await expect(actions(page, '历史提问').getByRole('button', { name: '从此处编辑' })).toBeDisabled();
  await expect(actions(page, '历史提问').getByRole('button', { name: '新会话' })).toBeDisabled();
  await expect(actions(page, '历史提问').getByRole('button', { name: '复制' })).toBeEnabled();
  const meta = page.locator('.session-meta');
  await expect(meta.getByRole('button')).toHaveText(['总结', '反馈']);
  await expect(meta.locator('.session-state')).toHaveText('等待权限或输入');
});

test('锁住的「从此处编辑」和「新会话」变灰，点了说原因，回车也一样，情况过去就恢复', async ({ page, request }) => {
  test.setTimeout(90_000);
  await lockedActionsSayWhy(page, request, { reveal: () => body(page, '第二问').hover(),
    presses: [button => button.click({ force: true }), button => button.press('Enter')] });
});
