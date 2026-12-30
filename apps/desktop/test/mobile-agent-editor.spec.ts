// carries: packages/ui/src/session/agents/*, packages/ui/src/session/agents/page/*, packages/ui/src/kit/Pager.tsx, packages/ui/src/kit/pager.css, packages/ui/src/kit/page-range.ts, packages/ui/src/kit/SplitEditor.tsx, packages/ui/src/kit/split-editor.css, packages/ui/src/kit/mobile-shell.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/pages/ListedSession.tsx, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { add, box, changes, content, detail, drafted, editor, line, list, main, message, model, models, opens, prepare, refuseWrites, row, runsWorld, spaces, world } from './agents-fixture.ts';
import { openPhoneApp } from './phone-fixture.ts';
import { shot } from './run-world.ts';
import { setScale } from './session-tabs.ts';

const side = (page: Page, name: string) => editor(page).getByRole('tab', { name });
const fits = async (page: Page) => expect(await page.evaluate(() => [...document.querySelectorAll('html, .agents-page, .agents-content, .split-editor, .split-editor > *')]
  .filter(element => element.scrollWidth > element.clientWidth).map(element => element.className))).toEqual([]);

async function open(page: Page, more: object) {
  await prepare(page);
  await openPhoneApp(page, { ...world, ...more });
  await page.reload();
  await expect(row(page, '代码审查')).toBeVisible({ timeout: 30_000 });
}

test('on a phone the conversation and the content are two tabs, and going back leads to the list @phone-390-only', async ({ page }) => {
  await open(page, drafted);
  await list(page).getByRole('button', { name: '继续编辑' }).click();
  await expect(message(page)).toBeInViewport({ ratio: 1 });
  await expect(editor(page).getByText('写好了，全文就在这一页的智能体内容里。')).toBeVisible();
  await expect(content(page)).toHaveCount(0);
  await fits(page);
  await side(page, '智能体内容').click();
  await expect(message(page)).toHaveCount(0);
  for (const title of ['名字', '一句说明', '提示词']) await expect(content(page).getByRole('heading', { name: title, exact: true })).toBeVisible();
  await fits(page);
  await content(page).getByRole('switch', { name: /^公开给队友/ }).scrollIntoViewIfNeeded();
  await expect(content(page).getByRole('switch', { name: /^公开给队友/ })).toBeInViewport();

  const sent = changes(page);
  await box(page, '提示词').fill('审完回信，先说结论。');
  await side(page, '和 AI 聊').click();
  await expect(message(page)).toBeVisible();
  expect(sent).toEqual([{ action: 'draft-change', id: 'reviewer', change: { prompt: '审完回信，先说结论。' } }]);

  await page.evaluate(() => {
    const { polyforgeAndroid } = window as unknown as { polyforgeAndroid: { onmessage(event: { data: string }): void } };
    polyforgeAndroid.onmessage({ data: JSON.stringify({ t: 'back', id: 'back-1' }) });
  });
  await expect(editor(page)).toHaveCount(0);
  await expect(row(page, '代码审查')).toBeVisible();
});

test('text that cannot be written keeps the phone on its tab @phone-390-only', async ({ page }) => {
  await open(page, drafted);
  await list(page).getByRole('button', { name: '继续编辑' }).click();
  await side(page, '智能体内容').click();
  const allow = await refuseWrites(page);
  await box(page, '名字').fill('审 PR');
  await side(page, '和 AI 聊').click();
  await expect(content(page).getByRole('alert')).toHaveText('没存上：主机没有回应。');
  await expect(side(page, '智能体内容')).toHaveAttribute('aria-selected', 'true');
  await expect(box(page, '名字')).toHaveValue('审 PR');
  await allow();
  await side(page, '和 AI 聊').click();
  await expect(message(page)).toBeVisible();
});

test('on a phone an agent lists its sessions, which stop, open and archive from there @phone-390-only', async ({ page }) => {
  await open(page, runsWorld());
  await row(page, '代码审查').click();
  const runs = detail(page).getByRole('region', { name: '用它开的会话' }), lines = runs.getByRole('listitem');
  await expect(lines).toHaveCount(5);
  await runs.scrollIntoViewIfNeeded();
  await expect(lines.nth(1)).toContainText('由「修登录超时」派出');
  const facts = lines.nth(1).locator('.shell-session-meta');
  await expect(facts).toContainText('跑了 6 分钟 · 2 轮');
  expect(await facts.evaluate(element => [element.scrollWidth - element.clientWidth, element.scrollHeight - element.clientHeight])).toEqual([0, 0]);
  expect(await main(page).evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  for (const name of ['看登录超时的改动', '看重试的改动']) await lines.getByRole('button', { name: `停止会话 ${name}` }).click();
  await expect(lines.getByRole('button', { name: /^停止/ })).toHaveCount(0);
  await lines.getByLabel('看价格表的改动 会话菜单').first().click();
  await page.getByRole('menuitem', { name: '归档' }).click();
  await expect(lines.filter({ hasText: '看价格表的改动' })).toContainText('已归档');
  await lines.getByRole('button', { name: '看重试的改动 Claude Code' }).click();
  await expect(main(page)).toHaveCount(0);
});

test('on a phone the list of an agent\'s sessions turns its pages from one line @phone-390-only', async ({ page }) => {
  await open(page, runsWorld(24));
  await row(page, '代码审查').click();
  const runs = detail(page).getByRole('region', { name: '用它开的会话' });
  const range = runs.getByText(/^第 .* 条$/), back = runs.getByRole('button', { name: '上一页' }), next = runs.getByRole('button', { name: '下一页' });
  await next.tap();
  await expect(range).toHaveText('第 11–20 条，共 28 条');
  const middles = await Promise.all([range, back, next].map(async part => {
    const { y, height } = (await part.boundingBox())!;
    return y + height / 2;
  }));
  expect(Math.max(...middles) - Math.min(...middles)).toBeLessThan(2);
  expect(await main(page).evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  await back.tap();
  await expect(range).toHaveText('第 1–10 条，共 28 条');
});

test('the opening message fits @phone-390-only', async ({ page }) => {
  const { opening, openings } = opens;
  await open(page, { ...drafted, workspaces: spaces, agentDrafts: [{ ...drafted.agentDrafts[0], opening, openings }], agents: [opens] });
  await list(page).getByRole('button', { name: '继续编辑' }).click();
  await side(page, '智能体内容').click();
  const place = async (name: string) => (await box(page, name).boundingBox())!, title = content(page).getByRole('heading', { name: '名字', exact: true });
  const { width } = await place('名字');
  for (const [at, name] of ['默认开场消息', 'polyforge 的开场消息', '网关 的开场消息'].entries()) {
    const label = (await content(page).locator('.agents-openings > div > span').nth(at).boundingBox())!, field = await place(name);
    expect(label.y + label.height).toBeLessThanOrEqual(field.y);
    expect(field.width).toBeCloseTo(width, 0);
  }
  await fits(page);
  await content(page).getByRole('button', { name: '＋ 给一个项目单独写' }).tap();
  await expect(page.getByRole('menu', { name: '给哪个项目写？' }).getByRole('menuitem').first()).toBeInViewport({ ratio: 1 });
  await page.keyboard.press('Escape');
  await title.scrollIntoViewIfNeeded();

  await editor(page).getByRole('button', { name: '返回列表' }).click();
  await page.getByRole('button', { name: '会话导航', exact: true }).tap();
  await page.getByRole('button', { name: '在 gmi-ws 新建会话' }).tap();
  const menu = page.getByRole('menu', { name: '新建会话' }), projects = menu.locator('.agent-menu-projects').getByRole('menuitem');
  await menu.getByRole('menuitem', { name: '代审', exact: true }).tap();
  await expect(projects).toHaveText(['polyforge用默认的开场消息', '网关看限流配置。']);
  const box390 = (await menu.boundingBox())!;
  expect(box390.x).toBeGreaterThanOrEqual(0);
  expect(box390.x + box390.width).toBeLessThanOrEqual(390);
  expect(await menu.evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  for (const row of await projects.all()) {
    await row.scrollIntoViewIfNeeded();
    await expect(row).toBeInViewport({ ratio: 1 });
  }
  await fits(page);
});

test('on a phone an agent has its own handover lines @phone-390-only', async ({ page }) => {
  await open(page, { ...drafted, hostHandover: { megabytes: 0 } });
  const sent = changes(page), out = '请输入 100 到 100000 之间的整数，填 0 就不看这一条。';
  async function lines(within: typeof detail, refusal: string, saved: object) {
    const messages = line(page, '消息条数', within), size = line(page, '文件大小（MB）', within);
    await expect(messages).toHaveAttribute('placeholder', '跟随主机（1800）');
    await expect(size).toHaveAttribute('placeholder', '跟随主机（不看）');
    await expect(within(page).getByRole('combobox', { name: '会话自动交接' }).locator('option:checked')).toHaveText('跟随主机设置');
    await messages.fill('99');
    await messages.press('Enter');
    await expect(within(page).getByRole('alert')).toHaveText(refusal);
    await fits(page);
    const [left, right] = await within(page).locator('.agents-lines input').evaluateAll(fields => fields.map(field => field.getBoundingClientRect().toJSON()));
    expect([left!.y, right!.right <= 390]).toEqual([right!.y, true]);
    await messages.fill('3000');
    await messages.press('Enter');
    await expect.poll(() => sent.at(-1)).toEqual(saved);
    await expect(messages).toHaveValue('3000');
    await fits(page);
  }
  await row(page, '代码审查').click();
  await lines(detail, out, { action: 'change', id: 'review', change: { handover: { messages: 3000 } } });
  await detail(page).getByRole('button', { name: '返回列表' }).click();
  await list(page).getByRole('button', { name: '继续编辑' }).click();
  await side(page, '智能体内容').click();
  await lines(content, `没存上：${out}`, { action: 'draft-change', id: 'reviewer', change: { handover: { messages: 3000 } } });
});

test('the models of an agent fit @phone-390-only', async ({ page }) => {
  const chain = [{ harness: 'claude', model: { id: 'claude-opus-5-5' }, effort: 'xhigh' }, { harness: 'pi', model: { id: 'glm-5.3', provider: 'gw' } }, { harness: 'antigravity' }];
  await open(page, { ...drafted, agents: [{ id: 'chain', name: '审 PR', note: '', prompt: '审。', models: chain }], agentDrafts: [{ ...drafted.agentDrafts[0], models: chain }] });
  async function check(within: typeof detail, name: string) {
    for (const scale of [1, 1.5]) {
      await setScale(page, scale);
      for (const rank of ['首选', '备用 1', '备用 2']) {
        const parts = [...await model(page, rank, within).getByRole('combobox').all(), ...await model(page, rank, within).getByRole('button').all()];
        expect(parts).toHaveLength(rank === '首选' ? 4 : 5);
        for (const part of parts) {
          const { x, width } = (await part.boundingBox())!;
          expect([x >= 0, x + width <= 390]).toEqual([true, true]);
        }
      }
      await fits(page);
      await models(page, within).scrollIntoViewIfNeeded();
      await shot(page, `手机-${name}-${scale}`);
    }
    await setScale(page, 1);
    await models(page, within).getByRole('button', { name: '上移备用 2' }).tap();
    await expect(model(page, '备用 1', within).locator('option:checked').first()).toHaveText('Antigravity');
    await add(page, '加一个备用', within).tap();
    await expect(model(page, '备用 3', within).getByRole('combobox', { name: 'Harness' })).toBeEnabled();
    await fits(page);
  }
  await row(page, '审 PR').click();
  await check(detail, '智能体页');
  await detail(page).getByRole('button', { name: '返回列表' }).click();
  await list(page).getByRole('button', { name: '继续编辑' }).click();
  await side(page, '智能体内容').click();
  await check(content, '编辑页');
});

test('the project filter fits @phone-390-only', async ({ page }) => {
  const world = runsWorld(24), name = 'a-project-with-quite-a-long-name-of-its-own';
  const workspaces = { list: [{ ...spaces.list[0]!, bindings: [{ profile: 'gmi', projects: [name, '网关'] }] }, ...spaces.list.slice(1)] };
  await open(page, { ...world, workspaces, sessions: world.sessions.map((row, at) =>
    row.agent && row.cwd === '/fixture/work' ? { ...row, agent: { ...row.agent, project: at % 2 ? `gmi/${name}` : 'gmi/网关' } } : row) });
  await row(page, '代码审查').click();
  const runs = detail(page).getByRole('region', { name: '用它开的会话' }), filter = runs.getByRole('combobox', { name: '项目' });
  for (const option of ['全部项目', `gmi-ws · ${name}`]) {
    await filter.selectOption(option);
    const title = (await runs.getByRole('heading').boundingBox())!, box = (await filter.boundingBox())!;
    expect(Math.abs(title.y + title.height / 2 - box.y - box.height / 2)).toBeLessThan(2);
    expect(title.height).toBeLessThan(30);
    expect(box.x).toBeGreaterThanOrEqual(title.x + title.width);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    await fits(page);
  }
  await expect(runs.getByRole('listitem').first()).toContainText(name);
});
