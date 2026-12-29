// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionMessage.tsx, packages/ui/src/kit/requests/page-transport.ts, packages/ui/src/kit/requests/page-client.ts
import { expect } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { actions, message, openThread } from './actions-chips.ts';
import { signIn } from './page-fixture.ts';

const editTitle = '从此处编辑，此会话内创建分支';
const forkTitle = '新会话，从此处创建独立副本';
const backgroundWhy = '后台任务还在运行，从此处编辑会结束它们：等它们结束或先停止，再编辑。';
const running = (action: string) => `这一轮还在运行：等它结束或先停止，再${action}。`;
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const editButton = (page: Page) => thread(page).getByRole('article').filter({ hasText: '历史提问' }).getByRole('button', { name: '从此处编辑' });

async function open(page: Page, request: APIRequestContext) {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(thread(page).getByText('Pi 历史回答', { exact: true })).toBeVisible();
}

export async function backgroundWorkLocksEdit(page: Page, request: APIRequestContext) {
  await open(page, request);
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('起一个后台任务');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  const task = { taskId: 'bg-1', kind: 'bash', label: 'npm run build', status: 'running', startedAt: Date.now() };
  expect((await request.post('/__fixture/background', { data: { id: 'seed-pi', task } })).ok()).toBe(true);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state [role=status]')).toHaveText('空闲');
  await expect(editButton(page)).toBeDisabled();
  await expect(editButton(page)).toHaveAttribute('title', backgroundWhy);
  await thread(page).getByRole('article').filter({ hasText: '历史提问' }).hover();
  await editButton(page).click({ force: true });
  await expect(page.locator('.desktop-toast')).toHaveText(backgroundWhy);
  await expect(page.getByRole('textbox', { name: '消息', exact: true })).toHaveValue('');
  const done = { ...task, status: 'completed' };
  expect((await request.post('/__fixture/background', { data: { id: 'seed-pi', task: done } })).ok()).toBe(true);
  await expect(editButton(page)).toBeEnabled();
  await expect(editButton(page)).toHaveAttribute('title', editTitle);
}

const color = (button: Locator) => button.evaluate(el => getComputedStyle(el).color);

export async function lockedActionsSayWhy(page: Page, request: APIRequestContext, { reveal, presses }: {
  reveal: (row: Locator) => Promise<void>; presses: ((button: Locator) => Promise<void>)[];
}) {
  const forks: unknown[] = [];
  await page.route(/\/api\/agent\/seed-pi$/, route => {
    const body = route.request().postDataJSON();
    if (body?.type !== 'fork') return route.fallback();
    forks.push(body);
    return route.fulfill({ status: 404, json: { accepted: false, error: '夹具不开新会话' } });
  });
  let awaiting = true;
  await page.route('**/api/agent/seed-pi/lease', route => awaiting
    ? route.fulfill({ json: { success: true, running: false, awaitingInput: true } }) : route.fallback());
  await openThread(page, request);

  const row = message(page, '第二问');
  const button = (name: string) => actions(page, '第二问').getByRole('button', { name, exact: true });
  const copy = button('复制'), edit = button('从此处编辑'), fork = button('新会话');
  const composer = page.getByRole('textbox', { name: '消息', exact: true });
  const post = async (path: string, data: object) =>
    expect((await request.post(`/__fixture/${path}`, { data: { id: 'seed-pi', ...data } })).ok(), path).toBe(true);
  const locked = async (words: string | ((action: string) => string), targets: Locator[]) => {
    await reveal(row);
    for (const target of targets) {
      const why = typeof words === 'string' ? words : words(target === fork ? '新开会话' : '从此处编辑');
      await expect(target).toHaveAttribute('title', why);
      await expect(target).toHaveAttribute('aria-disabled', 'true');
      for (const press of presses) {
        await press(target);
        const said = page.locator('.desktop-toast:not([data-seen])');
        await expect(said).toHaveText(why);
        await said.evaluate(element => element.setAttribute('data-seen', ''));
        await expect.poll(() => color(target), 'grey, under the pointer too').toMatch(/ \/ 0\.55\)$/);
      }
      await expect(target).toHaveCSS('opacity', '1');
    }
    expect(await color(copy)).not.toMatch(/ \/ /);
    await expect(row).not.toHaveAttribute('data-editing', 'true');
    await expect(composer).toHaveValue('');
    expect(forks).toEqual([]);
  };
  const free = async (targets: [Locator, string][]) => {
    for (const [target, title] of targets) await expect(target).toHaveAttribute('title', title, { timeout: 20_000 });
    await reveal(row);
    for (const [target] of targets) {
      await expect(target).not.toHaveAttribute('aria-disabled', /./);
      await expect.poll(async () => await color(target) === await color(copy), 'the colour of 复制').toBe(true);
    }
  };

  await locked(action => `会话在等你答复：答复后再${action}。`, [edit, fork]);
  awaiting = false;
  await post('drop', {});
  await free([[edit, editTitle], [fork, forkTitle]]);

  await composer.fill('起一个后台任务');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  await locked(running, [edit, fork]);
  await post('drop', { failures: 99 });
  await locked('连接断了，连上后再试。', [edit, fork]);
  await post('drop', {});
  await expect(edit).toHaveAttribute('title', running('从此处编辑'), { timeout: 20_000 });
  const task = { taskId: 'bg-1', kind: 'bash', label: 'npm run build', status: 'running', startedAt: Date.now() };
  await post('background', { task });
  await post('release', {});
  await free([[fork, forkTitle]]);
  await locked(backgroundWhy, [edit]);
  await post('background', { task: { ...task, status: 'completed' } });
  await free([[edit, editTitle], [fork, forkTitle]]);

  await fork.click();
  await expect.poll(() => forks.length).toBe(1);
  await reveal(row);
  await edit.click();
  await expect(row).toHaveAttribute('data-editing', 'true');
  await expect(composer).toHaveValue('第二问');
}

export async function refusedEditSaysWhy(page: Page, request: APIRequestContext) {
  const why = backgroundWhy;
  await page.route(/\/api\/agent\/seed-pi$/, route => route.request().postDataJSON()?.editOf === undefined ? route.fallback()
    : route.fulfill({ status: 409, json: { error: why, accepted: false, reason: 'background-work' } }));
  await open(page, request);
  await thread(page).getByRole('article').filter({ hasText: '历史提问' }).hover();
  await editButton(page).click();
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('改过的提问');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const sent = thread(page).locator('article[data-pending]').filter({ hasText: '改过的提问' });
  await expect(sent.getByRole('alert')).toContainText(`未送达：${why}`);
  await expect(sent.getByRole('alert')).not.toContainText('HTTP');
  await expect(editButton(page)).toHaveAttribute('title', '还有消息没发出去，发完再试。');
}
