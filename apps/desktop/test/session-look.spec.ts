// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionMessage.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/session-view.css, packages/ui/src/kit/session-markdown.css, packages/ui/src/session/session-tools.css
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { contrasts } from './contrast.ts';
import { fontSize, fontWeight, screens } from './screens.ts';
import { runningList } from './running-popover.ts';
import { openLookSession, outcomes, scrollThread } from './session-look-fixture.ts';
import { chooseTheme } from './theme-mist-fixture.ts';

const style = (locator: Locator, property: string) => locator.evaluate((el, name) => getComputedStyle(el).getPropertyValue(name), property);
const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });

test.use({ viewport: { width: 1440, height: 900 } });

for (const screen of screens) test.describe(`on a ${screen.name}`, () => {
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('the prompt is a round light teal bubble on the right, the reply runs the whole column under a small harness/model line', async ({ page, request }) => {
    await openLookSession(page, request);
    await scrollThread(page, 'top');
    const prompt = thread(page).locator('.session-message[data-role="user"] .session-message-body').first();
    expect(await style(prompt, 'background-color')).toBe('rgb(228, 239, 236)');
    expect(await style(prompt, 'border-top-width')).toBe('0px');
    expect(await style(prompt, 'border-radius')).toBe('20px');
    expect(await style(prompt, 'padding')).toBe('10px 16px');
    expect(await style(prompt, 'max-width')).toBe('70%');

    const head = thread(page).locator('.session-turn-head').first().getByRole('heading');
    await expect(head).toHaveText('pi/glm-5.3');
    expect(await style(head, 'font-size')).toBe(fontSize(screen, 11));
    expect(await style(head, 'font-weight')).toBe(fontWeight(screen, 400, 11));

    const area = (await thread(page).evaluate(el => ({ left: el.getBoundingClientRect().left, width: el.clientWidth })));
    const answer = (await thread(page).locator('.session-message[data-role="assistant"] .session-message-body').first().boundingBox())!;
    expect(Math.round(answer.x - area.left)).toBe(16);
    expect(Math.round(answer.width)).toBe(area.width - 32);
    const block = (await prompt.boundingBox())!;
    expect(Math.abs(block.x + block.width - (answer.x + answer.width))).toBeLessThanOrEqual(1);
    const toggle = thread(page).locator('.session-process-toggle').first();
    expect(Math.round((await toggle.boundingBox())!.x - area.left)).toBe(16);
    expect(await style(toggle, 'background-color')).toBe('rgba(0, 0, 0, 0)');
    expect(await style(toggle, 'font-size')).toBe(fontSize(screen, 13));
    const user = (await thread(page).locator('article.session-message[data-role="user"]').first().boundingBox())!;
    const fold = (await toggle.boundingBox())!;
    const headBox = (await thread(page).locator('.session-turn-head').first().boundingBox())!;
    expect(Math.round(fold.y - (user.y + user.height))).toBe(16);
    expect(Math.round(headBox.y - (fold.y + fold.height))).toBe(16);
    expect(Math.round(answer.y - (headBox.y + headBox.height))).toBe(4);

    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    expect(await style(prompt, 'background-color')).toBe('rgb(38, 53, 47)');
  });
});

for (const screen of screens) test.describe(`on a ${screen.name}`, () => {
  test.use({ deviceScaleFactor: screen.deviceScaleFactor });
  test('a tool call is one grey line without a box, and a table\'s rows share one ground', async ({ page, request }) => {
    await openLookSession(page, request);
    await scrollThread(page, 'top');
    await thread(page).locator('.session-process-toggle').first().click();
    const card = thread(page).locator('details.session-tool').first();
    expect(await style(card, 'border-top-width')).toBe('0px');
    expect(await style(card, 'background-color')).toBe('rgba(0, 0, 0, 0)');
    expect(await style(card, 'font-size')).toBe(fontSize(screen, 13));
    expect(await style(card.locator('summary'), 'background-color')).toBe('rgba(0, 0, 0, 0)');
    expect(Math.round((await card.locator('summary').boundingBox())!.height)).toBeLessThanOrEqual(32 * screen.scale);
    await thread(page).locator('.session-process-toggle').first().click();

    const table = thread(page).locator('.session-markdown-table').first();
    expect(await style(table.locator('th').first(), 'background-color')).toBe('rgb(245, 245, 246)');
    expect(await style(table.locator('th').first(), 'font-weight')).toBe('600');
    const cell = table.locator('td').first();
    expect(await style(cell, 'padding')).toBe('6px 10px');
    expect(await style(cell, 'border-right-width')).toBe('0px');
    expect(await style(cell, 'font-size')).toBe('13px');
    for (const row of await table.locator('tbody tr').all()) expect(await style(row.locator('td').first(), 'background-color')).toBe('rgba(0, 0, 0, 0)');
  });
});

const step = (page: Page, key: number) => thread(page).locator(`details.session-tool[data-tool-key$="7${key}"]`);
const width = async (locator: Locator) => (await locator.boundingBox())!.width;
const left = async (locator: Locator) => Math.round((await locator.boundingBox())!.x);
const contrast = async (locator: Locator) => {
  await locator.scrollIntoViewIfNeeded();
  return (await contrasts(locator))[0]!.ratio;
};

test.describe('the steps and the composer', () => {
  test.use({ deviceScaleFactor: 2 });
  test('a step reads chevron, name, state; a done one shows no state, a failed, unknown, running or sub-agent one does', async ({ page, request }) => {
    await openLookSession(page, request, outcomes);
    await thread(page).locator('.session-process-toggle').last().click();
    const [done, failed, edit, agent, unknown] = [21, 22, 23, 24, 25].map(key => step(page, key));
    for (const [row, state] of [[done, '已完成'], [failed, '失败'], [edit, '已完成'], [agent, '已完成'], [unknown, '结果未知']] as const) {
      await expect(row!.locator('.session-tool-status')).toHaveText(state);
      expect(await left(row!.locator('summary > .session-icon')), 'the chevron first').toBeLessThan(await left(row!.locator('.session-tool-label')));
    }
    for (const row of [done!, edit!]) expect(await width(row.locator('.session-tool-status'))).toBe(1);
    for (const row of [failed!, agent!, unknown!]) expect(await width(row.locator('.session-tool-status'))).toBeGreaterThan(20);
    const name = (await agent!.locator('.session-tool-label').boundingBox())!;
    const state = await left(agent!.locator('.session-tool-status'));
    expect(state - (name.x + name.width)).toBeLessThanOrEqual(8);
    expect(await left(agent!.locator('.session-tool-preview'))).toBeGreaterThan(state);

    const [first, second] = [(await done!.boundingBox())!, (await failed!.boundingBox())!];
    expect(first.height).toBe(24);
    expect((await agent!.boundingBox())!.height).toBe(24);
    expect(second.y - first.y - first.height).toBe(4);

    await failed!.locator('summary').click();
    const body = failed!.locator('.session-tool-body');
    await expect(body).toContainText('11 通过，1 失败');
    expect(await style(body, 'border-radius')).toBe('12px');
    expect(await style(body, 'background-color')).toBe('rgb(245, 245, 246)');
    expect(await style(body.locator('pre'), 'border-top-width')).toBe('0px');
    expect(Math.abs(await left(body) - await left(failed!.locator('.session-tool-label')))).toBeLessThanOrEqual(1);

    for (const theme of ['浅色', '深色', '雾青'] as const) {
      await chooseTheme(page, theme);
      for (const row of [failed!, unknown!]) {
        expect(await style(row.locator('.session-tool-status'), 'background-color'), theme).not.toBe('rgba(0, 0, 0, 0)');
        expect(await contrast(row.locator('.session-tool-status')), theme).toBeGreaterThanOrEqual(4.5);
      }
      expect(await contrast(failed!.locator('.session-tool-preview')), theme).toBeGreaterThanOrEqual(4.5);
    }
  });

  test('the composer is round without a border; its outline turns blue while typing and amber while a turn runs, whose step shows 运行中', async ({ page, request }) => {
    await openLookSession(page, request);
    const box = page.locator('.session-composer-box');
    const input = page.getByRole('textbox', { name: '消息', exact: true });
    const outline = async () => (await style(box, 'box-shadow')).split(/,(?![^(]*\))/)[0];
    expect(await style(box, 'border-radius')).toBe('20px');
    expect(await style(box, 'border-top-width')).toBe('0px');
    await input.blur();
    await expect.poll(outline).toBe('rgba(20, 22, 30, 0.2) 0px 0px 0px 0.5px');
    await input.focus();
    await expect.poll(outline).toBe('rgb(36, 91, 206) 0px 0px 0px 1px');
    await input.fill('继续');
    await page.getByRole('button', { name: '发送', exact: true }).click();
    await expect(page.locator('.session-state')).toHaveText('运行中');
    await input.blur();
    await expect.poll(outline).toBe('rgb(138, 75, 7) 0px 0px 0px 1px');
    await input.focus();
    await expect.poll(outline).toBe('rgb(36, 91, 206) 0px 0px 0px 1px');
    expect((await request.post('/__fixture/emit', { data: { id: 'seed-pi', event: { type: 'tool_execution_start', toolCallId: 'live', toolName: 'Bash',
      toolKey: '00000000-0000-4000-8000-000000000731', args: { command: 'npm test' } } } })).ok()).toBe(true);
    const state = step(page, 31).locator('.session-tool-status');
    await expect(state).toHaveText('运行中');
    expect(await width(state)).toBeGreaterThan(20);
    expect(await style(state, 'color')).toBe('rgb(36, 91, 206)');
  });
});

const post = async (request: APIRequestContext, path: string, data: object) =>
  expect((await request.post(`/__fixture/${path}`, { data: { id: 'seed-pi', ...data } })).ok(), path).toBe(true);
const looks = (locator: Locator, ...properties: string[]) => locator.evaluate((el, names) =>
  Object.fromEntries(names.map(name => [name, getComputedStyle(el).getPropertyValue(name)])), properties);
const boxOf = async (locator: Locator) => (await locator.boundingBox())!;
const send = async (page: Page, words: string) => {
  await page.getByRole('textbox', { name: '消息', exact: true }).fill(words);
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
};
const clear = 'rgba(0, 0, 0, 0)';

test('question and approval cards look the same; a question has its answers in rows and its buttons at the end of the last', async ({ page, request }) => {
  await openLookSession(page, request);
  await send(page, '准备发布');
  const card = page.locator('.session-dialog');
  const button = (name: string) => card.getByRole('button', { name, exact: true });
  const options = ['开发渠道', '候选渠道', '正式渠道'];
  const ask = () => post(request, 'dialog', { dialog: { id: 'ask', method: 'select', title: '发到哪个渠道？', options } });
  const approve = () => post(request, 'dialog', { dialog: { id: 'approve', method: 'confirm', title: 'pi 请求使用 bash', message: 'git push origin main' } });
  const shell = () => looks(card, 'background-color', 'border-top-color', 'border-top-width', 'border-radius', 'padding', 'box-shadow');
  const endsAt = async (name: string) => {
    const [content, last] = [await boxOf(card.locator('.session-dialog-content')), await boxOf(button(name))];
    expect(Math.abs(content.x + content.width - last.x - last.width), `${name} at the right`).toBeLessThanOrEqual(1);
    return last;
  };
  for (const theme of ['浅色', '深色', '雾青'] as const) {
    await chooseTheme(page, theme);
    await ask();
    await expect(card).toHaveAttribute('data-method', 'select');
    const question = await shell();
    const rows = await Promise.all(options.map(name => boxOf(button(name))));
    for (const [index, row] of rows.entries()) {
      expect(row.height).toBe(28);
      expect(row.x).toBe(rows[0]!.x);
      if (index) expect(row.y).toBe(rows[index - 1]!.y + 28);
      expect(await looks(button(options[index]!), 'border-top-width', 'text-align', 'background-color')).toEqual({ 'border-top-width': '0px', 'text-align': 'start', 'background-color': clear });
    }
    expect(await style(button('取消答复'), 'color')).not.toBe(await style(button('正式渠道'), 'color'));
    const cancel = await endsAt('取消答复');
    expect(cancel.y + cancel.height / 2).toBe(rows[2]!.y + 14);
    expect(cancel.x).toBeGreaterThanOrEqual(rows[2]!.x + rows[2]!.width);

    await approve();
    await expect(card).toHaveAttribute('data-method', 'confirm');
    expect(await shell(), theme).toEqual(question);
    const command = card.getByText('git push origin main', { exact: true });
    expect(await style(command, 'font-family')).toContain('Mono');
    const [refuse, allow, shown] = [await boxOf(button('拒绝')), await boxOf(button('允许一次')), await boxOf(command)];
    expect(refuse.y).toBe(allow.y);
    expect(refuse.x).toBe(shown.x);
    expect(refuse.x + refuse.width).toBeLessThanOrEqual(allow.x);
    expect(allow.y).toBeGreaterThanOrEqual(shown.y + shown.height);
  }
});

test('an approval keeps its buttons on one row from the left, a third one after them, and a long command scrolls above them', async ({ page, request }) => {
  await openLookSession(page, request);
  await send(page, '准备发布');
  const card = page.locator('.session-dialog'), command = card.locator('.session-dialog-command');
  const button = (name: string) => card.getByRole('button', { name, exact: true });
  const approve = async (id: string, message: string, always?: string) => {
    await post(request, 'dialog', { dialog: { id, method: 'confirm', title: 'claude 请求使用 Bash', message, ...(always && { always }) } });
    await expect(button('本会话都允许')).toHaveCount(always ? 1 : 0);
    return Promise.all((always ? ['拒绝', '允许一次', always] : ['拒绝', '允许一次']).map(name => boxOf(button(name))));
  };
  const two = await approve('two', 'git push origin main');
  await expect(card.getByRole('button')).toHaveText(['拒绝', '允许一次']);
  const three = await approve('three', 'git push origin main', '本会话都允许');
  expect(three.slice(0, 2)).toEqual(two);
  expect(new Set(three.map(box => box.y)).size).toBe(1);
  expect(three[2]!.x).toBeGreaterThanOrEqual(three[1]!.x + three[1]!.width);

  const long = `${'rows.append(check("pkg/service/tasks/part.go", limit=40))\n'.repeat(60)}python3 /tmp/check.py`;
  for (const height of [900, 560]) {
    await page.setViewportSize({ width: 1440, height });
    await approve(`long-${height}`, long, '本会话都允许');
    await expect(command).toHaveText(long);
    const [box, held] = [await boxOf(card), await command.evaluate(el => [el.scrollHeight, el.clientHeight, el.getBoundingClientRect().height])];
    expect(held[0]).toBeGreaterThan(held[1]!);
    expect(held[2]).toBeLessThanOrEqual(Math.min(300, height * 0.3) + 0.5);
    expect(box.y + box.height).toBeLessThanOrEqual(height);
    await expect(button('允许一次')).toBeInViewport({ ratio: 1 });
    await command.focus();
    await page.keyboard.press('End');
    await expect.poll(() => command.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1);
    await expect(button('允许一次')).toBeInViewport({ ratio: 1 });
  }
  const answered = page.waitForRequest(request => request.method() === 'POST' && request.postDataJSON()?.type === 'extension_ui_response');
  await button('本会话都允许').click();
  expect((await answered).postDataJSON()).toMatchObject({ confirmed: true, always: true });
});

test('menus and popovers look the same: one grey for what is picked, no coloured ground', async ({ page, request }) => {
  await openLookSession(page, request);
  const message = thread(page).locator('.session-message').first(), words = message.locator('.session-message-body'), actions = message.locator('.session-message-actions');
  await message.evaluate(el => el.querySelector('.session-message-actions > time')?.remove());
  expect(await actions.evaluate(el => el.clientHeight)).toBeGreaterThan(0);
  expect(Math.abs((await boxOf(message)).height - (await boxOf(words)).height), 'hidden actions take no height').toBeLessThanOrEqual(1);

  const input = page.getByRole('textbox', { name: '消息', exact: true });
  const menu = page.locator('.composer-menu');
  const picked = menu.locator('[role="option"][aria-selected="true"]'), other = menu.locator('[role="option"][aria-selected="false"]').first();
  const seen = async (key: string) => {
    await input.fill('');
    await input.pressSequentially(key);
    await expect(other).toBeVisible();
    const row = (option: Locator) => looks(option, 'height', 'border-top-width', 'border-radius', 'background-color', 'padding');
    return { frame: await looks(menu, 'border-radius', 'border-top-width', 'border-top-color', 'background-color', 'box-shadow'),
      head: await style(menu.locator('.composer-menu-head'), 'border-bottom-width'), picked: await row(picked), other: await row(other),
      name: await style(picked.locator('.composer-menu-name').first(), 'color') };
  };
  const slash = await seen('/');
  expect(slash.frame['border-radius']).toBe('16px');
  expect(slash.head).toBe('0px');
  expect(slash.picked).toMatchObject({ height: '30px', 'border-top-width': '0px' });
  expect(slash.other['background-color']).toBe(clear);
  expect(slash.picked['background-color']).toBe(await menu.evaluate(el => {
    const probe = Object.assign(document.createElement('i'), { style: 'background: var(--hover)' });
    el.append(probe);
    const hover = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return hover;
  }));
  expect(await seen('@s')).toEqual(slash);
  await input.fill('');

  await page.locator('.session-context-meter').click();
  const [usage, meter] = [await boxOf(page.locator('.session-context-detail')), await boxOf(page.locator('.session-context-meter'))];
  expect(Math.abs(usage.x + usage.width - meter.x - meter.width)).toBeLessThanOrEqual(1);
  expect(meter.y - usage.y - usage.height).toBeGreaterThanOrEqual(0);
  expect(meter.y - usage.y - usage.height).toBeLessThanOrEqual(6.5);
  await page.keyboard.press('Escape');

  await send(page, '跑一下检查');
  await input.fill('顺便看一下日志');
  const [steer, queue] = ['引导', '排队'].map(name => page.getByRole('button', { name, exact: true }));
  expect(await looks(steer!, 'background-color', 'border-top-color', 'border-top-width', 'height', 'color')).toEqual(await looks(queue!, 'background-color', 'border-top-color', 'border-top-width', 'height', 'color'));

  const task = { taskId: 'gate', kind: 'bash', label: 'npm run gate', status: 'running', startedAt: Date.now() - 5_000, detail: 'output' };
  await post(request, 'background', { task, log: '构建通过\n' });
  await post(request, 'background', { task: { taskId: 'helper', kind: 'agent', label: '核对文档', status: 'running', startedAt: Date.now() - 5_000, detail: 'transcript' } });
  const grounds = (root: Locator) => root.evaluate(el => {
    const probe = Object.assign(document.createElement('i'), { style: 'background: var(--hover)' });
    el.append(probe);
    const hover = getComputedStyle(probe).backgroundColor;
    probe.remove();
    const all = [...el.querySelectorAll<HTMLElement>('*')].filter(node => !node.closest('svg')).map(node => getComputedStyle(node).backgroundColor);
    return { all: [...new Set(all)].sort(), allowed: [clearGround(), hover].sort() };
    function clearGround() { return 'rgba(0, 0, 0, 0)'; }
  });
  for (const [row, dialog] of [[/npm run gate/, '后台任务详情'], [/核对文档/, '子 agent 详情']] as const) {
    const list = await runningList(page);
    await page.mouse.move(5, 5);
    const listed = await grounds(list);
    expect(listed.all).toEqual(listed.allowed);
    await list.getByRole('button', { name: row }).click();
    const head = page.getByRole('dialog', { name: dialog }).locator('.session-running-detail-head');
    await expect(head).toBeVisible();
    await page.mouse.move(5, 5);
    const { all, allowed } = await grounds(head);
    for (const ground of all) expect([...allowed, await style(page.locator('.session-view').first(), 'background-color')]).toContain(ground);
    await page.keyboard.press('Escape');
  }
});
