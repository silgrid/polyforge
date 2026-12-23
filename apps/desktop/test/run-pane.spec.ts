// carries: packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/RunFlyout.tsx, packages/ui/src/execution/run-client.ts, packages/ui/src/execution/**, packages/ui/src/workspace/StepSettings.tsx, packages/ui/src/execution/ButlerHandbook.tsx, packages/ui/src/execution/butler-client.ts, packages/ui/src/execution/run-pane.css, packages/ui/src/kit/model-controls.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/test/butler-fixture.mjs, packages/ui/src/workitem/WorkItemParts.tsx
// 运行态 on a desktop: the top bar's count of what waits for the owner, the running cards, the run detail beside the
// panel (lane graph, step settings, rounds, the step agent, the log) and one tab per project's butler with its
// questions and its session. The fake host answers the butler and run routes (test/butler-fixture.mjs).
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

async function openPane(page: Page, butler: Record<string, unknown> | true = true, attention = 4, harnessCatalogs: Record<string, unknown> = catalogs) {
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
  const butler = { rows: [{ cell: 'default', project: 'polyforge', state: 'running', generation: 1, pending: [] }], cards: [], analyses: [] };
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

test('the running cards, a tab per project with its questions and session; an answer goes to the host and the count drops', async ({ page }, info) => {
  await openPane(page);
  const cards = pane(page).getByRole('region', { name: '运行卡片' });
  const running = pane(page).getByRole('region', { name: '运行中' });
  const waiting = pane(page).getByRole('region', { name: '等你处理' });
  await expect(running.getByRole('button', { name: /^polyforge#473/ })).toBeVisible();
  await expect(running.getByRole('button', { name: /sandbox#88/ })).toBeVisible();
  await expect(waiting.locator('.run-group-count')).toHaveText('4 张');
  await expect(running.locator('.run-group-count')).toHaveText('2 张');
  await expect(cards.getByRole('region', { name: '排队中' })).toHaveCount(0);
  // The title badge is all three groups' rows, not only the ticket/task cards.
  await expect(pane(page).getByRole('tab', { name: /^运行态/ }).locator('.side-tab-count')).toHaveText('6');
  await shot(page, info, 'desktop-cards');
  const title = running.getByRole('button', { name: /^polyforge#473/ }).locator('.run-card-title');
  await expect.soft(title).toHaveCSS('-webkit-line-clamp', '2');
  expect.soft(await title.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  const waitingCard = waiting.getByRole('button', { name: /^分析 polyforge#480/ });
  await expect.soft(waitingCard.locator('.work-status')).toHaveCSS('white-space', 'nowrap', { timeout: 1500 });
  await expect.soft(cards.getByRole('combobox', { name: '按项目筛选' })).toHaveCount(0, { timeout: 1500 });

  const tabs = cards.getByRole('tablist', { name: '项目管家' });
  await expect(tabs).toBeVisible({ timeout: 1500 });
  const [head, projects] = await Promise.all([cards.locator('.run-cards-head').boundingBox(), tabs.boundingBox()]);
  expect(projects!.x).toBeGreaterThan(head!.x + head!.width / 2);
  expect(projects!.y).toBeLessThan((await cards.locator('.run-strip').first().boundingBox())!.y);
  await expect(tabs.getByRole('tab')).toHaveText(['polyforge3', 'sandbox1']);
  await expect(tabs.getByRole('tab', { name: /^polyforge/ })).toHaveAttribute('aria-selected', 'true');
  const butler = pane(page).getByRole('tabpanel', { name: 'polyforge 的管家' });
  const status = butler.locator('.butler-status');
  await expect(status).toContainText('管家运行中');
  await expect(status).toContainText('上下文 312k / 600k');
  await expect(status).toContainText('第 3 个会话');
  await expect(status).toContainText('模型 Opus 5.5 · Claude Code');
  // The butler's session is the shell's session component, opened by id though the session list leaves it out.
  await expect(butler.getByText('#437 已合入，已领取 #473')).toBeVisible();
  await expect(page.getByRole('navigation', { name: '会话导航' }).getByText('开场：读手册')).toHaveCount(0);
  await expect(butler.getByRole('article', { name: /^待你确认/ })).toHaveCount(2);
  await shot(page, info, 'desktop-pane');

  const ask = butler.getByRole('article', { name: /pf ops pull 还是/ });
  await ask.getByRole('button', { name: '按建议：pf ops pull' }).click();
  await expect(ask).toHaveAttribute('data-done', 'true');
  await expect(ask).toContainText('→ 你：pf ops pull');
  await expect(tabs.getByRole('tab', { name: /^polyforge/ })).toHaveText('polyforge2');
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('3');
  expect(await writes(page)).toContainEqual({ action: 'ack', id: 'q1', reply: 'pull' });

  // 我来说 leaves the answer to the composer of the butler's session.
  await butler.getByRole('article', { name: /额度不足/ }).getByRole('button', { name: '我来说' }).click();
  await expect(butler.locator('.butler-session textarea')).toBeFocused();

  // A project without a model: no session; restarting asks the host.
  await tabs.getByRole('tab', { name: /^sandbox/ }).click();
  await expect(cards.getByRole('button', { name: /polyforge#/ })).toHaveCount(0);
  await expect(cards.getByRole('button', { name: /sandbox#88/ })).toBeVisible();
  const sandbox = pane(page).getByRole('tabpanel', { name: 'sandbox 的管家' });
  await expect(sandbox.locator('.butler-status')).toContainText('没有可用模型：项目的模型链里没有可用的模型');
  const all = cards.getByRole('button', { name: '全部卡片' });
  await expect(all).toHaveAttribute('aria-pressed', 'false');
  await all.click();
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  await expect(cards.getByRole('button', { name: /^polyforge#473/ })).toBeVisible();
  await expect(sandbox).toBeVisible();
  await expect(tabs.getByRole('tab', { name: /^sandbox/ })).toHaveAttribute('aria-selected', 'true');
  await expect(sandbox.getByText('没有可用模型，管家没有启动。请在 设置 › Harness › 安装与登录 连接模型后点「重启」。')).toBeVisible();
  await sandbox.getByRole('button', { name: '重启', exact: true }).click();
  await expect(sandbox.locator('.butler-status')).toContainText('管家启动中');
  expect(await writes(page)).toContainEqual({ action: 'restart', cell: 'default', project: 'sandbox' });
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
  await openPane(page, true, 4, { pi: [], claude: models });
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

test('a question without choices accepts a written owner reply in the panel', async ({ page }) => {
  await openPane(page);
  const ask = pane(page).getByRole('article', { name: /额度不足/ });
  await ask.getByRole('textbox', { name: '答复' }).fill('再试一次');
  await ask.getByRole('button', { name: '答复', exact: true }).click();
  await expect(ask).toContainText('→ 你：再试一次');
  expect(await writes(page)).toContainEqual({ action: 'ack', id: 'q2', reply: '再试一次' });
});

test('an acknowledged question keeps its answer and no longer counts', async ({ page }) => {
  await openPane(page, { turnRunning: ['polyforge'] });
  const tabs = pane(page).getByRole('tablist', { name: '项目管家' });
  const butler = pane(page).getByRole('tabpanel', { name: 'polyforge 的管家' });
  const ask = butler.getByRole('article', { name: /pf ops pull 还是/ });
  await ask.getByRole('button', { name: '按建议：pf ops pull' }).click();
  await expect(ask).toContainText('已回答');
  await expect(ask).toContainText('→ 你：pf ops pull');
  await expect(ask).toHaveAttribute('data-done', 'true');
  await expect(ask.getByRole('button')).toHaveCount(0);
  await expect(tabs.getByRole('tab', { name: /^polyforge/ })).toHaveText('polyforge2');
  expect(await writes(page)).toContainEqual({ action: 'ack', id: 'q1', reply: 'pull' });
});

test('an analysis waiting for the owner is a 分析 card; its detail shows the conclusion and releases or answers it', async ({ page }, info) => {
  await openPane(page);
  const card = pane(page).getByRole('button', { name: /^分析 polyforge#480/ });
  await expect(card).toContainText('分析');
  await expect(card).toContainText('删掉旧的任务页');
  await expect(card.locator('.run-card-brief')).toHaveCount(0);
  await expect(card).toContainText('等确认分析');
  await card.click();
  const detail = page.getByRole('dialog', { name: '分析详情 polyforge#480' });
  const box = detail.getByRole('group', { name: '待人回答' });
  await expect(detail.locator('.work-prep-decision + details.run-analysis-fold')).toHaveCount(1);
  await expect(box.locator('.work-prep-brief')).toHaveText('做什么：删掉旧的任务页为什么：任务页并入了运行态做完后：界面只剩一套入口');
  await expect(box).toContainText('等你确认');
  await expect(box.getByText('会接受上面每条推荐')).toBeVisible();
  await expect(box.getByRole('list', { name: '问人清单' })).toContainText('旧入口直接删，不留跳转？');
  const conclusion = detail.locator('details.run-analysis-fold');
  await expect(conclusion).not.toHaveAttribute('open', '');
  await expect(conclusion.locator('summary')).toHaveText('分析结论');
  await shot(page, info, 'desktop-analysis');
  await conclusion.locator('summary').click();
  await expect(conclusion.locator('.run-analysis')).toContainText('建议：任务页的分析卡片挪进运行态。');
  await expect(conclusion.locator('.run-analysis')).not.toContainText('页面里没有旧入口');
  // 回答 needs words; 可以跑 accepts every recommendation, and the card leaves once the cards are read again.
  await expect(box.getByRole('button', { name: '回答并重新分析' })).toBeDisabled();
  await box.getByRole('button', { name: '可以跑' }).click();
  await expect(page.getByRole('dialog', { name: '分析详情 polyforge#480' })).toHaveCount(0);
  await expect(card).toHaveCount(0);
  expect((await writes(page)).flatMap(write => write.prep ? [write.prep] : []))
    .toEqual([{ wi: 'wi_ana480', profile: 'default', workspace: '/fixture/work', action: 'confirm' }]);
});

test('an analysis with no lane or suggestion lists the host lanes in the run detail and binds the chosen one', async ({ page }) => {
  await openPane(page, { analyses: [{ id: 'wi_ana481', slug: 'polyforge#481', project: 'polyforge', profile: 'default', status: 'needs_owner',
    goal: '整理运行态入口', source: 'human', suggestLane: true,
    brief: { what: '整理运行态入口', why: '旧入口重复', after: '只留一个入口' },
    content: '# 整理运行态入口\n\n## 分析\n\n- 改一处。' }] });
  const card = pane(page).getByRole('button', { name: /^分析 polyforge#481/ });
  await card.click();
  const detail = page.getByRole('dialog', { name: '分析详情 polyforge#481' });
  const box = detail.getByRole('group', { name: '待人回答' });
  const choice = box.getByRole('combobox', { name: '工作流' });
  await expect(choice).toHaveValue('');
  await expect(choice.locator('option')).toHaveText(['分析没有建议，请选一个', 'demo']);
  const confirm = box.getByRole('button', { name: '绑定工作流并放行' });
  await expect(confirm).toBeDisabled();
  await choice.selectOption('demo');
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(page.getByRole('dialog', { name: '分析详情 polyforge#481' })).toHaveCount(0);
  expect((await writes(page)).flatMap(write => write.prep ? [write.prep] : []))
    .toEqual([{ wi: 'wi_ana481', profile: 'default', workspace: '/fixture/work', action: 'confirm', bundle: 'demo' }]);
});

test('手册: both project books and this host\'s three copies are edited; each copy goes back to the shipped one', async ({ page }) => {
  await openPane(page);
  await pane(page).getByRole('tabpanel', { name: 'polyforge 的管家' }).getByRole('button', { name: '手册', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'polyforge 的管家手册' });
  const projectText = dialog.getByRole('textbox', { name: '项目手册 · 项目管家' });
  await expect(projectText).toHaveValue(/发版前先过集成批次/);
  await projectText.fill('# polyforge 项目手册\n门禁红先看是否偶发。');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('已保存，下次管家进程拉起时生效');
  await dialog.getByRole('radio', { name: '项目手册 · 票管家' }).check();
  const ticketText = dialog.getByRole('textbox', { name: '项目手册 · 票管家' });
  await expect(ticketText).toHaveValue(/清理台账前先确认/);
  await ticketText.fill('# polyforge 票管家项目手册\n清理前先列编号。');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('已保存，下次管家进程拉起时生效');
  for (const [label, factoryText] of [
    ['通用手册', '# 通用手册\n需要人裁决的事一律问人。'],
    ['项目管家手册', '# 项目管家手册\n按车道照看项目。'],
    ['票管家手册', '# 票管家手册\n按本票车道推进。'],
  ] as const) {
    await dialog.getByRole('radio', { name: label }).check();
    await expect(dialog.getByRole('button', { name: '恢复出厂' })).toBeDisabled();
    await dialog.getByRole('textbox', { name: label }).fill(`# ${label}\n改过的副本。`);
    await dialog.getByRole('button', { name: '保存', exact: true }).click();
    await expect(dialog).toContainText('已修改');
    await dialog.getByRole('button', { name: '恢复出厂' }).click();
    await expect(dialog.getByRole('textbox', { name: label })).toHaveValue(factoryText);
  }
  expect((await writes(page)).flatMap(write => write.handbook ? [write.handbook] : [])).toEqual([
    { cell: 'default', project: 'polyforge', part: 'memory', text: '# polyforge 项目手册\n门禁红先看是否偶发。' },
    { cell: 'default', project: 'polyforge', part: 'ticketMemory', text: '# polyforge 票管家项目手册\n清理前先列编号。' },
    { cell: 'default', project: 'polyforge', part: 'common', text: '# 通用手册\n改过的副本。' },
    { cell: 'default', project: 'polyforge', part: 'project', text: '# 项目管家手册\n改过的副本。' },
    { cell: 'default', project: 'polyforge', part: 'ticket', text: '# 票管家手册\n改过的副本。' },
  ]);
});

test('a host whose butlers cannot be read says so in the panel and counts nothing', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { butler: { refuse: '管家服务未启动。', cards: [], analyses: [] } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  if (await tool(page).getAttribute('aria-expanded') !== 'true') await tool(page).click();
  await expect(pane(page).getByRole('alert').filter({ hasText: '无法读取管家：管家服务未启动。' })).toBeVisible();
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveCount(0);
});

test('待你确认的卡片不在运行浮窗答复：跳转到对应项目的管家页并定位卡片', async ({ page }) => {
  const at = '2026-12-08T10:10:00Z';
  const butler = {
    rows: [
      { cell: 'default', project: 'polyforge', state: 'running', generation: 1, pending: [] },
      { cell: 'default', project: 'sandbox', state: 'running', generation: 2, pending: [
        { id: 'q3', at, slug: 'sandbox#88', step: 'verification', title: '发布前要跑冒烟测试吗？', body: '步骤在等人确认。',
          options: [{ id: 'yes', label: '跑一遍', recommended: true }, { id: 'no', label: '直接发布' }] },
      ] },
    ],
    cards: [
      { key: 'wi:default:wi_run88', wi: 'wi_run88', profile: 'default', workspace: '/fixture/work', project: 'sandbox',
        slug: 'sandbox#88', status: 'running', group: 'running', goal: '登录页修复', step: 'verification' },
    ],
    analyses: [],
    runs: {
      wi_run88: { hub: 'default', project: 'sandbox',
        run: { wi: 'wi_run88', step: 'verification', round: 1, session: 'step-review', status: 'needs_owner', awaiting: 'owner',
          lane: { project: 'sandbox', header: { format: 1, lane: 'develop', summary: '开发', steps: [{ id: 'verification', run: 'session' }] } } },
        ledger: [
          { seq: 1, at, change: { kind: 'run.opened', lane: { project: 'sandbox',
            header: { format: 1, lane: 'develop', summary: '开发', steps: [{ id: 'verification', run: 'session' }] } }, settings: {} } },
          { seq: 2, at, change: { kind: 'decision', action: 'park', why: '等待答复', evidence: ['ask.md'] } },
        ] },
    },
  };
  await openPane(page, butler, 1);
  const card = pane(page).getByRole('button', { name: /^sandbox#88/ });
  await card.click();
  const detail = flyout(page);
  await expect(detail).toBeVisible();
  const jump = detail.getByRole('button', { name: '待你确认 · 去管家处回答' });
  await expect(jump).toBeVisible();
  await expect(detail.getByRole('article', { name: /^待你确认/ })).toHaveCount(0);
  await expect(detail.getByRole('button', { name: /按建议|跑一遍|直接发布|已读/ })).toHaveCount(0);
  const tabs = pane(page).getByRole('tablist', { name: '项目管家' });
  await expect(tabs.getByRole('tab', { name: /^polyforge/ })).toHaveAttribute('aria-selected', 'true');
  await jump.click();
  await expect(flyout(page)).toHaveCount(0);
  await expect(tabs.getByRole('tab', { name: /^sandbox/ })).toHaveAttribute('aria-selected', 'true');
  const sandbox = pane(page).getByRole('tabpanel', { name: 'sandbox 的管家' });
  const ask = sandbox.getByRole('article', { name: /^待你确认：发布前要跑冒烟测试吗/ });
  await expect(ask).toBeVisible();
  await expect(ask).toBeFocused();
  expect(await writes(page)).toEqual([]);
  await ask.getByRole('button', { name: '按建议：跑一遍' }).click();
  await expect(ask).toHaveAttribute('data-done', 'true');
  expect(await writes(page)).toContainEqual({ action: 'ack', id: 'q3', reply: 'yes' });
  await card.click();
  await expect(detail).toBeVisible();
  await expect(detail.getByRole('button', { name: '待你确认 · 去管家处回答' })).toHaveCount(0);
  await expect(detail.getByText('待你确认', { exact: true })).toBeVisible();
});

test('a butler row first read while starting shows its session once the host starts it, without a manual refresh', async ({ page }) => {
  const row = { cell: 'default', project: 'polyforge', state: 'running', sessionId: 'butler-late', harness: 'pi', generation: 1,
    messages: ['管家就绪了'], pending: [] };
  let started = false;
  await page.route('**/api/butler', async route => {
    if (route.request().method() !== 'GET' || new URL(route.request().url()).pathname !== '/api/butler') return route.continue();
    const view = started ? { rows: [{ ...row, cwd: '/fixture/work' }], handoverThreshold: 600_000 }
      : { rows: [{ ...row, state: 'starting', sessionId: undefined }], handoverThreshold: 600_000 };
    await route.fulfill({ json: view });
  });
  await openPane(page, { rows: [row], cards: [], analyses: [] }, 0);
  const butler = pane(page).getByRole('tabpanel', { name: 'polyforge 的管家' });
  await expect(butler.getByText('管家会话正在启动…')).toBeVisible();
  started = true;
  await expect(butler.getByText('管家就绪了')).toBeVisible({ timeout: 5_000 });
});

test('a Pi butler without a configured model names the Pi default model in its status line', async ({ page }) => {
  const rows = [{ cell: 'default', project: 'polyforge', state: 'running', sessionId: 'butler-pi', harness: 'pi', generation: 1, pending: [] }];
  await openPane(page, { rows, cards: [], analyses: [] }, 0);
  const status = pane(page).getByRole('tabpanel', { name: 'polyforge 的管家' }).locator('.butler-status');
  await expect(status).toContainText('模型 Pi 默认模型');
});

test('an empty butler session explains that the handbook arrives with its first event', async ({ page }) => {
  const empty = { sessionId: 'butler-empty', context: { messages: [], entryIds: [], hasMore: false } };
  await page.route('**/api/sessions/butler-empty**', route => route.request().method() === 'GET'
    && new URL(route.request().url()).pathname === '/api/sessions/butler-empty' ? route.fulfill({ json: empty }) : route.continue());
  const rows = [{ cell: 'default', project: 'polyforge', state: 'running', sessionId: 'butler-empty', harness: 'pi', generation: 1, pending: [] }];
  await openPane(page, { rows, cards: [], analyses: [] }, 0);
  const session = pane(page).getByRole('tabpanel', { name: 'polyforge 的管家' }).locator('.butler-session');
  await expect(session).toContainText('这是新会话，还没有事件；收到第一个事件时，手册会随事件一起发给它。');
  await expect(session.getByText('开启一段新对话。')).toHaveCount(0);
});

test('项目管家历次会话：下拉从新到旧，选旧会话只读，回到当前会话草稿还在；新会话空白有看上一个会话', async ({ page }, info) => {
  const startedAt = Date.now();
  const sessions = [
    { generation: 3, sessionId: 'butler-polyforge', startedAt: new Date(startedAt - 90 * 60_000).toISOString(), harness: 'claude', model: 'claude-opus-5-5' },
    { generation: 2, sessionId: 'butler-polyforge-2', startedAt: new Date(startedAt - 180 * 60_000).toISOString(), harness: 'claude', model: 'claude-opus-5-5' },
    { generation: 1, sessionId: 'butler-polyforge-1', startedAt: new Date(startedAt - 250 * 60_000).toISOString(), harness: 'pi', model: 'zai/glm-5.3' },
  ];
  const butlerData = { rows: [{ cell: 'default', project: 'polyforge', state: 'running', sessionId: 'butler-polyforge',
    harness: 'claude', model: 'claude-opus-5-5', generation: 3, context: { used: 312_000, threshold: 600_000 },
    messages: ['#437 已合入，已领取 #473'], sessions, pending: [] }], cards: [], analyses: [] };
  await openPane(page, butlerData, 0);
  const butler = pane(page).getByRole('tabpanel', { name: 'polyforge 的管家' });
  const status = butler.locator('.butler-status');
  const picker = status.getByRole('button', { name: /^历次会话：第 3 个会话$/ });
  await expect(picker).toBeVisible();
  const draft = butler.locator('.butler-session textarea');
  await draft.fill('还没发出的草稿');
  await picker.click();
  const menu = status.getByRole('menu', { name: '历次会话' });
  const options = await menu.getByRole('menuitemradio').allTextContents();
  expect(options.map(text => /^第 (\d) 个会话/.exec(text)?.[1])).toEqual(['3', '2', '1']);
  expect(options[0]).toContain('Opus 5.5 · Claude Code');
  expect(options[2]).toContain('GLM 5.3');
  expect(options.every(text => /\d{2}-\d{2} \d{2}:\d{2}/.test(text))).toBe(true);
  await expect(menu.locator('[aria-checked="true"]')).toHaveCount(1);
  await menu.getByRole('menuitemradio').filter({ hasText: '第 2 个会话' }).click();
  await expect(butler.getByText('第 2 个会话 · 只读', { exact: true })).toBeVisible();
  await expect(butler.getByRole('button', { name: '回到当前会话' })).toBeVisible();
  await expect(butler.getByText('第 2 个会话的记录')).toBeVisible();
  await expect(butler.getByText('开场：读手册，起盯事件脚本。')).toBeVisible();
  await expect(butler.getByRole('button', { name: '派发说明', exact: true })).toHaveCount(0);
  await expect(butler.locator('.butler-session textarea')).toHaveCount(0);
  await expect(butler.getByText('#437 已合入，已领取 #473')).toHaveCount(0);
  if (process.env.RUN_PANE_SHOTS) await shot(page, info, 'desktop-butler-history');
  await butler.getByRole('button', { name: '回到当前会话' }).click();
  await expect(butler.getByText('#437 已合入，已领取 #473')).toBeVisible();
  await expect(butler.locator('.butler-session textarea')).toHaveValue('还没发出的草稿');
  await expect(status.getByRole('button', { name: /^历次会话：第 3 个会话$/ })).toBeVisible();
});

test('新会话空白时写这是新会话还没有事件，看上一个会话打开上一个会话；只有当前会话时不是下拉也没有按钮', async ({ page }, info) => {
  const empty = { sessionId: 'butler-new', context: { messages: [], entryIds: [], hasMore: false } };
  await page.route('**/api/sessions/butler-new**', route => route.request().method() === 'GET'
    && new URL(route.request().url()).pathname === '/api/sessions/butler-new' ? route.fulfill({ json: empty }) : route.continue());
  const startedAt = new Date(Date.now() - 3_600_000).toISOString();
  const rows = [
    { cell: 'default', project: 'polyforge', state: 'running', sessionId: 'butler-new', harness: 'pi', generation: 2, pending: [],
      sessions: [
        { generation: 2, sessionId: 'butler-new', startedAt, harness: 'pi' },
        { generation: 1, sessionId: 'butler-new-1', startedAt: new Date(Date.parse(startedAt) - 3_600_000).toISOString(), harness: 'pi', model: 'zai/glm-5.3' },
      ] },
    { cell: 'default', project: 'sandbox', state: 'running', sessionId: 'butler-sandbox', harness: 'pi', generation: 1, pending: [],
      sessions: [{ generation: 1, sessionId: 'butler-sandbox', startedAt, harness: 'pi' }] },
  ];
  await openPane(page, { rows, cards: [], analyses: [] }, 0);
  const butler = pane(page).getByRole('tabpanel', { name: 'polyforge 的管家' });
  await expect(butler.locator('.butler-session')).toContainText('这是新会话，还没有事件；收到第一个事件时，手册会随事件一起发给它。');
  if (process.env.RUN_PANE_SHOTS) await shot(page, info, 'desktop-butler-empty');
  await butler.getByRole('button', { name: '看上一个会话' }).click();
  await expect(butler.getByText('第 1 个会话 · 只读', { exact: true })).toBeVisible();
  await expect(butler.getByText('第 1 个会话的记录')).toBeVisible();
  await butler.getByRole('button', { name: '回到当前会话' }).click();
  await expect(butler.locator('.butler-session')).toContainText('这是新会话，还没有事件；收到第一个事件时，手册会随事件一起发给它。');
  const tabs = pane(page).getByRole('tablist', { name: '项目管家' });
  await tabs.getByRole('tab', { name: /^sandbox/ }).click();
  const sandbox = pane(page).getByRole('tabpanel', { name: 'sandbox 的管家' });
  await expect(sandbox.locator('.butler-status')).toContainText('第 1 个会话');
  await expect(sandbox.getByRole('button', { name: /^历次会话/ })).toHaveCount(0);
  await expect(sandbox.getByRole('button', { name: '看上一个会话' })).toHaveCount(0);
});

test('去设置模型 opens the workspace bindings tab that holds the butler\'s project model chain', async ({ page }) => {
  await openPane(page);
  const status = pane(page).getByRole('tabpanel', { name: 'polyforge 的管家' }).locator('.butler-status');
  await status.getByRole('button', { name: '去设置模型 ›' }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await expect(settings).toBeVisible();
  const detail = settings.getByRole('region', { name: '工作空间详情', exact: true });
  await expect(detail.getByRole('heading', { name: 'work', exact: true })).toBeVisible();
  await expect(detail.getByRole('tab', { name: '项目绑定', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(detail).toContainText('/fixture/work');
});

test('a ticket waiting for acceptance sits in 运行中 with its status', async ({ page }) => {
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: [
    { key: 'wi:default:wi_acc', wi: 'wi_acc', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#489', goal: '等验收票', status: 'awaiting_acceptance', group: 'running' },
  ], failures: [] } }));
  const butler = { rows: [{ cell: 'default', project: 'polyforge', state: 'running', generation: 1, pending: [] }], cards: [], analyses: [] };
  await openPane(page, butler, 0);
  const running = pane(page).getByRole('region', { name: '运行中' });
  await expect(running.locator('.run-group-count')).toHaveText('1 张');
  await expect(running.getByRole('button', { name: /polyforge#489/ })).toContainText('等管家验收');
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
  const butler = { rows: [{ cell: 'default', project: 'polyforge', state: 'running', generation: 1, pending: [] }], cards: [], analyses: [] };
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

test('顶栏的数字与面板分组一致：红数含无关提问和停止的管家，蓝数只数运行中', async ({ page }) => {
  const at = '2026-12-08T10:10:00Z';
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: [
    { key: 'wi:default:wi_wait', wi: 'wi_wait', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#475', goal: '等你回答的票', status: 'awaiting_answer', group: 'waiting' },
    { key: 'wi:default:wi_run', wi: 'wi_run', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#473', goal: '运行中的票', status: 'running', group: 'running' },
  ], failures: [] } }));
  const butler = { rows: [
    { cell: 'default', project: 'polyforge', state: 'running', generation: 1, pending: [
      { id: 'q1', at, slug: 'polyforge#475', title: '这张票的问题', options: [] },
      { id: 'q2', at, title: '与票无关的管家提问', options: [] },
    ] },
    { cell: 'default', project: 'sandbox', state: 'stopped', reason: '自己停了', generation: 0, pending: [] },
  ], cards: [], analyses: [] };
  await openPane(page, butler, 3);
  await expect(tool(page).locator('.shell-tool-count')).toHaveText('1');
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('3');
  await expect(tool(page)).toHaveAccessibleDescription('1 个工单进行中，3 件待你处理');
  const waiting = pane(page).getByRole('region', { name: '等你处理' });
  await expect(waiting.locator('.run-group-count')).toHaveText('3 张');
  await expect(waiting.locator('.run-card')).toHaveCount(3);
  await expect(waiting.getByText('这张票的问题')).toHaveCount(0);
  await expect(waiting.getByText('与票无关的管家提问')).toBeVisible();
  await expect(waiting.getByText(/sandbox/)).toBeVisible();
});

test('面板关着时也订阅三类事件，其余变化每 60 秒定时重读一次 cards', async ({ page }) => {
  await page.clock.install();
  let phase: 'waiting' | 'running' = 'waiting';
  let reads = 0;
  await page.route('**/api/polyforge/cards', route => {
    reads++;
    return route.fulfill({ json: { cards: [phase === 'waiting'
      ? { key: 'wi:default:wi_ana', wi: 'wi_ana', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
        slug: 'polyforge#480', goal: '等确认分析', status: 'awaiting_analysis', group: 'waiting' }
      : { key: 'wi:default:wi_ana', wi: 'wi_ana', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
        slug: 'polyforge#480', goal: '等确认分析', status: 'running', group: 'running' }], failures: [] } });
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


test('分析中与没有本机运行记录的出错搁置卡都说明情况并可打开工单', async ({ page }) => {
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: [
    { key: 'wi:default:wi_ana9', wi: 'wi_ana9', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#490', goal: '正在分析的票', status: 'analyzing', group: 'running' },
    { key: 'wi:default:wi_far9', wi: 'wi_far9', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#491', goal: '别处搁置的票', status: 'parked', group: 'waiting', reason: '项目映射已去掉' },
  ], failures: [] } }));
  for (const wi of ['wi_ana9', 'wi_far9']) {
    await page.route(`**/api/polyforge/runs/${wi}?*`, route => route.fulfill({ status: 404, json: { error: `Run not open: ${wi}` } }));
  }
  const butler = { rows: [{ cell: 'default', project: 'polyforge', state: 'running', generation: 1, pending: [] }], cards: [], analyses: [] };
  await openPane(page, butler, 1);
  await pane(page).getByRole('button', { name: /polyforge#490/ }).click();
  let detail = flyout(page);
  await expect(detail.getByText('正在分析，还没有开始运行。', { exact: true })).toBeVisible();
  await expect(detail.getByRole('button', { name: '打开工单' })).toBeVisible();
  await detail.getByRole('button', { name: '关闭运行详情' }).click();
  await pane(page).getByRole('button', { name: /polyforge#491/ }).click();
  detail = flyout(page);
  await expect(detail.getByText('本机没有此工单的运行记录，没有可读的执行步骤。', { exact: true })).toBeVisible();
  await expect(detail.getByRole('button', { name: '打开工单' })).toBeVisible();
});
