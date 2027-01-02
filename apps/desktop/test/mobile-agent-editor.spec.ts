// carries: packages/ui/src/session/agents/*, packages/ui/src/session/agents/page/*, packages/ui/src/kit/library/*, packages/ui/src/kit/Pager.tsx, packages/ui/src/kit/pager.css, packages/ui/src/kit/page-range.ts, packages/ui/src/kit/SplitEditor.tsx, packages/ui/src/kit/split-editor.css, packages/ui/src/kit/mobile-shell.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/pages/ListedSession.tsx, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { add, box, button, changes, content, detail, drafted, editor, follow, kind, line, lines, list, main, message, model, models, openMenu, opens, prepare,
  presetAgents, refuseWrites, row, runs, runsWorld, shown, spaces, stacked, told, world } from './agents-fixture.ts';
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
  await expect(row(page, '联络员')).toBeVisible({ timeout: 30_000 });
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
  for (const title of ['名称', '说明', '提示词']) await expect(content(page).getByRole('heading', { name: title, exact: true })).toBeVisible();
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
  await box(page, '名称').fill('审 PR');
  await side(page, '和 AI 聊').click();
  await expect(content(page).getByRole('alert')).toHaveText('保存失败：主机没有回应。');
  await expect(side(page, '智能体内容')).toHaveAttribute('aria-selected', 'true');
  await expect(box(page, '名称')).toHaveValue('审 PR');
  await allow();
  await side(page, '和 AI 聊').click();
  await expect(message(page)).toBeVisible();
});

test('on a phone an agent lists its sessions, which stop, open and archive from there @phone-390-only', async ({ page }) => {
  await open(page, runsWorld());
  await row(page, '查线上日志').click();
  await (await openMenu(page, '查线上报错')).first().press('Escape');
  await detail(page).getByRole('button', { name: '返回列表' }).click();
  await row(page, '代码审查').click();
  const stop = async (name: string) => {
    await lines(page).getByRole('button', { name: `停止会话 ${name}` }).tap();
    await expect(lines(page).getByRole('button', { name: /^停止/ })).toHaveCount(0);
  };
  await expect(lines(page)).toHaveCount(4);
  await stop('看重试的改动');
  await kind(page, '会话派发的').tap();
  await expect(lines(page)).toHaveText([/由「修登录超时」派发$/]);
  const facts = lines(page).locator('.shell-session-meta');
  await expect(facts).toContainText('运行 6 分钟 · 2 轮');
  expect(await facts.evaluate(element => [element.scrollWidth - element.clientWidth, element.scrollHeight - element.clientHeight])).toEqual([0, 0]);
  expect(await main(page).evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  await stop('看登录超时的改动');
  await kind(page, '我创建的').tap();
  await (await openMenu(page, '旧的 1')).first().press('Escape');
  await (await openMenu(page, '看价格表的改动')).filter({ hasText: '归档' }).click();
  await expect(lines(page).filter({ hasText: '看价格表的改动' })).toContainText('已归档');
  await lines(page).getByRole('button', { name: '看重试的改动 Claude Code' }).click();
  await expect(main(page)).toHaveCount(0);
});

test('on a phone the list of an agent\'s sessions turns its pages from one line @phone-390-only', async ({ page }) => {
  await open(page, runsWorld(24));
  await row(page, '代码审查').click();
  const range = runs(page).getByText(/^第 .* 条$/), back = runs(page).getByRole('button', { name: '上一页' }), next = runs(page).getByRole('button', { name: '下一页' });
  await next.tap();
  await expect(range).toHaveText('第 11–20 条，共 27 条');
  const middles = await Promise.all([range, back, next].map(async part => {
    const { y, height } = (await part.boundingBox())!;
    return y + height / 2;
  }));
  expect(Math.max(...middles) - Math.min(...middles)).toBeLessThan(2);
  expect(await main(page).evaluate(element => element.scrollWidth - element.clientWidth)).toBe(0);
  await back.tap();
  await expect(range).toHaveText('第 1–10 条，共 27 条');
});

test('the opening message fits @phone-390-only', async ({ page }) => {
  const { opening, openings } = opens;
  await open(page, { ...drafted, workspaces: spaces, agentDrafts: [{ ...drafted.agentDrafts[0], opening, openings }], agents: [opens] });
  await list(page).getByRole('button', { name: '继续编辑' }).click();
  await side(page, '智能体内容').click();
  const place = async (name: string) => (await box(page, name).boundingBox())!, title = content(page).getByRole('heading', { name: '名称', exact: true });
  const { width } = await place('名称');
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
  await expect(projects).toHaveText(['polyforge使用默认开场消息', '网关看限流配置。']);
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

test('a long name of a workspace leaves room for the opening message @phone-390-only', async ({ page }) => {
  const name = 'workspace-with-quite-a-long-name-of-its-own-and-more';
  await open(page, { agents: [opens], workspaces: { list: [{ ...spaces.list[1]!, name }] } });
  await row(page, '代审').tap();
  const said = detail(page).getByRole('region', { name: '开场消息', exact: true }), line = said.locator('summary').filter({ hasText: 'polyforge' });
  await line.scrollIntoViewIfNeeded();
  const [whole, place, preview] = await Promise.all([line, line.locator('small'), line.locator('span')].map(async part => (await part.boundingBox())!));
  expect(preview!.width).toBeGreaterThan(80);
  expect(place!.x + place!.width).toBeLessThanOrEqual(preview!.x);
  expect(preview!.x + preview!.width).toBeLessThanOrEqual(whole!.x + whole!.width);
  await fits(page);
});

test('on a phone an agent has its own handover lines @phone-390-only', async ({ page }) => {
  await open(page, { ...drafted, hostHandover: { megabytes: 0 } });
  const sent = changes(page), out = '请输入 100 到 100000 之间的整数，填 0 就不看这一条。';
  async function lines(within: typeof detail, refusal: string, saved: object) {
    const messages = line(page, '消息条数', within), size = line(page, '文件大小（MB）', within);
    await expect(messages).toHaveAttribute('placeholder', '跟随主机（1800）');
    await expect(size).toHaveAttribute('placeholder', '跟随主机（不限）');
    await expect(within(page).getByRole('combobox', { name: '自动交接' }).locator('option:checked')).toHaveText('跟随主机设置');
    await messages.fill('99');
    await messages.press('Enter');
    await expect(within(page).getByRole('alert')).toHaveText(refusal);
    await fits(page);
    const [above, below] = await Promise.all([messages, size].map(async field => (await field.boundingBox())!));
    expect([above!.x, above!.width]).toEqual([below!.x, below!.width]);
    expect(above!.x + above!.width).toBeLessThanOrEqual(390);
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
  await lines(content, `保存失败：${out}`, { action: 'draft-change', id: 'reviewer', change: { handover: { messages: 3000 } } });
});

test('the models of an agent fit @phone-390-only', async ({ page }) => {
  const chain = [{ harness: 'claude', model: { id: 'claude-opus-5-5' }, effort: 'xhigh' }, { harness: 'pi', model: { id: 'glm-5.3', provider: 'gw' } }, { harness: 'antigravity' }];
  await open(page, { ...drafted, agents: [{ id: 'chain', name: '审 PR', note: '', prompt: '审。', models: chain }], agentDrafts: [{ ...drafted.agentDrafts[0], models: chain }] });
  const left: Parameters<typeof shown>[1] = [['首选', 'Claude Code', 'Opus 5.5', '极高'], ['备用 1', 'Pi', 'glm-5.3 · 网关', follow], ['备用 2', 'Codex', follow, follow]];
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
    await model(page, '备用 3', within).getByRole('combobox', { name: 'Harness' }).selectOption('Codex');
    await shown(page, [['首选', 'Claude Code', 'Opus 5.5', '极高'], ['备用 1', 'Antigravity', follow, follow], ['备用 2', 'Pi', 'glm-5.3 · 网关', follow], ['备用 3', 'Codex', follow, follow]], within);
    await models(page, within).getByRole('button', { name: '删除备用 1' }).tap();
    await shown(page, left, within);
    await fits(page);
  }
  await row(page, '审 PR').click();
  await check(detail, '智能体页');
  await detail(page).getByRole('button', { name: '返回列表' }).click();
  await list(page).getByRole('button', { name: '继续编辑' }).click();
  await side(page, '智能体内容').click();
  await check(content, '编辑页');
  await editor(page).getByRole('button', { name: '保存', exact: true }).tap();
  await expect(editor(page)).toHaveCount(0);
  await page.reload();
  for (const name of ['审 PR', '代审']) {
    await row(page, name).click();
    await shown(page, left);
    await detail(page).getByRole('button', { name: '返回列表' }).click();
  }
  await row(page, '审 PR').click();
  await button(page, '编辑').tap();
  await side(page, '智能体内容').click();
  await models(page, content).getByRole('button', { name: '删除备用 2' }).tap();
  await editor(page).getByRole('button', { name: '保存', exact: true }).tap();
  await told(page, '已保存。');
});

test('the project filter fits @phone-390-only', async ({ page }) => {
  const world = runsWorld(24), name = 'a-project-with-quite-a-long-name-of-its-own';
  const workspaces = { list: [{ ...spaces.list[0]!, bindings: [{ profile: 'gmi', projects: [name, '网关'] }] }, ...spaces.list.slice(1)] };
  await open(page, { ...world, workspaces, sessions: world.sessions.map((row, at) =>
    row.agent && row.cwd === '/fixture/work' ? { ...row, agent: { ...row.agent, project: at % 2 ? `gmi/${name}` : 'gmi/网关' } } : row) });
  await row(page, '代码审查').click();
  const filter = runs(page).getByRole('combobox', { name: '项目' });
  for (const option of ['全部项目', `gmi-ws · ${name}`]) {
    await filter.selectOption(option);
    const title = (await runs(page).getByRole('heading').boundingBox())!, box = (await filter.boundingBox())!;
    expect(Math.abs(title.y + title.height / 2 - box.y - box.height / 2)).toBeLessThan(2);
    expect(title.height).toBeLessThan(30);
    expect(box.x).toBeGreaterThanOrEqual(title.x + title.width);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    await fits(page);
  }
  await expect(lines(page).first()).toContainText(name);
});

test('the sessions heading keeps one line at the largest font, and the four parts are in order @phone-390-only', async ({ page }) => {
  const seed = runsWorld(347, 1260), title = '把登录超时和重试一起修好，再把相关的说明都改到和代码一致，最后把每一条测试都跑一遍，全部通过后再告诉我';
  await open(page, { ...seed, clientState: { uiFontSizeHighDpi: '18' }, agents: [...presetAgents, { ...opens, prompt: '审。' }],
    sessions: seed.sessions.map(row => row.id === 'parent' ? { ...row, name: title } : row) });
  await row(page, '代码审查').tap();
  await expect(kind(page, '我创建的')).toHaveText('我创建的 350');
  await expect(kind(page, '会话派发的')).toHaveText('会话派发的 1261');
  await kind(page, '会话派发的').tap();
  await expect(lines(page).first()).toContainText(`由「${title}」派发`);
  await expect(lines(page)).toHaveCount(10);
  const parts = await Promise.all([runs(page).getByRole('heading'), kind(page, '我创建的'), kind(page, '会话派发的'), runs(page).getByRole('combobox', { name: '项目' })]
    .map(async part => (await part.boundingBox())!));
  for (const [at, { x, y, width, height }] of parts.entries()) {
    expect(Math.abs(y + height / 2 - parts[0]!.y - parts[0]!.height / 2)).toBeLessThan(2);
    expect(x + width).toBeLessThanOrEqual(parts[at + 1]?.x ?? 390 - 12);
  }
  expect(parts[0]!.height).toBeLessThan(40);
  expect(parts[3]!.width).toBeGreaterThan(70);
  await fits(page);
  await detail(page).getByRole('button', { name: '返回列表' }).tap();
  await row(page, '代审').tap();
  await stacked(page);
});

test('sessions may start it by themselves @phone-390-only', async ({ page }) => {
  await open(page, drafted);
  const apart = async (within: typeof detail) => {
    await fits(page);
    const region = within(page).getByRole('region', { name: '怎么用', exact: true }), rows = region.locator('.agents-share');
    expect(await region.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
    const box = (await region.boundingBox())!;
    for (const toggle of await region.getByRole('switch').all()) {
      const { x, width } = (await toggle.boundingBox())!;
      expect(x).toBeGreaterThanOrEqual(box.x);
      expect(x + width).toBeLessThanOrEqual(box.x + box.width);
    }
    const bounds = await rows.evaluateAll(all => all.map(row => [row, ...row.querySelectorAll('*')].map(element => element.getBoundingClientRect())
      .reduce((all, { top, bottom }) => ({ top: Math.min(all.top, top), bottom: Math.max(all.bottom, bottom) }), { top: Infinity, bottom: -Infinity })));
    expect(bounds.length).toBeGreaterThan(1);
    for (const [at, { top }] of bounds.slice(1).entries()) expect(bounds[at]!.bottom).toBeLessThanOrEqual(top);
  };
  await fits(page);
  await shot(page, '手机-列表');
  await row(page, '代码审查').tap();
  const toggle = (within: typeof detail) => within(page).getByRole('switch', { name: /^允许会话调用/ });
  await expect(toggle(detail)).toBeChecked();
  await apart(detail);
  await toggle(detail).scrollIntoViewIfNeeded();
  await shot(page, '手机-详情');
  await toggle(detail).tap();
  await expect(toggle(detail)).not.toBeChecked();

  await detail(page).getByRole('button', { name: '返回列表' }).tap();
  await list(page).getByRole('button', { name: '继续编辑' }).tap();
  await side(page, '智能体内容').tap();
  await expect(toggle(content)).not.toBeChecked();
  await apart(content);
  await toggle(content).scrollIntoViewIfNeeded();
  await shot(page, '手机-编辑页');
  await toggle(content).tap();
  await expect(toggle(content)).toBeChecked();
});

test('updates unsaved list and AI editing tags on a phone without squeezing the name @phone-390-only', async ({ page }) => {
  await open(page, {});
  await expect.poll(async () => {
    const streams = await (await page.request.get('/__fixture/streams')).json() as Record<string, { topics?: string[] }>[];
    return streams.some(stream => Object.values(stream).some(({ topics }) => topics?.includes('library/agent')));
  }, { timeout: 5_000 }).toBe(true);

  const reviewPrompt = presetAgents.find(item => item.id === 'review')!.prompt;
  expect((await page.request.post('/__fixture/agent-draft', {
    data: { id: 'review', create: true, draft: { editing: 'running' } },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/agent', kind: 'copy.changed' },
  })).ok()).toBe(true);

  const savedWrap = list(page).locator('.library-row-wrap', { has: page.getByRole('button', { name: /^代码审查/ }) });
  const runningTag = savedWrap.getByRole('button', { name: 'AI 正在编辑', exact: true });
  await expect(runningTag).toBeVisible();
  await fits(page);
  await shot(page, '手机-智能体-AI正在编辑');
  const [nameBox, rowBox, tagBox] = await Promise.all([
    row(page, '代码审查').locator('strong').boundingBox(),
    row(page, '代码审查').boundingBox(),
    runningTag.boundingBox(),
  ]);
  expect(nameBox!.width).toBeGreaterThanOrEqual(48);
  expect(tagBox!.x >= rowBox!.x + rowBox!.width - 1 || tagBox!.y >= rowBox!.y + rowBox!.height - 1).toBe(true);
  expect(tagBox!.x + tagBox!.width).toBeLessThanOrEqual(390);

  expect((await page.request.post('/__fixture/agent-draft', {
    data: { id: 'review', draft: { editing: 'awaiting' } },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/agent', kind: 'copy.changed' },
  })).ok()).toBe(true);
  const awaitingTag = savedWrap.getByRole('button', { name: '等你回答', exact: true });
  await expect(awaitingTag).toBeVisible();
  await awaitingTag.tap();
  await expect(editor(page)).toBeVisible();
  await editor(page).getByRole('button', { name: '返回列表' }).tap();
  await expect(editor(page)).toHaveCount(0);

  expect((await page.request.post('/__fixture/agent-draft', {
    data: { id: 'review', draft: { prompt: `${reviewPrompt}\n手机修改。`, editing: 'running' } },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/agent', kind: 'copy.changed' },
  })).ok()).toBe(true);
  const unsavedRegion = list(page).getByRole('region', { name: '未保存' });
  await expect(unsavedRegion.getByRole('button', { name: 'AI 正在编辑', exact: true })).toBeVisible();
  await expect(savedWrap.locator('.library-editing-tag')).toHaveCount(0);
  await fits(page);

  expect((await page.request.post('/__fixture/agent-draft', {
    data: { id: 'review', draft: { prompt: reviewPrompt, editing: null } },
  })).ok()).toBe(true);
  expect((await page.request.post('/__fixture/publish', {
    data: { topic: 'library/agent', kind: 'copy.changed' },
  })).ok()).toBe(true);
  await expect(unsavedRegion).toHaveCount(0);
  await expect(savedWrap.locator('.library-editing-tag')).toHaveCount(0);
});
