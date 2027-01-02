// carries: packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/TicketConversation.tsx, packages/ui/src/execution/StepFlyout.tsx, apps/desktop/test/run-world.ts, packages/ui/src/execution/RunFlyout.tsx, packages/ui/src/execution/QueueTab.tsx, packages/ui/src/execution/run-pane.css, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css, apps/desktop/test/butler-fixture.mjs, packages/ui/src/workitem/WorkItemParts.tsx, packages/ui/src/execution/**
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { button, expectFinger, expectTaps, missed } from './finger-target.ts';
import { signIn } from './page-fixture.ts';
import { cards as twinCards, openTwins, showSession, showTool } from './twin-world.ts';
import { ask, at, broadcast, cardOf, catalogs, composer, conversation, dagDevelopHeader, expectCountCorners, filterOf, headOf, hubRows, hubs, hubTab, hubWorld, longHistory, openPane, pane, panelTitle, pickProject, queueCard, queueWorld, shot, stepCell, stepFlyout, steps, tool, toQueue, toRunning, wokenRun, world, writes } from './run-world.ts';

test.describe.configure({ timeout: 60_000 });

test('手机卡片排成网格：一样宽、不超过 180，不超出容器', async ({ page, request }) => {
  const butler = { rows: [{ cell: 'default', project: 'polyforge', pending: [] }], analyses: [] };
  expect((await request.post('/__fixture/reset', { data: { butler, settings: { cells: [], harnessCatalogs: catalogs } } })).ok()).toBe(true);
  const cards = [
    { key: 'wi:default:wi_take', wi: 'wi_take', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#474', workflow: 'develop', workflowVersion: '20261231.1', stepCount: 6, status: 'paused', group: 'running', goal: '停下的票' },
    { key: 'wi:default:wi_wait', wi: 'wi_wait', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#476', workflow: 'develop', workflowVersion: '20261231.1', stepCount: 6, status: 'wrapping', group: 'running', goal: '收尾的票' },
    { key: 'wi:default:wi_run', wi: 'wi_run', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#473', workflow: 'develop', workflowVersion: '20261231.1', status: 'running', group: 'running', step: 'review', stepIndex: 2, stepCount: 6, goal: '运行票' },
  ];
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards, failures: [] } }));
  await signIn(page);
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveCount(0);
  if (await tool(page).getAttribute('aria-expanded') !== 'true') await tool(page).click();
  const region = pane(page).getByRole('region', { name: '运行卡片' });
  await expect(region.getByRole('region', { name: '卡住了，等你' })).toHaveCount(0);
  const running = region.getByRole('region', { name: '运行中' });
  await expect(running.getByRole('button', { name: /polyforge#473/ })).toContainText('运行中');
  await expect(running.getByRole('button', { name: /polyforge#473/ })).toHaveAccessibleName(/^开发，运行中，第 2 \/ 6 步 · 审查，polyforge#473 运行票$/);
  const all = region.locator('.run-card');
  await expect(all).toHaveCount(3);
  const widths = await all.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().width));
  for (const width of widths) { expect(width).toBeGreaterThanOrEqual(160); expect(width).toBeLessThanOrEqual(180.1); }
  const [left, right] = await Promise.all([running.getByRole('button').nth(0).boundingBox(), running.getByRole('button').nth(1).boundingBox()]);
  expect(right!.y).toBe(left!.y);
  expect(new Set(widths.map(width => Math.round(width))).size).toBe(1);
  const strip = (await running.locator('.run-strip').boundingBox())!;
  for (const width of widths) expect(width).toBeLessThanOrEqual(strip.width + 0.5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  const { width } = page.viewportSize()!;
  if (process.env.RUN_PANE_SHOTS && width === 360) await page.screenshot({ path: `${process.env.RUN_PANE_SHOTS}/phone-cards-180.png` });
});

test('手机上设置读不了的项目：两个页签都写原因和到电脑上清掉，不超出屏幕，不出打不开的「打开项目设置」', async ({ page }) => {
  const state = world({ wi: 'wi_s', slug: 'sandbox#88' });
  await openPane(page, { ...state, rows: [...state.rows,
    { cell: 'default', project: 'polyforge', pending: [], unread: { reason: 'Invalid', unknown: ['butler.project', 'workflows.develop.step.verification.old'],
      file: '/var/lib/polyforge/station/config/projects/default/polyforge.json' } }] });
  for (const name of ['运行卡片', '队列卡片']) {
    if (name === '队列卡片') await toQueue(page);
    const line = pane(page).getByRole('region', { name }).getByRole('status').filter({ hasText: 'polyforge：项目设置里有不认识的项 butler.project、' });
    await expect(line).toContainText('修复前此项目的工单不会执行。请在电脑上打开项目设置清除。文件：/var/lib/polyforge/station/config/projects/default/polyforge.json');
    await expect(line.getByRole('button')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    if (process.env.RUN_PANE_SHOTS && page.viewportSize()!.width === 360) await page.screenshot({ path: `${process.env.RUN_PANE_SHOTS}/unread-${name === '运行卡片' ? 'run' : 'queue'}-360.png` });
  }
});

test('the attention count sits at the top right of the 在跑的工作流 button, the running count at the bottom right', async ({ page }) => {
  await expectCountCorners(page);
});

test('the cards fill the screen; a project picked in its AIHub\'s menu filters them', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { butler: true, settings: { cells: [], harnessCatalogs: catalogs } } })).ok()).toBe(true);
  await signIn(page);
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('2');
  await tool(page).click();
  const { width, height } = page.viewportSize()!;
  const box = (await pane(page).boundingBox())!;
  expect(box.x).toBeLessThanOrEqual(1);
  expect(box.width).toBeGreaterThanOrEqual(width - 1);
  if (process.env.RUN_PANE_SHOTS && width === 360) await page.screenshot({ path: `${process.env.RUN_PANE_SHOTS}/phone-pane.png` });

  const cards = pane(page).getByRole('region', { name: '运行卡片' });
  const running = pane(page).getByRole('region', { name: '运行中' });
  const job = running.getByRole('button', { name: /polyforge#473/ });
  await expect.soft(cards.getByRole('combobox', { name: '按项目筛选' })).toHaveCount(0, { timeout: 1500 });
  await expect.soft(pane(page).getByRole('button', { name: /polyforge#475/ }).locator('.work-status'))
    .toHaveCSS('white-space', 'nowrap', { timeout: 1500 });
  const sub = job.locator('.run-card-sub');
  await expect.soft(sub).toHaveCSS('white-space', 'normal');
  expect.soft(await sub.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const strip = running.locator('.run-strip');
  expect((await job.boundingBox())!.width).toBeLessThanOrEqual((await strip.boundingBox())!.width);
  await expect(conversation(page)).toHaveCount(0);
  const tabs = cards.getByRole('group', { name: '按项目筛选' });
  await expect(tabs).toBeVisible({ timeout: 1500 });
  const tabsBox = (await tabs.boundingBox())!;
  expect(tabsBox.x + tabsBox.width).toBeLessThanOrEqual(width);
  expect(tabsBox.y + tabsBox.height).toBeLessThanOrEqual((await strip.boundingBox())!.y);
  await pickProject(cards, 'default', 'sandbox');
  await expect(cards.getByRole('button', { name: /sandbox#88/ })).toBeVisible();
  await expect(job).toHaveCount(0);
  await pickProject(cards, 'default', 'polyforge');
  await expect(cards.getByRole('button', { name: /sandbox#88/ })).toHaveCount(0);
  for (const tab of await tabs.getByRole('button').all()) await expectFinger(tab, { box: 30, reach: 38, font: '13px' });
});

test('手机上每个 AIHub 一个下拉：标签和每一行都点得准，不出屏幕', async ({ page }) => {
  const wide = [{ ...hubs[0]!, projects: [...hubs[0]!.projects, 'internal-developer-platform-documentation-and-much-more'] }, ...hubs.slice(1)];
  await openPane(page, { ...hubWorld(), rows: hubRows(wide) }, [], wide);
  await toQueue(page);
  const cards = pane(page).getByRole('region', { name: '队列卡片' }), filter = filterOf(cards), tabs = await filter.getByRole('button').all();
  await expect(filter.getByRole('button')).toHaveText(['全部 6', 'acme-engineering 5', 'lab 1', '内置 0']);
  for (const tab of tabs) await expectFinger(tab, { box: 30, reach: 38, font: '13px' });
  await expectTaps(tabs, 38);
  expect(new Set(await Promise.all(tabs.map(async tab => (await tab.boundingBox())!.y))).size).toBeLessThanOrEqual(2);
  const acme = hubTab(cards, 'acme');
  await acme.tap();
  const options = filter.locator('label'), menu = page.locator('.choice-select-popup');
  for (const option of await options.all()) await expectFinger(option, { box: 40 });
  const box = (await menu.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  await options.last().tap();
  await expect(menu).toHaveCount(0);
  await expect(acme).toHaveText('acme-engineering · mobile-gateway 3');
});

test('长名字：先缩短 AIHub 名、再缩短项目名，数字和箭头总在；短的 AIHub 名后面不留空', async ({ page }) => {
  const long = 'a-very-long-aihub-name-of-32-cha', wide = 'internal-developer-platform-documentation-and-much-more';
  const names = [{ name: long, projects: ['mobile-gateway-service', wide] }, { name: 'gmi', projects: ['a', 'b'] }, { name: `${long.slice(0, 31)}b`, projects: ['only'] }];
  await openPane(page, { ...world(), rows: hubRows(names).map((row, index) => index ? row : { ...row, unread: { reason: '读不出来' } }) }, [], names);
  const cards = pane(page).getByRole('region', { name: '运行卡片' }), [tab, short, one] = [`${long}`, 'gmi', names[2]!.name].map(hub => hubTab(cards, hub));
  const { width } = page.viewportSize()!;
  const cut = (part: string) => tab!.locator(part).evaluate(node => node.scrollWidth > node.clientWidth);
  const whole = async () => {
    const right = (await tab!.boundingBox())!;
    expect(right.x + right.width).toBeLessThanOrEqual(width);
    for (const part of ['small', 'svg']) {
      const inner = (await tab!.locator(part).boundingBox())!;
      expect(inner.width).toBeGreaterThan(5);
      expect(inner.x + inner.width).toBeLessThanOrEqual(right.x + right.width);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
  };
  await expect(tab!).toHaveAttribute('title', long);
  await expect(one!).toHaveAttribute('title', names[2]!.name);
  await expect(short!).toHaveAttribute('title', 'gmi');
  await whole();
  await pickProject(cards, long, 'mobile');
  await expect(tab!).toHaveAttribute('title', `${long} · mobile-gateway-service`);
  expect([await cut('span'), await cut('b')]).toEqual([true, false]);
  await whole();
  await pickProject(cards, long, 'internal');
  await expect(tab!).toHaveAttribute('title', `${long} · ${wide}`);
  expect([await cut('span'), await cut('b')]).toEqual([true, true]);
  expect((await tab!.locator('span').boundingBox())!.width).toBeGreaterThan(30);
  await whole();
  await pickProject(cards, 'gmi', 'a');
  expect(await short!.locator('span').evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return node.getBoundingClientRect().width - range.getBoundingClientRect().width;
  })).toBeLessThanOrEqual(3);
});

const question = { id: 'q1', at: at(1), slug: 'wi_a', step: 'build', title: '发布前要跑冒烟测试吗？', body: '我的建议：跑一遍。',
  options: [{ id: 'yes', label: '跑一遍', recommended: true }, { id: 'no', label: '直接发布' }] };

test('点卡片进整页对话，步骤条在顶部；「‹」回到卡片页，焦点回到那张卡片；按钮高 32、能点到 44', async ({ page }) => {
  await longHistory(page, 'butler-wi_a');
  const narrow = page.viewportSize()!.width === 360;
  await openPane(page, world({ wi: 'wi_a', waiting: true, pending: [question] }, { wi: 'wi_b', slug: 'sandbox#600', goal: '备份提醒' }));
  if (narrow) await shot(page, 'phone-1-cards');
  await expect(cardOf(page, 'polyforge#500')).not.toHaveAttribute('aria-pressed');
  await cardOf(page, 'polyforge#500').tap();
  const back = conversation(page).getByRole('button', { name: '返回卡片列表' });
  await expect(back).toBeFocused();
  await expect(pane(page).getByRole('region', { name: '运行卡片' })).toBeHidden();
  await expect(panelTitle(page, '运行中的工作流')).toBeHidden();
  const [panel, page0, cell] = await Promise.all([pane(page).boundingBox(), conversation(page).boundingBox(), stepCell(page, '构建').boundingBox()]);
  expect(Math.abs(page0!.y - panel!.y)).toBeLessThanOrEqual(1);
  expect(page0!.height).toBeGreaterThanOrEqual(panel!.height - 1);
  expect(cell!.y + cell!.height).toBeLessThan(panel!.y + 170);
  await expect(ask(conversation(page), /冒烟测试/)).toBeInViewport();
  if (narrow) await shot(page, 'phone-2-conversation');
  for (const target of [back, ...await conversation(page).locator('.run-conv-tools > button, .run-conv-tools summary, .butler-ask button').all()]) await expectFinger(target, button);
  for (const cell of await conversation(page).locator('.run-conv-steps button').all()) expect((await cell.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await composer(page).evaluate(box => parseFloat(getComputedStyle(box).fontSize))).toBeGreaterThanOrEqual(16);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  await ask(conversation(page), /冒烟测试/).getByRole('button', { name: '按建议：跑一遍' }).tap();
  await expect(ask(conversation(page), /冒烟测试/)).toHaveCount(0);
  await back.tap();
  await expect(conversation(page)).toHaveCount(0);
  await expect(cardOf(page, 'polyforge#500')).toBeFocused();
});

test('手机上提问里很长的链接换行，不出屏幕', async ({ page }) => {
  const link = `https://example.org/${'a'.repeat(180)}`;
  await openPane(page, world({ wi: 'wi_a', waiting: true, pending: [{ ...question, title: `看一下 ${link}\n报告在 ${link}` }] }));
  await cardOf(page, 'polyforge#500').tap();
  const box = ask(conversation(page), /看一下/);
  await expect(box).toBeVisible();
  await expect.poll(() => box.evaluate(node => {
    const log = node.closest('.run-asks')!;
    return [node.getBoundingClientRect().right <= innerWidth, node.scrollWidth - node.clientWidth, log.scrollWidth - log.clientWidth];
  })).toEqual([true, 0, 0]);
});

test('步骤浮框占满屏，能改这一步的模型；关掉后焦点回到那一格', async ({ page }) => {
  await openPane(page, world({ wi: 'wi_a', changes: [{ kind: 'step.started', step: 'build', session: 'step-review', model: 'claude:claude-opus-5-5:high' }] }));
  await cardOf(page, 'polyforge#500').tap();
  await stepCell(page, '审查').tap();
  const box = stepFlyout(page);
  await expect(box).toHaveAccessibleName('审查');
  const { width, height } = page.viewportSize()!;
  const full = (await box.boundingBox())!;
  expect([full.x, full.y]).toEqual([0, 0]);
  expect(full.width).toBeGreaterThanOrEqual(width - 1);
  expect(full.height).toBeGreaterThanOrEqual(height - 1);
  await box.getByRole('button', { name: /^下一轮/ }).tap();
  await box.getByRole('button', { name: '选择 Harness', exact: true }).tap();
  await page.getByRole('option', { name: 'Claude Code', exact: true }).tap();
  await box.getByRole('button', { name: '选择模型', exact: true }).tap();
  await page.getByRole('option', { name: /Opus 5\.5/ }).tap();
  await expect(box.getByRole('status').filter({ hasText: '已保存，下一次派发起生效' })).toBeVisible();
  expect((await writes(page)).map(({ wi, step, action, models }) => ({ wi, step, action, models }))).toEqual([
    { wi: 'wi_a', step: 'review', action: 'models', models: [{ harness: 'claude', model: 'claude-opus-5-5' }] }]);
  expect(await missed(box)).toEqual([]);
  if (width === 360) await shot(page, 'phone-4-step-settings');
  await box.getByRole('button', { name: '关闭步骤浮框' }).tap();
  await expect(box).toHaveCount(0);
  await expect(stepCell(page, '审查')).toBeFocused();
  await stepCell(page, '构建').tap();
  await expect(box).toContainText('正在写 syncFactory 的测试。');
  if (width === 360) await shot(page, 'phone-3-step');
});

test('手机上审单元时审查也亮着，点开是它的会话', async ({ page }) => {
  await page.route('**/api/polyforge/runs/wi_a?*', route => route.fulfill({ json: wokenRun('wi_a',
    [{ kind: 'step.started', step: 'build', session: 'step-build', model: 'claude:claude-opus-5-5:high' }],
    { review: { session: 'step-review', live: true, model: 'pi:zai/glm-5.3:medium' } }) }));
  await openPane(page, world({ wi: 'wi_a' }));
  await cardOf(page, 'polyforge#500').tap();
  const review = stepCell(page, '审查'), word = review.locator('small');
  await expect(stepCell(page, '构建')).toHaveAttribute('data-state', 'running');
  await expect(review).toHaveAttribute('data-state', 'awake');
  await expect(word).toHaveText('在审单元');
  const [cell, text] = [(await review.boundingBox())!, (await word.boundingBox())!];
  expect(text.x).toBeGreaterThanOrEqual(cell.x);
  expect(text.x + text.width).toBeLessThanOrEqual(cell.x + cell.width);
  expect(text.height).toBeLessThan(24);
  const { width, height } = page.viewportSize()!;
  if (width === 412) await shot(page, 'phone-1-strip');
  await review.tap();
  const box = stepFlyout(page), full = (await box.boundingBox())!;
  expect([full.x, full.y, full.width >= width - 1, full.height >= height - 1]).toEqual([0, 0, true, true]);
  await expect(box).toHaveAccessibleName('审查');
  await expect(box.getByRole('region', { name: '步骤记录', exact: true })).toContainText('正在写 syncFactory 的测试。');
  if (width === 412) await shot(page, 'phone-2-flyout');
});

test('正在看的票结束了：回到卡片页，写它已结束 @phone-390-only', async ({ page }) => {
  const state = world({ wi: 'wi_a' }, { wi: 'wi_b', slug: 'sandbox#600', goal: '备份提醒' });
  let { cards } = state;
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards, failures: [] } }));
  await openPane(page, state);
  await cardOf(page, 'polyforge#500').tap();
  await expect(composer(page)).toBeVisible();
  cards = cards.slice(1);
  await broadcast(page);
  await expect(conversation(page)).toHaveCount(0);
  await expect(pane(page).getByRole('status').filter({ hasText: 'polyforge#500 已结束，可在工单页查看记录' })).toBeVisible();
  await expect(cardOf(page, 'sandbox#600')).toBeVisible();
  await shot(page, 'phone-5-ended');
  await cardOf(page, 'sandbox#600').tap();
  await conversation(page).getByRole('button', { name: '返回卡片列表' }).tap();
  await expect(pane(page).getByText('已结束，可在工单页查看记录')).toHaveCount(0);
  await cardOf(page, 'sandbox#600').tap();
  cards = [{ ...cards[0]!, status: 'draft', group: 'queue' }];
  await broadcast(page);
  const moved = pane(page).getByRole('status').filter({ hasText: 'sandbox#600 已不在运行，请在「工单队列」查看' });
  await expect(moved).toBeVisible();
  await toQueue(page);
  await toRunning(page);
  await expect(moved).toHaveCount(0);
  const [draft] = cards;
  cards = state.cards.slice(1);
  await broadcast(page);
  await cardOf(page, 'sandbox#600').tap();
  cards = [draft!];
  await broadcast(page);
  await expect(moved).toBeVisible();
  await pane(page).getByRole('button', { name: /^关闭(运行中的工作流|工单队列)$/ }).tap();
  await expect(pane(page)).toBeHidden();
  await tool(page).tap();
  await expect(pane(page).getByText('暂无运行中的工作流')).toBeVisible();
  await expect(moved).toHaveCount(0);
});

test('队列：开聊把话填进会话，确认只提交一次；按钮高 32、能点到 44，不出界', async ({ page }) => {
  await openPane(page, { ...queueWorld() });
  const { width } = page.viewportSize()!, queue = pane(page).getByRole('region', { name: '队列卡片' });
  await expect(queue).toBeVisible();
  for (const target of await pane(page).locator('.queue-card .desktop-button, .run-project-tab').filter({ visible: true }).all()) {
    await expectFinger(target, await target.evaluate(node => node.matches('.run-project-tab')) ? { box: 30, reach: 38 } : button);
    const box = (await target.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(width);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  await expect(queueCard(page, 'polyforge#611').locator('.desktop-button')).toHaveCount(0);
  await expect(queueCard(page, 'polyforge#612').locator('.desktop-button')).toHaveText(['执行']);
  if (width === 360) await shot(page, 'phone-1-states');
  await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 409,
    json: { ok: false, outcome: 'refused', stage: 'before_ready', error: 'polyforge#633 的验收缺 AC2 的命令' } }), { times: 1 });
  const card = queueCard(page, 'polyforge#633'), confirm = card.getByRole('button', { name: '确认并执行' });
  const { title, number, tags, acts } = await headOf(card);
  expect(acts).toHaveLength(2);
  expect(acts[1]!.top).toBe(acts[0]!.top);
  expect(acts[1]!.left).toBeGreaterThan(acts[0]!.right);
  expect(acts[0]!.bottom).toBeLessThanOrEqual(title.top);
  for (const part of [number, ...tags]) expect(acts[0]!.left >= part.right || acts[0]!.top >= part.bottom).toBe(true);
  await confirm.tap();
  await expect(card.getByRole('alert')).toHaveText('未开始执行：polyforge#633 的验收缺 AC2 的命令');
  await card.evaluate(node => node.scrollIntoView({ block: 'center' }));
  if (width === 360) await shot(page, 'phone-3-refused');
  await confirm.tap();
  await expect(card).toContainText('正在启动');
  expect(await writes(page)).toEqual([{ prep: { wi: 'wi_ask', profile: 'default', workspace: '/fixture/work', action: 'submit', approve: true } }]);
  const choice = page.getByRole('dialog', { name: '选择会话开聊' });
  await expect(queueCard(page, 'polyforge#654').locator('.desktop-button')).toHaveText(['核对通过，关工单']);
  await queueCard(page, 'sandbox#91').getByRole('button', { name: '再聊聊 sandbox#91' }).tap();
  await expect(choice).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(choice).toBeHidden();
  await queueCard(page, 'polyforge#634').getByRole('button', { name: '开聊 polyforge#634' }).tap();
  await expect(choice.getByText('要聊的工单：polyforge#634。只列工作空间「work」的会话；新会话用主机默认模型。', { exact: true })).toBeVisible();
  await choice.getByRole('button', { name: /Pi 历史/ }).tap();
  await expect(pane(page)).toBeHidden();
  await expect(page.getByLabel('消息', { exact: true })).toHaveValue(/^用聊票技能和我聊 polyforge#634：/);
});

test('队列是空的 @phone-390-only', async ({ page }) => {
  await openPane(page, { ...queueWorld(), cards: [] });
  const go = pane(page).getByRole('button', { name: '去「工单队列」' });
  await expectFinger(go, button);
  await go.tap();
  await expect(pane(page).getByText('暂无待执行的工单')).toBeVisible();
  await shot(page, 'phone-2-empty');
});

test('same-named projects fit @phone-390-only', async ({ page }) => {
  const long = 'platform-engineering-tokyo-shared';
  const whole = async (parts: ReturnType<Page['locator']>) => {
    for (const part of await parts.all()) expect(await part.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  };
  const notice = page.locator('.work-notice');
  await openTwins(page);
  await showTool(page, '工单队列');
  const refs = pane(page).locator('.queue-card b');
  await expect(refs).toHaveText(['shop#12 · team', 'shop#12 · lab', 'legacy#1']);
  await whole(refs);
  await shot(page, 'twins-queue');
  await pane(page).getByRole('button', { name: /^legacy#1 / }).click();
  await expect(notice.getByRole('alert')).toHaveText('工单 legacy#1 在已停用的工作空间「旧后台」里。先在电脑上到「设置 › 工作空间」启用它，再打开。');
  await expect(pane(page)).toBeHidden();
  await whole(notice);
  await shot(page, 'twins-disabled');
  await showSession(page, /elsewhere/, '随便问问');
  await tool(page, '工单队列').click();
  await page.getByRole('button', { name: 'shop#12', exact: true }).first().click();
  await expect(notice.getByRole('button')).toHaveText(['team', 'lab']);
  await whole(notice);
  await shot(page, 'twins-asked');

  const named = twinCards.filter(card => card.profile === 'lab').map(card => ({ ...card, key: `${card.key}:long`, profile: long }));
  await openPane(page, { analyses: [], runs: {}, rows: hubRows([{ name: 'team', projects: ['shop'] }, { name: long, projects: ['shop'] }]),
    cards: [...named, { ...named[0]!, key: 'running', group: 'running', status: 'running', workflow: 'develop', step: 'build', stepIndex: 2, stepCount: 6 }] },
    [], [{ name: 'team', projects: ['shop'] }, { name: long, projects: ['shop'] }]);
  for (const [name, show, locator] of [
    ['running', toRunning, () => pane(page).locator('.run-card[data-card="running"] .run-card-sub:visible')],
    ['queue', toQueue, () => pane(page).locator('.queue-card b:visible')],
  ] as const) {
    await show(page);
    await expect(locator().first()).toContainText(long);
    await whole(pane(page).locator(name === 'running' ? '.run-card-name:visible, .run-card-sub:visible' : '.queue-card b:visible'));
    await shot(page, `twins-long-${name}`);
  }
});

test('手机宽下步骤图切为竖排、无横向溢出、每格高 >= 44px 且可展开流水线单元进度', async ({ page }) => {
  const lane = { project: 'polyforge', header: dagDevelopHeader };
  const state: Record<string, unknown> & { runs: Record<string, unknown> } = world({
    wi: 'wi_mob',
    slug: 'polyforge#720',
    goal: '手机竖排步骤图',
    card: { step: 'build', stepIndex: 1, stepCount: 6 },
  });
  state.runs = {
    wi_mob: {
      hub: 'default',
      project: 'polyforge',
      run: { wi: 'wi_mob', step: 'build', round: 1, session: 'step-build', lane, status: 'active', awaiting: 'session' },
      members: { agents: {}, butler: '', woken: { review: { session: 'step-review', live: true } } },
      ledger: [
        { seq: 1, at: at(0), change: { kind: 'run.opened', lane, settings: {} } },
        { seq: 2, at: at(1), change: { kind: 'step.started', step: 'build', session: 'step-build' } },
      ],
      pipelines: [{
        progress: 'artifacts/build/units.json',
        steps: ['build', 'review'],
        status: 'ok',
        units: [
          { id: 'u1', label: '单元 1', step: 'review', state: 'running' },
          { id: 'u2', label: '单元 2', step: 'build', state: 'waiting', waiting_for: ['u1'] },
        ],
      }],
    },
  };
  await openPane(page, state);
  await cardOf(page, 'polyforge#720').tap();
  await expect(steps(page)).toHaveAttribute('data-direction', 'TB');
  expect(await steps(page).evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0);
  for (const btn of await conversation(page).locator('.run-conv-steps button').all()) {
    expect((await btn.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  await conversation(page).locator('.run-pipe-toggle').tap();
  await expect(conversation(page).locator('.wf-pipe-grid')).toContainText('单元 1');
  await expect(conversation(page).locator('.wf-pipe-grid')).toContainText('等待 单元 1');
  expect((await conversation(page).locator('.run-conv-body').boundingBox())!.height).toBeGreaterThan(100);
  await stepCell(page, '审查').tap();
  await expect(stepFlyout(page)).toHaveAccessibleName('审查');
});
