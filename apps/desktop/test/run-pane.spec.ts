// carries: packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/RunCards.tsx, packages/ui/src/execution/TicketConversation.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/useSessionPane.tsx, apps/desktop/test/run-world.ts, packages/ui/src/execution/RunFlyout.tsx, packages/ui/src/execution/run-client.ts, packages/ui/src/execution/**, packages/ui/src/workspace/StepSettings.tsx, packages/ui/src/execution/butler-client.ts, packages/ui/src/execution/run-pane.css, packages/ui/src/kit/model-controls.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/test/butler-fixture.mjs, packages/ui/src/workitem/WorkItemParts.tsx
// 运行态 on a desktop: the top bar's count of what waits for the owner, the cards of the running tickets, which one's
// conversation stands under them, a filter per project, and the detail of a card that has not run. The fake host answers
// the butler and run routes (test/butler-fixture.mjs); run-world.ts builds tickets in any state.
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { broadcast, cardOf, composer, conversation, longHistory, openPane as openWorld, pane, shot as themes, stepCell, stepFlyout, thread, tool, world } from './run-world.ts';
import type { Ticket } from './run-world.ts';

const catalogs = {
  pi: [{ id: 'glm-5.3', name: 'GLM 5.3', provider: 'zai', efforts: ['off', 'low', 'medium', 'high'] },
    { id: 'deepseek-flash', name: 'DeepSeek Flash', provider: 'deepseek', efforts: ['off'] }],
  claude: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['low', 'medium', 'high'] }],
};

async function openPane(page: Page, butler: Record<string, unknown> | true = true, attention = 3, harnessCatalogs: Record<string, unknown> = catalogs) {
  expect((await page.request.post('/__fixture/reset', { data: { butler, settings: { cells: [], harnessCatalogs } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  if (attention) {
    await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText(String(attention));
    await expect(tool(page)).toHaveAttribute('aria-description', new RegExp(`${attention} 件待你处理`));
  } else await expect(tool(page).locator('.shell-tool-attention-count')).toHaveCount(0);
  if (await tool(page).getAttribute('aria-expanded') !== 'true') await tool(page).click();
  await expect(pane(page)).toBeVisible();
}

async function shot(page: Page, info: TestInfo, name: string) {
  const path = process.env.RUN_PANE_SHOTS ? `${process.env.RUN_PANE_SHOTS}/${name}.png` : info.outputPath(`${name}.png`);
  await page.screenshot({ path });
}

const writes = async (page: Page) => (await page.request.get('/__fixture/butler')).json() as Promise<Record<string, unknown>[]>;

test.use({ viewport: { width: 1440, height: 980 } });
test.describe.configure({ timeout: 60_000 });

test('所有卡片宽度都是 180：桌面所有卡片一样宽且内容不溢出', async ({ page }, info) => {
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: [
    { key: 'wi:default:wi_run475', wi: 'wi_run475', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#475', goal: '等你回答的票', status: 'awaiting_answer', group: 'waiting' },
    { key: 'wi:default:wi_run473', wi: 'wi_run473', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#473', goal: '运行中的票', status: 'running', group: 'running', step: 'review' },
    { key: 'wi:default:wi_run88', wi: 'wi_run88', profile: 'default', workspace: '/fixture/work', project: 'sandbox',
      slug: 'sandbox#88', goal: '登录页修复', status: 'running', group: 'running', step: 'verification' },
    { key: 'wi:default:wi_queue', wi: 'wi_queue', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#476', goal: '排队的票', status: 'queued', group: 'queued', waiting: 'waiting' },
    { key: 'task:default:task_wide', taskId: 'task_wide', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      goal: '很长的任务目标，用来检查卡片窄的时候是否换行', status: 'running', group: 'running' },
  ], failures: [] } }));
  const butler = { rows: [{ cell: 'default', project: 'polyforge', pending: [] }], cards: [], analyses: [] };
  await openPane(page, butler, 1);
  const cards = pane(page).getByRole('region', { name: '运行卡片' });
  const all = cards.locator('.run-card');
  await expect(all).toHaveCount(5);
  const widths = await all.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().width));
  for (const width of widths) expect(width).toBeCloseTo(180, 1);
  expect(new Set(widths.map(width => Math.round(width))).size).toBe(1);
  const overflow = await all.evaluateAll(nodes => nodes.map(node => {
    const box = node.getBoundingClientRect();
    const meta = node.querySelector('.run-card-meta') as HTMLElement;
    return {
      card: node.scrollWidth - node.clientWidth,
      meta: meta.scrollWidth - meta.clientWidth,
      outside: [...node.querySelectorAll('.work-status, .run-card-meta small')].filter(part => {
        const partBox = part.getBoundingClientRect();
        return partBox.left < box.left - 0.5 || partBox.right > box.right + 0.5;
      }).map(part => part.textContent),
    };
  }));
  expect(overflow).toEqual(Array.from({ length: 5 }, () => ({ card: 0, meta: 0, outside: [] })));
  await expect(all.first().locator('.run-card-title')).toHaveCSS('-webkit-line-clamp', '2');
  await shot(page, info, 'desktop-cards-180');
});

test('the running cards and a filter per project; the conversation under them stays', async ({ page }, info) => {
  await openPane(page);
  const cards = pane(page).getByRole('region', { name: '运行卡片' });
  const running = pane(page).getByRole('region', { name: '运行中' });
  const waiting = pane(page).getByRole('region', { name: '等你处理' });
  await expect(running.getByRole('button', { name: /^polyforge#473/ })).toBeVisible();
  await expect(running.getByRole('button', { name: /sandbox#88/ })).toBeVisible();
  await expect(waiting.getByRole('heading')).toHaveText('等你处理（3）');
  await expect(running.getByRole('heading')).toHaveText('运行中（2）');
  await expect(cards.getByRole('region', { name: '排队中' })).toHaveCount(0);
  // The title badge is all three groups' rows, not only the ticket/task cards.
  await expect(pane(page).getByRole('tab', { name: /^运行态/ }).locator('.side-tab-count')).toHaveText('5');
  await shot(page, info, 'desktop-cards');
  const title = running.getByRole('button', { name: /^polyforge#473/ }).locator('.run-card-title');
  await expect.soft(title).toHaveCSS('-webkit-line-clamp', '2');
  expect.soft(await title.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  const waitingCard = waiting.getByRole('button', { name: /^polyforge#480/ });
  await expect.soft(waitingCard.locator('.work-status')).toHaveCSS('white-space', 'nowrap', { timeout: 1500 });
  await expect.soft(cards.getByRole('combobox', { name: '按项目筛选' })).toHaveCount(0, { timeout: 1500 });

  const tabs = cards.getByRole('group', { name: '按项目筛选' });
  await expect(tabs).toBeVisible({ timeout: 1500 });
  expect((await tabs.boundingBox())!.y).toBeLessThan((await cards.locator('.run-strip').first().boundingBox())!.y);
  await expect(tabs.getByRole('button')).toHaveText(['全部 5', 'polyforge 4', 'sandbox 1']);

  // A project tab only filters the cards.
  const all = tabs.getByRole('button', { name: /^全部/ });
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  await tabs.getByRole('button', { name: /^sandbox/ }).click();
  await expect(cards.getByRole('button', { name: /polyforge#/ })).toHaveCount(0);
  await expect(conversation(page).getByRole('heading', { name: '管家底层接口' })).toBeVisible();
  await expect(cards.getByRole('button', { name: /sandbox#88/ })).toBeVisible();
  await expect(all).toHaveAttribute('aria-pressed', 'false');
  await all.click();
  await expect(cards.getByRole('button', { name: /^polyforge#473/ })).toBeVisible();
});

test('step model and effort menus keep a row of height and stay in the viewport', async ({ page }) => {
  await openPane(page);
  await cardOf(page, 'polyforge#473').click();
  await stepCell(page, '审查').click();
  const review = stepFlyout(page).getByRole('region', { name: '步骤设置' }).locator('[data-step="review"]');
  await review.locator('summary', { hasText: '下次模型' }).click();
  const group = review.locator('.session-picker-group');
  await expect(group).toHaveCSS('display', 'flex');
  const tops = await group.locator('.session-option-anchor > .session-chip').evaluateAll(buttons =>
    buttons.map(button => Math.round(button.getBoundingClientRect().top)));
  expect(new Set(tops).size).toBe(1);
  for (const name of ['选择模型', '选择 Effort']) {
    await review.getByRole('button', { name }).click();
    const menu = page.locator('.session-option-menu');
    await expect(menu).toBeVisible();
    const box = (await menu.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(28);
    await expect(menu.getByRole('option').first()).toBeInViewport();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  }
});

test('a step model menu opened while the catalog loads moves to the roomier side unclipped', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/settings', async route => { await gate; await route.continue(); });
  const models = Array.from({ length: 8 }, (_, index) => ({
    id: index ? `claude-model-${index}` : 'claude-opus-5-5',
    name: index ? `Claude Model ${index}` : 'claude-opus-5-5',
    efforts: ['low', 'high'],
  }));
  await page.setViewportSize({ width: 1440, height: 500 });
  await openPane(page, true, 3, { pi: [], claude: models });
  await cardOf(page, 'polyforge#473').click();
  await stepCell(page, '审查').click();
  const review = stepFlyout(page).getByRole('region', { name: '步骤设置' }).locator('[data-step="review"]');
  await expect(review).toBeVisible();
  await review.locator('summary', { hasText: '下次模型' }).click();
  await page.locator('.step-flyout-set').evaluate(element => {
    element.closest('dialog')!.style.top = '0px';
    (element as HTMLElement).style.maxHeight = '110px';
    const row = element.querySelector('[data-step="review"]')!;
    element.scrollTop = row.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop + 5;
  });
  const picker = review.getByRole('button', { name: '选择模型' });
  const chip = (await picker.boundingBox())!;
  await picker.click();
  const menu = page.locator('.session-option-menu');
  await expect(menu.getByRole('option')).toHaveCount(1);
  const loading = (await menu.boundingBox())!;
  expect(loading.y + loading.height).toBeLessThanOrEqual(chip.y);
  release();
  await expect(menu.getByRole('option')).toHaveCount(8);
  await expect.poll(async () => (await menu.boundingBox())?.y ?? 0, { timeout: 2000 }).toBeGreaterThan(chip.y + chip.height);
  const settled = (await menu.boundingBox())!;
  expect(settled.height).toBeGreaterThan(loading.height);
  expect(settled.y).toBeGreaterThanOrEqual(0);
  expect(settled.y + settled.height).toBeLessThanOrEqual(500);
  expect(await menu.evaluate(element => element.scrollHeight <= element.clientHeight + 1)).toBe(true);
  await expect(menu.getByRole('option').last()).toBeInViewport();
});

test('a ticket waiting for its confirmation is a card like any other; its detail shows the brief, the review and the folded analysis, and one click submits it', async ({ page }, info) => {
  await openPane(page);
  const card = pane(page).getByRole('button', { name: /^polyforge#480/ });
  await expect(card).toContainText('删掉旧的任务页');
  await expect(card.locator('.run-card-brief')).toHaveCount(0);
  await expect(card).toContainText('等你确认');
  await card.click();
  const detail = page.getByRole('dialog', { name: '确认详情 polyforge#480' });
  const box = detail.getByRole('group', { name: '等你确认' });
  await expect(detail.locator('.work-prep-decision + details.run-analysis-fold')).toHaveCount(1);
  await expect(box.locator('.work-prep-brief')).toHaveText('做什么：删掉旧的任务页为什么：任务页并入了运行态做完后：界面只剩一套入口');
  await expect(box.getByRole('region', { name: '审查结论' })).toContainText('旧入口直接删，不留跳转。');
  await expect(box.getByRole('textbox')).toHaveCount(0);
  const conclusion = detail.locator('details.run-analysis-fold');
  await expect(conclusion).not.toHaveAttribute('open', '');
  await expect(conclusion.locator('summary')).toHaveText('分析结论');
  await shot(page, info, 'desktop-analysis');
  await conclusion.locator('summary').click();
  await expect(conclusion.locator('.run-analysis')).toContainText('建议：任务页的分析卡片挪进运行态。');
  await expect(conclusion.locator('.run-analysis')).not.toContainText('页面里没有旧入口');
  // The card leaves once the cards are read again.
  await box.getByRole('button', { name: '确认并开跑' }).click();
  await expect(page.getByRole('dialog', { name: '确认详情 polyforge#480' })).toHaveCount(0);
  await expect(card).toHaveCount(0);
  expect((await writes(page)).flatMap(write => write.prep ? [write.prep] : []))
    .toEqual([{ wi: 'wi_ana480', profile: 'default', workspace: '/fixture/work', action: 'submit' }]);
});

test('a submit refused after the ticket turned ready closes the card\'s detail and keeps the reason in a toast', async ({ page }) => {
  await openPane(page, { prepRefusal: '前置票 polyforge#479 还没完成' });
  await pane(page).getByRole('button', { name: /^polyforge#480/ }).click();
  await page.getByRole('dialog', { name: '确认详情 polyforge#480' }).getByRole('button', { name: '确认并开跑' }).click();
  await expect(page.getByText('polyforge#480 没有跑起来，可到工单页查看并重试：前置票 polyforge#479 还没完成')).toBeVisible();
  await expect(page.getByRole('dialog', { name: '确认详情 polyforge#480' })).toHaveCount(0);
  await expect(pane(page).getByRole('button', { name: /^polyforge#480/ })).toHaveCount(0);
});

test('a host whose butlers\' questions cannot be read says so in the panel and counts nothing', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { butler: { refuse: '管家服务未启动。', cards: [], analyses: [] } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  if (await tool(page).getAttribute('aria-expanded') !== 'true') await tool(page).click();
  await expect(pane(page).getByRole('alert').filter({ hasText: '无法读取票管家的提问：管家服务未启动。' })).toBeVisible();
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveCount(0);
});

test('面板按等你处理、运行中、排队中三组列出卡片和本组张数，空组不显示', async ({ page }) => {
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: [
    { key: 'wi:default:wi_wait', wi: 'wi_wait', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#475', goal: '等你回答的票', status: 'awaiting_answer', group: 'waiting' },
    { key: 'wi:default:wi_run', wi: 'wi_run', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#473', goal: '运行中的票', status: 'running', group: 'running', step: 'review' },
    { key: 'wi:default:wi_queue', wi: 'wi_queue', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#476', goal: '排队的票', status: 'queued', group: 'queued', waiting: 'waiting' },
  ], failures: [] } }));
  const butler = { rows: [{ cell: 'default', project: 'polyforge', pending: [] }], cards: [], analyses: [] };
  await openPane(page, butler, 1);
  const waiting = pane(page).getByRole('region', { name: '等你处理' });
  const running = pane(page).getByRole('region', { name: '运行中' });
  const queued = pane(page).getByRole('region', { name: '排队中' });
  await expect(waiting.getByRole('heading')).toHaveText('等你处理（1）');
  await expect(running.getByRole('heading')).toHaveText('运行中（1）');
  await expect(queued.getByRole('heading')).toHaveText('排队中（1）');
  await expect(waiting.getByRole('button', { name: /polyforge#475/ })).toContainText('等你回答');
  await expect(running.getByRole('button', { name: /polyforge#473/ })).toContainText('运行中');
  await expect(queued.getByRole('button', { name: /polyforge#476/ })).toContainText('排队中，等空位');
  // Only running and queued cards: the waiting group is not rendered.
  await page.unroute('**/api/polyforge/cards');
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: [
    { key: 'wi:default:wi_run', wi: 'wi_run', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#473', goal: '运行中的票', status: 'running', group: 'running' },
    { key: 'wi:default:wi_queue', wi: 'wi_queue', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#476', goal: '排队的票', status: 'queued', group: 'queued', waiting: 'taking' },
  ], failures: [] } }));
  await pane(page).getByRole('button', { name: '刷新运行态', exact: true }).click();
  await expect(pane(page).getByRole('region', { name: '等你处理' })).toHaveCount(0);
  await expect(pane(page).getByRole('region', { name: '运行中' }).getByRole('heading')).toHaveText('运行中（1）');
  await expect(pane(page).getByRole('region', { name: '排队中' }).getByRole('button', { name: /polyforge#476/ })).toContainText('正在开跑');
});

test('顶栏的数字与面板分组一致：红数含没有卡片的提问，蓝数只数运行中', async ({ page }) => {
  const at = '2026-12-08T10:10:00Z';
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: [
    { key: 'wi:default:wi_wait', wi: 'wi_wait', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#475', goal: '等你回答的票', status: 'awaiting_answer', group: 'waiting' },
    { key: 'wi:default:wi_run', wi: 'wi_run', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#473', goal: '运行中的票', status: 'running', group: 'running' },
  ], failures: [] } }));
  const butler = { rows: [
    { cell: 'default', project: 'polyforge', pending: [
      { id: 'q1', at, slug: 'polyforge#475', title: '这张票的问题', options: [] },
      { id: 'q2', at, slug: 'polyforge#470', title: '退回草稿的票的提问', options: [] },
    ] },
    { cell: 'default', project: 'sandbox', pending: [] },
  ], cards: [], analyses: [] };
  await openPane(page, butler, 2);
  await expect(tool(page).locator('.shell-tool-count')).toHaveText('1');
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('2');
  await expect(tool(page)).toHaveAccessibleDescription('1 个工单进行中，2 件待你处理');
  const waiting = pane(page).getByRole('region', { name: '等你处理' });
  await expect(waiting.getByRole('heading')).toHaveText('等你处理（2）');
  await expect(waiting.locator('.run-card')).toHaveCount(2);
  await expect(waiting.getByText('这张票的问题')).toHaveCount(0);
  await expect(waiting.getByText('退回草稿的票的提问')).toBeVisible();
});

test('面板关着时也订阅三类事件，其余变化每 60 秒定时重读一次 cards', async ({ page }) => {
  await page.clock.install();
  let phase: 'waiting' | 'running' = 'waiting';
  let reads = 0;
  await page.route('**/api/polyforge/cards', route => {
    reads++;
    return route.fulfill({ json: { cards: [phase === 'waiting'
      ? { key: 'wi:default:wi_ana', wi: 'wi_ana', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
        slug: 'polyforge#480', goal: '等你确认', status: 'awaiting_analysis', group: 'waiting' }
      : { key: 'wi:default:wi_ana', wi: 'wi_ana', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
        slug: 'polyforge#480', goal: '等你确认', status: 'running', group: 'running' }], failures: [] } });
  });
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  // At this width the panel opens on its own; close it, the top bar keeps counting.
  if (await tool(page).getAttribute('aria-expanded') === 'true') await tool(page).click();
  await expect(page.getByRole('complementary', { name: '运行态', exact: true })).toBeHidden();
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('1');
  await expect(tool(page).locator('.shell-tool-count')).toHaveCount(0);
  const initial = reads;
  // Other changes are read on the 60 s timer while the panel is closed.
  phase = 'running';
  await page.clock.fastForward(59_000);
  expect(reads).toBe(initial);
  await page.clock.fastForward(1_000);
  await expect.poll(() => reads).toBe(initial + 1);
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveCount(0);
  await expect(tool(page).locator('.shell-tool-count')).toHaveText('1');
  // Events refresh the closed panel's read too.
  const before = reads;
  phase = 'waiting';
  const channels = async () => {
    const streams = await (await page.request.get('/__fixture/streams')).json() as Record<string, { topics?: string[] }>[];
    return streams.flatMap(pageStream => Object.entries(pageStream).flatMap(([name, channel]) =>
      channel.topics?.some(topic => topic === 'host' || topic === 'mailbox/owner' || topic === 'wi/default/polyforge') ? [name] : []));
  };
  await expect.poll(async () => (await channels()).length).toBeGreaterThan(0);
  for (const [index, name] of (await channels()).entries()) {
    await page.request.post('/__fixture/broadcast', { data: { channel: name, event: { epoch: 'e', seq: reads + index + 1 } } });
  }
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('1');
});


test('没有本机运行记录的出错搁置卡说明情况并可打开工单', async ({ page }) => {
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: [
    { key: 'wi:default:wi_far9', wi: 'wi_far9', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#491', goal: '别处搁置的票', status: 'parked', group: 'waiting', reason: '项目映射已去掉' },
  ], failures: [] } }));
  await page.route('**/api/polyforge/runs/wi_far9?*', route => route.fulfill({ status: 404, json: { error: 'Run not open: wi_far9' } }));
  const butler = { rows: [{ cell: 'default', project: 'polyforge', pending: [] }], cards: [], analyses: [] };
  await openPane(page, butler, 1);
  const detail = conversation(page);
  await expect(detail.getByText('本机没有此工单的运行记录，没有可读的执行步骤。', { exact: true })).toBeVisible();
  await expect(detail.getByRole('button', { name: '打开工单' })).toBeVisible();
});

const alpha: Ticket = { wi: 'wi_a', slug: 'polyforge#500', goal: '登录页修复' };
const beta: Ticket = { wi: 'wi_b', slug: 'sandbox#600', goal: '备份提醒' };
const gamma: Ticket = { wi: 'wi_c', slug: 'docs#700', goal: '安装说明分页', waiting: true };

test('打了一半的字、光标、输入法和读到的位置：「等你处理」一组出现再消失都不变；停在最底下的继续停在最底下', async ({ page }) => {
  await longHistory(page, 'butler-wi_a');
  const state = world(alpha, beta, gamma);
  let cards = state.cards.slice(0, 2);
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards, failures: [] } }));
  await openWorld(page, state);
  const waiting = pane(page).getByRole('region', { name: '等你处理' });
  const show = async (count: number) => {
    cards = state.cards.slice(0, count);
    await broadcast(page);
    await expect(waiting).toHaveCount(count - 2);
  };
  await cardOf(page, 'polyforge#500').click();
  await composer(page).fill('打了一半');
  const row = thread(page).getByText('第 21 条记录', { exact: true });
  await row.evaluate(node => node.scrollIntoView({ block: 'center' }));
  await composer(page).evaluate((box: HTMLTextAreaElement) => { box.focus(); box.setSelectionRange(2, 2); box.dataset.same = 'yes'; });
  const top = async () => Math.round((await row.boundingBox())!.y);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  const read = await top();
  const kept = async (text: string, caret: number) => {
    await expect(composer(page)).toBeFocused();
    await expect(composer(page)).toHaveValue(text);
    expect(await composer(page).evaluate((box: HTMLTextAreaElement) => [box.selectionStart, box.selectionEnd, box.dataset.same])).toEqual([caret, caret, 'yes']);
    expect(Math.abs(await top() - read)).toBeLessThanOrEqual(1);
  };
  await kept('打了一半', 2);
  await show(3);
  await kept('打了一半', 2);
  await show(2);
  await kept('打了一半', 2);
  // An input method at work: the group comes and goes under its unfinished word.
  const input = await page.context().newCDPSession(page);
  await input.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
  await composer(page).evaluate(box => box.addEventListener('compositionend', () => { (box as HTMLElement).dataset.ended = 'yes'; }));
  await show(3);
  await show(2);
  await kept('打了ni一半', 4);
  expect(await composer(page).evaluate(box => (box as HTMLElement).dataset.ended)).toBeUndefined();
  await input.send('Input.insertText', { text: '你' });
  await expect(composer(page)).toHaveValue('打了你一半');
  // At the very end the last message stays the last one in sight.
  await thread(page).evaluate(box => { box.scrollTop = box.scrollHeight; });
  const left = () => thread(page).evaluate(box => Math.round(box.scrollHeight - box.scrollTop - box.clientHeight));
  for (const count of [3, 2]) { await show(count); await expect.poll(left).toBeLessThanOrEqual(1); }
});

test('换到别的票再回来、关掉面板再打开：没发出的字还在，选中的票不变', async ({ page }) => {
  await openWorld(page, world(alpha, beta));
  await composer(page).fill('先别合并');
  await cardOf(page, 'sandbox#600').click();
  await expect(conversation(page).getByRole('heading', { name: '备份提醒' })).toBeVisible();
  await expect(composer(page)).toHaveValue('');
  await cardOf(page, 'polyforge#500').click();
  await expect(composer(page)).toHaveValue('先别合并');
  await cardOf(page, 'sandbox#600').click();
  await composer(page).fill('那张');
  await stepCell(page, '构建').click();
  await expect(stepFlyout(page)).toBeVisible();
  await tool(page).click();
  await expect(pane(page)).toBeHidden();
  await tool(page).click();
  await expect(composer(page)).toHaveValue('那张');
  await expect(stepFlyout(page)).toHaveCount(0);
});

/** Tells the page that wi_a's butler is now `ticket`. */
async function butlerIs(page: Page, state: ReturnType<typeof world>, ticket: Record<string, unknown>) {
  const rows = [{ ...state.rows[0], ticket: { ...state.rows[0]!.ticket, ...ticket } }];
  await page.route('**/api/butler?wi=wi_a', route => route.fulfill({ json: { rows, handoverThreshold: 1 } }));
  await broadcast(page);
}

test('票管家换代：没发出的字和附件搬到新会话；新会话已有草稿就不动它', async ({ page }) => {
  const state = world(alpha, beta, gamma);
  await openWorld(page, state);
  await cardOf(page, 'polyforge#500').click();
  await composer(page).fill('打了一半');
  const files = conversation(page).getByRole('list', { name: '待发送附件' });
  await conversation(page).locator('input[type=file]').setInputFiles({ name: 'shot.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') });
  await expect(files.getByRole('listitem')).toHaveCount(1);
  await butlerIs(page, state, { generation: 2, sessionId: 'butler-wi_b' });
  await expect(composer(page)).toHaveValue('打了一半');
  await expect(files.getByRole('listitem')).toHaveCount(1);
  // Handed over once more, to a session where something is typed already.
  await cardOf(page, 'docs#700').click();
  await composer(page).fill('原来的草稿');
  await cardOf(page, 'polyforge#500').click();
  await expect(composer(page)).toHaveValue('打了一半');
  await butlerIs(page, state, { generation: 3, sessionId: 'butler-wi_c' });
  await expect(composer(page)).toHaveValue('原来的草稿');
  await expect(files).toHaveCount(0);
});

test('票管家在跑、还没有会话编号：写正在打开，不报打不开', async ({ page }) => {
  const state = world(alpha);
  await openWorld(page, state);
  await expect(composer(page)).toBeEnabled();
  await butlerIs(page, state, { sessionId: undefined });
  await expect(conversation(page).getByRole('status').filter({ hasText: '正在打开票管家会话…' })).toBeVisible();
  await expect(conversation(page).getByRole('alert')).toHaveCount(0);
  await butlerIs(page, state, {});
  await expect(composer(page)).toBeEnabled();
});

test('另一个 AIHub 的同号草稿票有提问：点那一行去工单页，不选中本 AIHub 在跑的那张', async ({ page }) => {
  const state = world(alpha, beta);
  const question = { id: 'q9', at: '2026-12-23T10:00:00Z', slug: 'polyforge#500', title: '另一个 AIHub 的提问', options: [] };
  await openWorld(page, { ...state, rows: [...state.rows, { cell: 'other', project: 'polyforge', pending: [question] }] });
  await cardOf(page, 'sandbox#600').click();
  await pane(page).getByRole('button', { name: /另一个 AIHub 的提问/ }).click();
  await expect(page.getByRole('region', { name: '工单详情', exact: true })).toBeVisible();
  await tool(page).click();
  await expect(conversation(page).getByRole('heading', { name: '备份提醒' })).toBeVisible();
});

test('默认选「等你处理」第一张在跑过的票，没有就选「运行中」第一张；没有票时写一句，没有按钮；空的一组连标题都没有', async ({ page }) => {
  const confirm = { ...world({ wi: 'wi_z', slug: 'polyforge#1' }).cards[0]!, status: 'awaiting_analysis', group: 'waiting' };
  await openWorld(page, { ...world(alpha, gamma), cards: [confirm, ...world(alpha, gamma).cards] });
  await expect(conversation(page).getByRole('heading', { name: '安装说明分页' })).toBeVisible();
  await expect(cardOf(page, 'docs#700')).toHaveAttribute('aria-pressed', 'true');
  await expect(cardOf(page, 'polyforge#500')).toHaveAttribute('aria-pressed', 'false');
  await openWorld(page, world(alpha, beta));
  await expect(conversation(page).getByRole('heading', { name: '登录页修复' })).toBeVisible();
  await expect(pane(page).getByText('等你处理')).toHaveCount(0);
  await openWorld(page, { ...world(alpha), cards: [] });
  const body = pane(page).getByRole('tabpanel');
  await expect(body).toHaveText('现在没有在跑的票');
  await expect(body.getByRole('button')).toHaveCount(0);
  await themes(page, 'RUN_SHOTS', 'desktop-empty');
});

test('选过之后来了新卡片不跳；这张票没读到时还留着；它结束了才按默认重选；左右键在一排里移动', async ({ page }) => {
  const state = world(alpha, beta, gamma);
  let reply: { cards: unknown[]; failures: unknown[] } = { cards: state.cards.slice(0, 2), failures: [] };
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: reply }));
  await openWorld(page, state);
  const heading = (name: string) => conversation(page).getByRole('heading', { name });
  await cardOf(page, 'sandbox#600').click();
  await expect(heading('备份提醒')).toBeVisible();
  reply = { cards: state.cards, failures: [] };
  await broadcast(page);
  await expect(cardOf(page, 'docs#700')).toBeVisible();
  await expect(heading('备份提醒')).toBeVisible();
  await page.keyboard.press('ArrowLeft');
  await expect(cardOf(page, 'polyforge#500')).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(cardOf(page, 'sandbox#600')).toBeFocused();
  await expect(heading('备份提醒')).toBeVisible();
  // The host could not read its project: that is no end.
  await composer(page).fill('打了一半');
  reply = { cards: [state.cards[0], state.cards[2]], failures: [{ profile: 'default', project: 'sandbox', reason: '读不到' }] };
  await broadcast(page);
  await expect(cardOf(page, 'sandbox#600')).toHaveCount(0);
  await expect(composer(page)).toBeFocused();
  await expect(composer(page)).toHaveValue('打了一半');
  reply = { cards: [state.cards[0], state.cards[2]], failures: [] };
  await broadcast(page);
  await expect(heading('安装说明分页')).toBeVisible();
  // A project without a card says so; the conversation is another project's and stays.
  await pane(page).getByRole('button', { name: /^sandbox/ }).click();
  await expect(pane(page).getByText('sandbox 没有在跑的票')).toBeVisible();
  await expect(heading('安装说明分页')).toBeVisible();
});

test('从工单页按票号打开面板：直接选中那张票', async ({ page }) => {
  const row = { id: 'wi_a', slug: 'polyforge#500', project: 'polyforge', profile: 'default', status: 'running', goal: '登录页修复', bundle_name: 'develop', updatedAt: '2026-12-23T10:00:00Z' };
  await page.route('**/api/polyforge/work-items**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/work-items')
    ? { pairs: [{ profile: 'default', project: 'polyforge' }], items: [row] } : { item: { ...row, content: '# 登录页修复' } } }));
  await openWorld(page, world(alpha, gamma));
  await expect(conversation(page).getByRole('heading', { name: '安装说明分页' })).toBeVisible();
  await tool(page).click();
  await page.getByRole('button', { name: '工单入口', exact: true }).click();
  await page.getByRole('region', { name: '工单列表', exact: true }).getByRole('button', { name: /#500/ }).click();
  await page.getByRole('button', { name: '打开运行工单' }).click();
  await expect(conversation(page).getByRole('heading', { name: '登录页修复' })).toBeVisible();
  await expect(cardOf(page, 'polyforge#500')).toHaveAttribute('aria-pressed', 'true');
});

test('窄窗口：步骤浮框盖住一部分面板但不出界', async ({ page }) => {
  await openWorld(page, world(alpha));
  await page.setViewportSize({ width: 720, height: 900 });
  if (!await pane(page).isVisible()) await tool(page).click();
  await stepCell(page, '构建').click();
  const box = (await stepFlyout(page).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(12);
  expect(box.width).toBeGreaterThanOrEqual(300);
  expect(box.x + box.width).toBeLessThanOrEqual(720 - 12);
});
