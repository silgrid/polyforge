// carries: apps/desktop/src/renderer/RunPane.tsx, apps/desktop/src/renderer/RunFlyout.tsx, apps/desktop/src/renderer/RunDag.tsx, apps/desktop/src/renderer/lane-graph.ts, apps/desktop/src/renderer/StepSettings.tsx, apps/desktop/src/renderer/ButlerHandbook.tsx, apps/desktop/src/renderer/butler-client.ts, apps/desktop/src/renderer/run-pane.css, packages/ui/src/session/SessionModelControls.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/test/butler-fixture.mjs, apps/desktop/src/renderer/WorkItemParts.tsx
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

async function openPane(page: Page, butler: Record<string, unknown> | true = true) {
  expect((await page.request.post('/__fixture/reset', { data: { butler, settings: { cells: [], harnessCatalogs: catalogs } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  // Two questions for the owner and one butler without a model.
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('3');
  await expect(tool(page)).toHaveAttribute('aria-description', /3 件待你处理/);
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

test('the running cards, a tab per project with its questions and session; an answer goes to the host and the count drops', async ({ page }, info) => {
  await openPane(page);
  const cards = pane(page).getByRole('region', { name: '正在运行' });
  await expect(cards.getByRole('button', { name: /^polyforge#\d+/ })).toHaveCount(2);
  await expect(cards.getByRole('button', { name: /sandbox#88/ })).toBeVisible();
  await expect(cards.getByText('4 张')).toBeVisible();
  await shot(page, info, 'desktop-cards');
  const title = cards.getByRole('button', { name: /^polyforge#473/ }).locator('.run-card-title');
  await expect.soft(title).toHaveCSS('-webkit-line-clamp', '2');
  expect.soft(await title.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  const waitingCard = cards.getByRole('button', { name: /^分析 polyforge#480/ });
  await expect.soft(waitingCard.locator('.work-status')).toHaveCSS('white-space', 'nowrap', { timeout: 1500 });
  await expect.soft(cards.getByRole('combobox', { name: '按项目筛选' })).toHaveCount(0, { timeout: 1500 });

  const tabs = cards.getByRole('tablist', { name: '项目管家' });
  await expect(tabs).toBeVisible({ timeout: 1500 });
  const [head, projects] = await Promise.all([cards.locator('.run-cards-head').boundingBox(), tabs.boundingBox()]);
  expect(projects!.x).toBeGreaterThan(head!.x + head!.width / 2);
  expect(projects!.y).toBeLessThan((await cards.locator('.run-strip').boundingBox())!.y);
  await expect(tabs.getByRole('tab')).toHaveText(['polyforge2', 'sandbox1']);
  await expect(tabs.getByRole('tab', { name: /^polyforge/ })).toHaveAttribute('aria-selected', 'true');
  const butler = pane(page).getByRole('tabpanel', { name: 'polyforge 的管家' });
  const status = butler.locator('.butler-status');
  await expect(status).toContainText('管家运行中');
  await expect(status).toContainText('上下文 312k / 600k');
  await expect(status).toContainText('第 3 个会话');
  await expect(status).toContainText('模型 claude:claude-opus-5-5');
  // The butler's session is the shell's session component, opened by id though the session list leaves it out.
  await expect(butler.getByText('#437 已合入，已领取 #473')).toBeVisible();
  await expect(page.getByRole('navigation', { name: '会话导航' }).getByText('开场：读手册')).toHaveCount(0);
  await expect(butler.getByRole('article', { name: /^待你确认/ })).toHaveCount(2);
  await shot(page, info, 'desktop-pane');

  const ask = butler.getByRole('article', { name: /pf ops pull 还是/ });
  await ask.getByRole('button', { name: '按建议：pf ops pull' }).click();
  await expect(ask).toHaveAttribute('data-done', 'true');
  await expect(ask).toContainText('→ 你：pf ops pull');
  await expect(tabs.getByRole('tab', { name: /^polyforge/ })).toHaveText('polyforge1');
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('2');
  expect(await writes(page)).toContainEqual({ action: 'answer', cell: 'default', project: 'polyforge', id: 'q1', option: 'pull' });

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
  await expect(sandbox.getByText(/管家没有启动/)).toBeVisible();
  await sandbox.getByRole('button', { name: '重启', exact: true }).click();
  await expect(sandbox.locator('.butler-status')).toContainText('管家启动中');
  expect(await writes(page)).toContainEqual({ action: 'restart', cell: 'default', project: 'sandbox' });
});

test('a card opens the run detail on the panel\'s left: the lane graph, counts, step settings, rounds, the agent and the log', async ({ page }, info) => {
  await openPane(page);
  const card = pane(page).getByRole('button', { name: /^polyforge#473/ });
  await card.click();
  await expect(card).toHaveAttribute('aria-pressed', 'true');
  const detail = flyout(page);
  await expect(detail).toBeVisible();
  // Beside the panel, not over it.
  const [box, side] = await Promise.all([detail.boundingBox(), pane(page).boundingBox()]);
  expect.soft(box!.width).toBe(812);
  expect(box!.x + box!.width).toBeLessThanOrEqual(side!.x);
  await expect(detail).toContainText('执行人 你 · 本机');
  await expect(detail).toContainText('（第 2 次，上一轮被打回）');
  await expect(detail).toContainText('输入 182K · 缓存 9.8M · 输出 21K');

  const graph = detail.getByRole('img', { name: /^车道步骤图/ });
  await expect(graph.locator('[data-step="review"]')).toHaveAttribute('data-state', 'current');
  await expect(graph.locator('[data-step="review"]')).toContainText('×2 ●');
  await expect(graph.locator('[data-step="build"]')).toContainText('×2');
  await expect(graph.locator('[data-step="publish"]')).toHaveAttribute('data-state', 'skipped');
  await expect(graph.locator('[data-step="publish"]')).toContainText('已跳过');
  await expect(graph.locator('.run-dag-rewind[data-taken]')).toHaveCount(1);
  await expect(graph.locator('.run-dag-rewind[data-taken]')).toContainText('打回 1');
  // Possible rewinds: every gate of the lane, fixup's included.
  await expect(graph.locator('.run-dag-rewind:not([data-taken])')).toHaveCount(3);
  await expect(graph.locator('.run-dag-reentry')).toContainText('重回 sync');
  await expect(detail.locator('.run-counts')).toHaveText('打回 1/2 · 基线移动重合 0/2 · fixup 0 次');

  const table = detail.getByRole('region', { name: '步骤设置' }).getByRole('table');
  await expect(table.getByRole('row')).toHaveCount(7);
  const review = table.locator('tr[data-step="review"]');
  await expect(review).toHaveAttribute('aria-current', 'step');
  await expect(review.getByRole('button', { name: '选择 Harness' })).toHaveText('Claude Code');
  await expect(review.getByRole('button', { name: '选择模型' })).toHaveText('Opus 5.5');
  await expect(review.getByRole('button', { name: '选择 Effort' })).toHaveText('Effort 高');
  await expect.soft(review.getByRole('list', { name: '下次派发' }).getByRole('listitem')).toHaveText([
    'claude:claude-opus-5-5:high', 'pi:zai/glm-5.3:medium',
  ], { timeout: 1500 });
  await expect(review).toContainText('车道默认');
  await expect(table.locator('tr[data-step="publish"]')).toContainText('本票覆盖 · 你');
  await expect(table.getByRole('checkbox', { name: '跳过 发布 PR' })).toBeChecked();
  await expect(table.getByRole('checkbox', { name: '跳过 审查' })).toBeDisabled();
  await expect(table.locator('tr[data-step="merge"]')).toContainText('项目配置');
  await expect(table.locator('tr[data-step="build"]')).toContainText('主机默认链');

  // Harness → 模型 → Effort, the composer's own pickers: a step's choice is saved with pf override at once.
  const verification = table.locator('tr[data-step="verification"]');
  await verification.getByRole('button', { name: '选择 Harness' }).click();
  await page.getByRole('option', { name: 'Claude Code' }).click();
  await verification.getByRole('button', { name: '选择模型' }).click();
  await page.getByRole('option', { name: /Opus 5\.5/ }).click();
  await expect(verification.getByRole('status')).toHaveText('已保存，下一次派发起生效');
  await verification.getByRole('button', { name: '选择 Effort' }).click();
  await page.getByRole('option', { name: '高' }).click();
  await verification.getByRole('button', { name: '＋回退模型' }).click();
  await verification.getByRole('button', { name: '选择模型' }).nth(1).click();
  await page.getByRole('option', { name: /Opus 5\.5/ }).click();
  await expect(verification).toContainText('回退 1');
  await table.getByRole('checkbox', { name: '跳过 验证' }).check();
  const saved = (await writes(page)).filter(write => write.wi === 'wi_run473');
  expect(saved.map(({ step, action, models }) => ({ step, action, models }))).toEqual([
    { step: 'verification', action: 'models', models: [{ harness: 'claude', model: 'claude-opus-5-5' }] },
    { step: 'verification', action: 'models', models: [{ harness: 'claude', model: 'claude-opus-5-5', effort: 'high' }] },
    { step: 'verification', action: 'models', models: [{ harness: 'claude', model: 'claude-opus-5-5', effort: 'high' }, { harness: 'claude', model: 'claude-opus-5-5' }] },
    { step: 'verification', action: 'skip', models: undefined },
  ]);

  const rounds = detail.getByRole('region', { name: '每一轮' });
  await expect(rounds).toContainText('第 1 轮');
  await expect(rounds).toContainText('3 个阻断问题');
  await expect(rounds).toContainText('后续：');
  await expect(detail.getByRole('region', { name: '当前 agent 实时' })).toContainText('正在写 syncFactory 的测试。');
  await expect(detail.getByRole('region', { name: '日志尾部' })).toContainText('edit installed.ts');
  await shot(page, info, 'desktop-detail');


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

test('an answer while the butler\'s turn runs waits on its card until that turn ends, and the count drops', async ({ page }) => {
  await openPane(page, { turnRunning: ['polyforge'] });
  const tabs = pane(page).getByRole('tablist', { name: '项目管家' });
  const butler = pane(page).getByRole('tabpanel', { name: 'polyforge 的管家' });
  const ask = butler.getByRole('article', { name: /pf ops pull 还是/ });
  await ask.getByRole('button', { name: '按建议：pf ops pull' }).click();
  await expect(ask).toContainText('已答复，等管家这一轮结束后送达');
  await expect(ask).toContainText('→ 你：pf ops pull');
  await expect(ask).toHaveAttribute('data-done', 'true');
  await expect(ask.getByRole('button')).toHaveCount(0);
  await expect(tabs.getByRole('tab', { name: /^polyforge/ })).toHaveText('polyforge1');
  expect(await writes(page)).toContainEqual({ action: 'answer', cell: 'default', project: 'polyforge', id: 'q1', option: 'pull' });
});

test('an analysis waiting for the owner is a 分析 card; its detail shows the conclusion and releases or answers it', async ({ page }, info) => {
  await openPane(page);
  const card = pane(page).getByRole('button', { name: /^分析 polyforge#480/ });
  await expect(card).toContainText('分析');
  await expect(card).toContainText('删掉旧的任务页');
  await expect(card).toContainText('待人回答');
  await card.click();
  const detail = page.getByRole('dialog', { name: '分析详情 polyforge#480' });
  await expect(detail.getByRole('region', { name: '分析结论' })).toContainText('建议：任务页的分析卡片挪进运行态。');
  await expect(detail.getByRole('region', { name: '分析结论' })).not.toContainText('页面里没有旧入口');
  await expect(detail.getByRole('list', { name: '问人清单' })).toContainText('旧入口直接删，不留跳转？');
  await shot(page, info, 'desktop-analysis');
  // 回答 needs words; 放行 accepts every recommendation, and the card leaves once the cards are read again.
  await expect(detail.getByRole('button', { name: '回答并重新分析' })).toBeDisabled();
  await detail.getByRole('button', { name: '按建议放行' }).click();
  await expect(page.getByRole('dialog', { name: '分析详情 polyforge#480' })).toHaveCount(0);
  await expect(card).toHaveCount(0);
  expect((await writes(page)).flatMap(write => write.prep ? [write.prep] : []))
    .toEqual([{ wi: 'wi_ana480', profile: 'default', workspace: '/fixture/work', action: 'confirm' }]);
});

test('手册: the project part and this host\'s general copy are edited; the general one goes back to the shipped copy', async ({ page }) => {
  await openPane(page);
  await pane(page).getByRole('tabpanel', { name: 'polyforge 的管家' }).getByRole('button', { name: '手册', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'polyforge 的管家手册' });
  const text = dialog.getByRole('textbox', { name: '项目手册' });
  await expect(text).toHaveValue(/发版前先过集成批次/);
  await text.fill('# polyforge 项目手册\n门禁红先看是否偶发。');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('已保存，管家下次醒来时读取');
  await dialog.getByRole('radio', { name: '通用手册' }).check();
  await expect(dialog.getByRole('button', { name: '恢复出厂' })).toBeDisabled();
  await dialog.getByRole('textbox', { name: '通用手册' }).fill('# 通用手册\n改过的副本。');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toContainText('已修改');
  await dialog.getByRole('button', { name: '恢复出厂' }).click();
  await expect(dialog.getByRole('textbox', { name: '通用手册' })).toHaveValue('# 通用手册\n需要人裁决的事一律问人。');
  expect((await writes(page)).flatMap(write => write.handbook ? [write.handbook] : [])).toEqual([
    { cell: 'default', project: 'polyforge', part: 'project', text: '# polyforge 项目手册\n门禁红先看是否偶发。' },
    { cell: 'default', project: 'polyforge', part: 'general', text: '# 通用手册\n改过的副本。' },
  ]);
});

test('a host whose butlers cannot be read says so in the panel and counts nothing', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { butler: { refuse: '管家服务未启动。' } } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  if (await tool(page).getAttribute('aria-expanded') !== 'true') await tool(page).click();
  await expect(pane(page).getByRole('alert').filter({ hasText: '无法读取管家：管家服务未启动。' })).toBeVisible();
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveCount(0);
});
