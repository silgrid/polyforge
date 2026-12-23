// carries: packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/RunFlyout.tsx, packages/ui/src/execution/run-client.ts, packages/ui/src/execution/**, packages/ui/src/workspace/StepSettings.tsx, packages/ui/src/execution/butler-client.ts, packages/ui/src/execution/run-pane.css, packages/ui/src/kit/model-controls.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/test/butler-fixture.mjs, packages/ui/src/workitem/WorkItemParts.tsx
// 运行态 on a desktop: the top bar's count of what waits for the owner, the running cards, the run detail beside the
// panel (lane graph, step settings, rounds, the step agent, the log) and a filter per project. The fake host answers the butler and run routes (test/butler-fixture.mjs).
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';

const tool = (page: Page) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行态', exact: true });
const pane = (page: Page) => page.getByRole('complementary', { name: '运行态', exact: true });
const flyout = (page: Page) => page.getByRole('dialog', { name: /^运行详情/ });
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

test('the running cards and a filter per project; the panel holds no butler of its own', async ({ page }, info) => {
  await openPane(page);
  const cards = pane(page).getByRole('region', { name: '运行卡片' });
  const running = pane(page).getByRole('region', { name: '运行中' });
  const waiting = pane(page).getByRole('region', { name: '等你处理' });
  await expect(running.getByRole('button', { name: /^polyforge#473/ })).toBeVisible();
  await expect(running.getByRole('button', { name: /sandbox#88/ })).toBeVisible();
  await expect(waiting.locator('.run-group-count')).toHaveText('3 张');
  await expect(running.locator('.run-group-count')).toHaveText('2 张');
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
  const [head, projects] = await Promise.all([cards.locator('.run-cards-head').boundingBox(), tabs.boundingBox()]);
  expect(projects!.x).toBeGreaterThan(head!.x + head!.width / 2);
  expect(projects!.y).toBeLessThan((await cards.locator('.run-strip').first().boundingBox())!.y);
  await expect(tabs.getByRole('button')).toHaveText(['polyforge3', 'sandbox']);
  // Under the cards: no butler's status line, past sessions, model link or conversation.
  await expect(pane(page).getByText(/管家运行中|没有可用模型|第 \d+ 个会话/)).toHaveCount(0);
  await expect(pane(page).getByRole('button', { name: /去设置模型|历次会话|^手册$|^重启$/ })).toHaveCount(0);
  await expect(pane(page).getByRole('textbox')).toHaveCount(0);

  // A project tab only filters the cards.
  const all = cards.getByRole('button', { name: '全部卡片' });
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  await tabs.getByRole('button', { name: /^sandbox/ }).click();
  await expect(cards.getByRole('button', { name: /polyforge#/ })).toHaveCount(0);
  await expect(cards.getByRole('button', { name: /sandbox#88/ })).toBeVisible();
  await expect(all).toHaveAttribute('aria-pressed', 'false');
  await all.click();
  await expect(cards.getByRole('button', { name: /^polyforge#473/ })).toBeVisible();
});

test('a card opens the run detail on the panel\'s left: the lane graph, counts, step settings, rounds, the agent and the log', async ({ page }, info) => {
  await openPane(page, { cards: [{ key: 'wi:default:wi_run473', wi: 'wi_run473', profile: 'default', workspace: '/fixture/work',
    project: 'polyforge', slug: 'polyforge#473', status: 'running', group: 'running', goal: '车道改到本地',
    step: 'verification', model: 'claude:claude-opus-5-5:high' }] });
  const card = pane(page).getByRole('button', { name: /^polyforge#473/ });
  await card.click();
  await expect(card).toHaveAttribute('aria-pressed', 'true');
  const detail = flyout(page);
  await expect(detail).toBeVisible();
  // Beside the panel, not over it.
  const [box, side] = await Promise.all([detail.boundingBox(), pane(page).boundingBox()]);
  expect.soft(box!.width).toBe(812);
  expect(box!.x + box!.width).toBeLessThanOrEqual(side!.x);
  await expect(detail.getByRole('list', { name: '决定台账' })).toContainText('3 个阻断问题');
  await expect(detail.getByRole('list', { name: '决定台账' })).toContainText('review.md');
  await expect(detail).toContainText('执行人 你 · 本机');
  const steps = detail.getByRole('tablist', { name: '步骤', exact: true });
  await expect(steps).not.toContainText('review → build');
  await expect(steps).toContainText('审查');
  await steps.getByRole('tab', { name: /^构建/ }).click();
  await expect(detail).toContainText('第 2 轮');
  await steps.getByRole('tab', { name: /^验证/ }).click();

  const settings = detail.getByRole('region', { name: '步骤设置' });
  await expect(settings.getByRole('table')).toHaveCount(0);
  await expect(settings.locator('[data-step]')).toHaveCount(1);
  const verification = settings.locator('[data-step="verification"]');
  await expect(verification).not.toHaveAttribute('aria-current', 'step');
  await expect(verification).toContainText('GLM 5.3 · zai · 思考 中');
  await expect(verification).toContainText('主机默认链');
  await verification.locator('summary', { hasText: '下次模型' }).click();
  await expect(verification.getByRole('button', { name: '选择 Harness' })).toHaveText('Pi');
  await expect(verification.getByRole('button', { name: '选择模型' })).toHaveText('GLM 5.3');
  await expect(verification.getByRole('button', { name: '选择 Effort' })).toHaveText('Effort 中');

  // Harness → 模型 → Effort: a step's choice is saved with pf override at once.
  await verification.getByRole('button', { name: '选择 Harness' }).click();
  await page.getByRole('option', { name: 'Claude Code' }).click();
  await verification.getByRole('button', { name: '选择模型' }).click();
  await page.getByRole('option', { name: /Opus 5\.5/ }).click();
  await expect(verification.getByRole('status')).toHaveText('已保存，下一次派发起生效');
  await verification.getByRole('button', { name: '选择 Effort' }).click();
  await page.getByRole('option', { name: '高' }).click();
  await verification.getByRole('button', { name: '添加模型' }).click();
  await shot(page, info, 'desktop-step-add');
  await page.getByRole('group', { name: '添加模型', exact: true }).getByRole('checkbox', { name: /^GLM 5\.3/ }).check();
  await page.keyboard.press('Enter');
  await expect(verification).toContainText('回退 1');
  await verification.getByRole('checkbox', { name: '跳过 验证' }).check();
  const saved = (await writes(page)).filter(write => write.wi === 'wi_run473');
  expect(saved.map(({ step, action, models }) => ({ step, action, models }))).toEqual([
    { step: 'verification', action: 'models', models: [{ harness: 'claude', model: 'claude-opus-5-5' }] },
    { step: 'verification', action: 'models', models: [{ harness: 'claude', model: 'claude-opus-5-5', effort: 'high' }] },
    { step: 'verification', action: 'models', models: [{ harness: 'claude', model: 'claude-opus-5-5', effort: 'high' }, { harness: 'pi', model: 'zai/glm-5.3' }] },
    { step: 'verification', action: 'skip', models: undefined },
  ]);
  await verification.getByRole('button', { name: /^删除 GLM 5\.3/ }).click();
  const confirm = page.getByRole('dialog', { name: '删除模型？' });
  await expect(confirm).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(detail).toBeVisible();

  await detail.getByRole('button', { name: /正在运行的步骤/ }).click();
  const popover = page.locator('.run-step-popover:visible');
  const record = popover.getByRole('region', { name: '步骤记录' });
  // The record view is read-only: no composer, model or permission controls for a Step session.
  await expect(record.getByLabel('消息', { exact: true })).toHaveCount(0);
  await expect(record.getByRole('button', { name: /会话权限|选择模型|选择 Harness|发送/ })).toHaveCount(0);
  await expect(record.locator('.session-state')).toHaveText('只读');
  // While the Step runs, rows from its watch appear live; older rows page in as the panel's top comes near.
  expect((await page.request.post('/__fixture/emit', { data: { id: 'step-review',
    event: { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '新的步骤行' }] } } } })).ok()).toBe(true);
  await expect(record.locator('.session-message')).toHaveText([/上一页的检查记录/, /正在写 syncFactory 的测试。/, /新的步骤行/]);
  await shot(page, info, 'desktop-detail');
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();


  await detail.getByRole('button', { name: '关闭运行详情' }).click();
  await expect(flyout(page)).toHaveCount(0);
  await card.click();
  await expect(flyout(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(flyout(page)).toHaveCount(0);
  await card.click();
  await card.click();
  await expect(flyout(page)).toHaveCount(0);

  await page.setViewportSize({ width: 650, height: 980 });
  await expect(pane(page)).toBeHidden();
  await tool(page).click();
  await card.click();
  await expect(detail).toBeVisible();
  const narrow = (await detail.boundingBox())!;
  expect(narrow.x).toBeGreaterThanOrEqual(12);
  expect(narrow.x + narrow.width).toBeLessThanOrEqual(650 - 12);
});

test('step model and effort menus keep a row of height and stay in the viewport', async ({ page }) => {
  await openPane(page);
  await pane(page).getByRole('button', { name: /^polyforge#473/ }).click();
  const review = flyout(page).getByRole('region', { name: '步骤设置' }).locator('[data-step="review"]');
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
  await pane(page).getByRole('button', { name: /^polyforge#473/ }).click();
  const detail = flyout(page);
  const review = detail.getByRole('region', { name: '步骤设置' }).locator('[data-step="review"]');
  await expect(review).toBeVisible();
  await review.locator('summary', { hasText: '下次模型' }).click();
  await page.locator('.run-flyout').evaluate(element => {
    element.style.height = '140px';
    element.style.maxHeight = '140px';
    const row = element.querySelector('[data-step="review"]')!;
    element.scrollTop = row.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop - 35;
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
  await expect(card.locator('.run-card-tag')).toHaveText('工单');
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
  await expect(waiting.locator('.run-group-count')).toHaveText('1 张');
  await expect(running.locator('.run-group-count')).toHaveText('1 张');
  await expect(queued.locator('.run-group-count')).toHaveText('1 张');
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
  await expect(pane(page).getByRole('region', { name: '运行中' }).locator('.run-group-count')).toHaveText('1 张');
  await expect(pane(page).getByRole('region', { name: '排队中' }).getByRole('button', { name: /polyforge#476/ })).toContainText('管家正在接手');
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
  await expect(waiting.locator('.run-group-count')).toHaveText('2 张');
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
  await pane(page).getByRole('button', { name: /polyforge#491/ }).click();
  const detail = flyout(page);
  await expect(detail.getByText('本机没有此工单的运行记录，没有可读的执行步骤。', { exact: true })).toBeVisible();
  await expect(detail.getByRole('button', { name: '打开工单' })).toBeVisible();
});
