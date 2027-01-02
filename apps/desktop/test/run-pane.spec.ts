// carries: packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/RunCards.tsx, packages/ui/src/execution/QueueTab.tsx, packages/ui/src/execution/TicketConversation.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, apps/desktop/test/run-world.ts, packages/ui/src/execution/RunFlyout.tsx, packages/ui/src/execution/run-client.ts, packages/ui/src/execution/**, packages/ui/src/execution/butler-client.ts, packages/ui/src/execution/run-pane.css, packages/ui/src/kit/CheckboxSelect.tsx, packages/ui/src/models/model-controls.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/test/butler-fixture.mjs, packages/ui/src/workitem/WorkItemParts.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { signIn } from './page-fixture.ts';
import { outage } from './page-requests.ts';
import { at, broadcast, cardOf, composer, conversation, dagDevelopHeader, expectCountCorners, filterOf, headOf, hubRows, hubs, hubTab, hubWorld, inHub, longHistory, openPane as openWorld, pane, panelTitle, pickProject, queueCard, queueCards, queueWorld, shot as themes, stepCell, stepFlyout, steps,
  thread, tool, toQueue, toRunning, wokenRun, world } from './run-world.ts';
import type { Ticket } from './run-world.ts';

const catalogs = {
  pi: [{ id: 'glm-5.3', name: 'GLM 5.3', provider: 'zai', efforts: ['off', 'low', 'medium', 'high'] },
    { id: 'deepseek-flash', name: 'DeepSeek Flash', provider: 'deepseek', efforts: ['off'] }],
  claude: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', efforts: ['low', 'medium', 'high'] }],
};

async function openPane(page: Page, butler: Record<string, unknown> | true = true, attention = 2, harnessCatalogs: Record<string, unknown> = catalogs) {
  expect((await page.request.post('/__fixture/reset', { data: { butler, settings: { cells: [], harnessCatalogs } } })).ok()).toBe(true);
  await signIn(page);
  if (attention) {
    await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText(String(attention));
    await expect(tool(page)).toHaveAttribute('aria-description', new RegExp(`${attention} 件卡住了，等你`));
  } else await expect(tool(page).locator('.shell-tool-attention-count')).toHaveCount(0);
  if (await tool(page).getAttribute('aria-expanded') !== 'true') await tool(page).click();
  await expect(pane(page)).toBeVisible();
}

async function shot(page: Page, info: TestInfo, name: string) {
  await page.screenshot({ path: info.outputPath(`${name}.png`) });
}

const writes = async (page: Page) => (await page.request.get('/__fixture/butler')).json() as Promise<Record<string, unknown>[]>;

test.use({ viewport: { width: 1440, height: 980 } });
test.describe.configure({ timeout: 60_000 });

test('所有卡片宽度都是 180：桌面所有卡片一样宽且内容不溢出', async ({ page }, info) => {
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: [
    { key: 'wi:default:wi_run475', wi: 'wi_run475', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#475', workflow: 'develop', workflowVersion: '20261231.1', stepCount: 6, reason: '返工次数已用完：构建失败',
      goal: '等你回答的票', status: 'awaiting_answer', group: 'waiting' },
    { key: 'wi:default:wi_run473', wi: 'wi_run473', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#473', workflow: 'develop', workflowVersion: '20261231.1', goal: '运行中的票', status: 'running', group: 'running',
      step: 'review', stepIndex: 2, stepCount: 6 },
    { key: '@runs/run_7', wi: 'run_7', profile: '@runs', workspace: '/fixture/work', project: 'runs',
      slug: 'weekly-report · run_7', workflow: 'weekly-report', workflowVersion: '20270101.1', goal: '生成本周发布周报',
      status: 'running', group: 'running', step: 'write', stepIndex: 1, stepCount: 3, openerName: '巡检助手' },
    { key: 'task:default:task_wide', taskId: 'task_wide', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      goal: '很长的任务目标，用来检查卡片窄的时候是否换行', status: 'running', group: 'running' },
  ], failures: [] } }));
  const butler = { rows: [{ cell: 'default', project: 'polyforge', pending: [] }], cards: [], analyses: [] };
  await openPane(page, butler, 1);
  const cards = pane(page).getByRole('region', { name: '运行卡片' });
  const all = cards.locator('.run-card');
  await expect(all).toHaveCount(4);
  const widths = await all.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().width));
  for (const width of widths) expect(width).toBeCloseTo(180, 1);
  expect(new Set(widths.map(width => Math.round(width))).size).toBe(1);
  const overflow = await all.evaluateAll(nodes => nodes.map(node => {
    const box = node.getBoundingClientRect();
    const head = node.querySelector('.run-card-head') as HTMLElement;
    return {
      card: node.scrollWidth - node.clientWidth,
      head: head.scrollWidth - head.clientWidth,
      outside: [...node.querySelectorAll('.work-status, .run-card-reason, .run-card-progress small, .run-card-sub')].filter(part => {
        const partBox = part.getBoundingClientRect();
        return partBox.left < box.left - 0.5 || partBox.right > box.right + 0.5;
      }).map(part => part.textContent),
    };
  }));
  expect(overflow).toEqual(Array.from({ length: 4 }, () => ({ card: 0, head: 0, outside: [] })));
  await expect(all.first().locator('.run-card-sub')).toHaveCSS('text-overflow', 'ellipsis');
  await shot(page, info, 'desktop-cards-180');
});

test('the running cards and a filter per project; the conversation under them stays', async ({ page }, info) => {
  await openPane(page);
  const cards = pane(page).getByRole('region', { name: '运行卡片' });
  const running = pane(page).getByRole('region', { name: '运行中' });
  const waiting = pane(page).getByRole('region', { name: '卡住了，等你' });
  await expect(running.getByRole('button', { name: /polyforge#473/ })).toBeVisible();
  await expect(running.getByRole('button', { name: /sandbox#88/ })).toBeVisible();
  await expect(waiting.getByRole('heading')).toHaveText('卡住了，等你（2）');
  await expect(running.getByRole('heading')).toHaveText('运行中（2）');
  await expect(pane(page).getByRole('heading', { level: 2 }).locator('.side-tab-count')).toHaveText('4');
  await shot(page, info, 'desktop-cards');
  const card473 = running.getByRole('button', { name: /polyforge#473/ });
  await expect(card473).toHaveAccessibleName(/^开发，运行中，第 2 \/ 5 步 · 审查，polyforge#473 /);
  const sub = card473.locator('.run-card-sub');
  await expect.soft(sub).toHaveCSS('text-overflow', 'ellipsis');
  expect.soft(await sub.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
  const waitingCard = waiting.getByRole('button', { name: /polyforge#475/ });
  await expect.soft(waitingCard.locator('.work-status')).toHaveCSS('white-space', 'nowrap', { timeout: 1500 });
  await expect.soft(cards.getByRole('combobox', { name: '按项目筛选' })).toHaveCount(0, { timeout: 1500 });

  const tabs = cards.getByRole('group', { name: '按项目筛选' });
  await expect(tabs).toBeVisible({ timeout: 1500 });
  expect((await tabs.boundingBox())!.y).toBeLessThan((await cards.locator('.run-strip').first().boundingBox())!.y);
  await expect(tabs.getByRole('button')).toHaveText(['全部 4', 'default 4']);

  const all = tabs.getByRole('button', { name: /^全部/ });
  await expect(all).toHaveAttribute('aria-pressed', 'true');
  await pickProject(cards, 'default', 'sandbox');
  await expect(cards.getByRole('button', { name: /polyforge#/ })).toHaveCount(0);
  await expect(conversation(page).getByRole('heading', { name: /管家底层接口/ })).toBeVisible();
  await expect(cards.getByRole('button', { name: /sandbox#88/ })).toBeVisible();
  await expect(all).toHaveAttribute('aria-pressed', 'false');
  await all.click();
  await expect(cards.getByRole('button', { name: /polyforge#473/ })).toBeVisible();
});

test('step model and effort menus keep a row of height and stay in the viewport', async ({ page }) => {
  await openPane(page);
  await cardOf(page, 'polyforge#473').click();
  await stepCell(page, '审查').click();
  const review = stepFlyout(page).getByRole('region', { name: '步骤设置' }).locator('[data-step="review"]');
  await review.getByRole('button', { name: /^下一轮/ }).click();
  const first = review.locator('.pf-settings-candidates > li').first(), group = first.locator('.session-picker-group');
  await expect(group).toHaveCSS('display', 'flex');
  const tops = await group.locator('.session-option-anchor > .session-chip').evaluateAll(buttons =>
    buttons.map(button => Math.round(button.getBoundingClientRect().top)));
  expect(new Set(tops).size).toBe(1);
  for (const name of ['选择模型', '选择 Effort']) {
    await first.getByRole('button', { name }).click();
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
  await openPane(page, true, 2, { pi: [], claude: models });
  await cardOf(page, 'polyforge#473').click();
  await stepCell(page, '审查').click();
  const review = stepFlyout(page).getByRole('region', { name: '步骤设置' }).locator('[data-step="review"]');
  await expect(review).toBeVisible();
  await review.getByRole('button', { name: /^下一轮/ }).click();
  await page.locator('.step-next-panel').evaluate(element => {
    element.closest('dialog')!.style.top = '0px';
    (element as HTMLElement).style.maxHeight = '110px';
    const row = element.querySelector('.pf-settings-candidates')!;
    element.scrollTop = row.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop + 5;
  });
  const picker = review.getByRole('button', { name: '选择模型' }).first();
  const chip = (await picker.boundingBox())!;
  await picker.click();
  const menu = page.locator('.session-option-menu');
  await expect(menu.getByRole('option')).toHaveCount(1);
  const loading = (await menu.boundingBox())!;
  expect(loading.y + loading.height).toBeLessThanOrEqual(chip.y);
  release();
  await expect(menu.getByRole('option')).toHaveCount(8);
  await expect.poll(async () => { const now = (await picker.boundingBox())!; return (await menu.boundingBox())!.y - now.y - now.height; }).toBeGreaterThan(0);
  const settled = (await menu.boundingBox())!;
  expect(settled.height).toBeGreaterThan(loading.height);
  expect(settled.y).toBeGreaterThanOrEqual(0);
  expect(settled.y + settled.height).toBeLessThanOrEqual(500);
  expect(await menu.evaluate(element => element.scrollHeight <= element.clientHeight + 1)).toBe(true);
  await expect(menu.getByRole('option').last()).toBeInViewport();
});

const region = (page: Page) => pane(page).getByRole('region', { name: '队列卡片' });
const section = (page: Page, name: string) => region(page).getByRole('region', { name, exact: true });
const preps = async (page: Page) => (await writes(page)).flatMap(write => write.prep ? [write.prep] : []);
const submitted = (wi: string, more = {}) => ({ wi, profile: 'default', workspace: '/fixture/work', action: 'submit', ...more });

test('队列面板：六种状态分四段，照主机的顺序，各有自己的内容和按钮；数字是列表的张数；项目的筛选两个面板共用', async ({ page }) => {
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: queueCards(), failures: [], truncated: [
    { profile: 'default', project: 'polyforge', status: 'draft' }, { profile: 'default', project: 'sandbox', status: 'ready' }] } }));
  await openWorld(page, queueWorld());
  await expect(panelTitle(page, '工单队列')).toBeVisible();
  await expect(panelTitle(page, '工单队列').locator('.side-tab-count')).toHaveText('10');
  await expect(panelTitle(page, '工单队列').locator('.side-tab-asks')).toHaveText('4');
  await expect(region(page).getByRole('heading')).toHaveText(['排队中（4）', '等你核对（1）', '等你确认（2）', '草稿（3）']);
  await expect(region(page).locator('.queue-card b')).toHaveText(['polyforge#610', 'polyforge#611', 'sandbox#90', 'polyforge#612', 'polyforge#654', 'polyforge#633',
    'sandbox#91', 'polyforge#560', 'polyforge#634', 'sandbox#92']);
  await themes(page, 'desktop-1-states');
  const buttons = (ref: string) => queueCard(page, ref).locator('.desktop-button');
  await expect(queueCard(page, 'polyforge#610')).toHaveText(/启动失败.*主机已暂停/);
  await expect(buttons('polyforge#610')).toHaveText(['重试']);
  await expect(queueCard(page, 'polyforge#611').locator('p')).toHaveText(['前置票还没完成：polyforge#610', '等 polyforge#612 完成']);
  await expect(queueCard(page, 'sandbox#90').locator('p')).toHaveText(['正在启动']);
  await expect(buttons('polyforge#611')).toHaveCount(0);
  await expect(queueCard(page, 'polyforge#612')).toHaveText(/就绪优先级 紧急/);
  await expect(buttons('polyforge#612')).toHaveText(['执行']);
  await expect(queueCard(page, 'polyforge#633').locator('.pf-tag:not(.work-status)')).toHaveText(['审查通过', '优先级 高', '自动建']);
  await expect(queueCard(page, 'polyforge#633').locator('dt')).toHaveText(['做什么', '为什么', '做完后']);
  await expect(queueCard(page, 'polyforge#633').locator('dd')).toHaveText([/^修好两处小问题/, /^测试读到了主机自己装的工具/, /^六条各有结论/]);
  await expect(queueCard(page, 'polyforge#633')).toContainText('即表示你同意执行');
  await expect(buttons('polyforge#633')).toHaveText(['再聊聊', '确认并执行']);
  await expect(queueCard(page, 'sandbox#91')).toContainText('没有工作流，无法执行：需先在会话中审查一次。');
  await expect(buttons('sandbox#91')).toHaveText(['再聊聊']);
  await expect(queueCard(page, 'sandbox#91').locator('.pf-tag:not(.work-status)')).toHaveAttribute('data-tone', 'amber');
  await expect(queueCard(page, 'polyforge#634').locator('.pf-tag:not(.work-status)')).toHaveText(['自动建']);
  await expect(queueCard(page, 'sandbox#92').locator('.pf-tag:not(.work-status)')).toHaveText(['优先级 低']);
  await expect(buttons('sandbox#92')).toHaveText(['开聊']);
  await expect(section(page, '草稿').locator('.queue-cut')).toHaveText('polyforge 只列了最新 200 张，其余在工单页');
  await expect(section(page, '排队中').locator('.queue-cut')).toHaveText('sandbox 就绪的只列了最新 200 张，其余在工单页');
  await expect(filterOf(region(page)).getByRole('button')).toHaveText(['全部 10', 'default 10']);
  await pickProject(region(page), 'default', 'sandbox');
  await expect(region(page).locator('.queue-card b')).toHaveText(['sandbox#90', 'sandbox#91', 'sandbox#92']);
  await expect(region(page).locator('.queue-cut')).toHaveText('就绪的只列了最新 200 张，其余在工单页');
  await toRunning(page);
  await toQueue(page);
  await expect(hubTab(region(page), 'default')).toHaveText('default · sandbox 3');
  await expect(hubTab(region(page), 'default')).toHaveAttribute('aria-pressed', 'true');
});

const runCards = (page: Page) => pane(page).getByRole('region', { name: '运行卡片' });
const refs = (cards: Locator) => cards.locator('.run-card b, .queue-card b');

test('筛选：「全部」加每个 AIHub 一个下拉，按显示的名字排；选项目只看它的，两个页签共用；选「全部项目」只按 AIHub 筛选', async ({ page }) => {
  await openWorld(page, hubWorld(), [], hubs);
  await toQueue(page);
  const cards = region(page), filter = filterOf(cards), acme = hubTab(cards, 'acme'), radios = filter.getByRole('radio');
  await expect(filter.getByRole('button')).toHaveText(['全部 6', 'acme-engineering 5', 'lab 1', '内置 0']);
  await acme.click();
  await expect(filter.locator('label')).toHaveText(['全部项目5', 'billing1', 'docs-site1', 'infra0', 'mobile-gateway3']);
  await expect(filter.getByRole('radio', { checked: true })).toHaveCount(0);
  await expect(acme).toHaveAttribute('aria-pressed', 'false');
  await expect(refs(cards)).toHaveCount(6);
  await radios.nth(1).click();
  await expect(radios).toHaveCount(0);
  await expect(refs(cards)).toHaveText(['billing#14 · acme-engineering']);
  await expect(filter.getByRole('button')).toHaveText(['全部 6', 'acme-engineering · billing 1', 'lab 1', '内置 0']);
  await expect(acme).toHaveAttribute('aria-pressed', 'true');
  await expect(acme).toHaveCSS('color', await acme.evaluate(node => getComputedStyle(node).borderTopColor));
  await toRunning(page);
  await expect(filterOf(runCards(page)).getByRole('button')).toHaveText(['全部 3', 'acme-engineering · billing 1', 'lab 1', '内置 0']);
  await expect(runCards(page).locator('.run-card-sub')).toHaveText([/^billing#2 · acme-engineering /]);
  await toQueue(page);
  await acme.click();
  await expect(filter.getByRole('radio', { name: /^billing/ })).toBeChecked();
  await radios.first().click();
  await expect(acme).toHaveText('acme-engineering 5');
  await expect(acme).toHaveAttribute('aria-pressed', 'true');
  await expect(refs(cards)).toHaveText(['mobile-gateway#11', 'mobile-gateway#12', 'mobile-gateway#13', 'billing#14 · acme-engineering', 'docs-site#15']);
  await acme.click();
  await expect(radios.first()).toBeChecked();
});

test('只有一个项目的 AIHub 没有下拉，点一下就筛选', async ({ page }) => {
  await openWorld(page, hubWorld(), [], hubs);
  await toQueue(page);
  const lab = hubTab(region(page), 'lab');
  await expect(hubTab(region(page), 'acme')).toHaveAttribute('aria-haspopup', 'true');
  await expect(hubTab(region(page), 'acme').locator('svg')).toHaveCount(1);
  await expect(lab).not.toHaveAttribute('aria-haspopup');
  await expect(lab.locator('svg')).toHaveCount(0);
  await lab.click();
  await expect(lab).toHaveAttribute('aria-pressed', 'true');
  await expect(refs(region(page))).toHaveText(['billing#16 · lab']);
});

test('the built-in AIHub goes by one name in the pane: a task, and what could not be read', async ({ page }) => {
  const task = { key: 'task:default:t1', taskId: 't1', profile: 'default', workspace: '/fixture/work', project: 'notes', goal: '核对一次账单', status: 'running', group: 'running' };
  await openWorld(page, { ...world(), rows: hubRows(), cards: [task] }, [], hubs);
  await toRunning(page);
  await cardOf(page, '任务').click();
  await expect(page.getByRole('dialog', { name: /^运行详情/ }).locator('.run-kv')).toContainText('AIHub内置');
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: [task], failures: [
    { profile: 'default', project: 'notes', reason: 'default·notes：没有回应' }, { profile: 'default', reason: '连不上' }, { profile: 'lab', reason: '连不上' }] } }));
  await pane(page).getByRole('button', { name: /^刷新/ }).click();
  await expect(pane(page)).toContainText('内置·notes：没有回应；内置：连不上；lab：连不上');
  await expect(pane(page)).not.toContainText('default');
});

test('cards of same-named projects name their AIHub', async ({ page }) => {
  const twins = [{ name: 'acme', projects: ['billing', 'infra', 'docs'] }, { name: 'default', projects: ['billing'], builtin: 'unknown' as const },
    { name: 'lab', projects: ['infra'], disabled: true as const }];
  const queued = { status: 'draft', group: 'queue', step: undefined, createdAt: at(0) };
  const [acme, ...rest] = hubRows(twins.filter(hub => !hub.disabled));
  await openWorld(page, { ...world(), rows: [{ ...acme, pending: [{ id: 'ask-1', at: at(0), title: '留不留旧字段', options: [], cell: 'acme', project: 'billing', slug: 'billing#9' }] }, ...rest],
    cards: [inHub('acme', 'billing#1'), inHub('default', 'billing#2'), inHub('acme', 'docs#3'),
      { key: 'task:default:t1', taskId: 't1', profile: 'default', workspace: '/fixture/work', project: 'billing', goal: '核对一次账单', status: 'running', group: 'running' },
      inHub('acme', 'billing#11', queued), inHub('default', 'billing#12', queued), inHub('acme', 'docs#13', queued),
      inHub('acme', 'infra#14', queued), inHub('lab', 'infra#14', queued)] }, [], twins);
  await toRunning(page);
  const runCardTexts = await runCards(page).locator('.run-card').evaluateAll(nodes => nodes.map(node => node.textContent ?? ''));
  expect(runCardTexts).toEqual([
    expect.stringContaining('billing · acme'),
    expect.stringContaining('billing#1 · acme'),
    expect.stringContaining('billing#2 · 内置'),
    expect.stringContaining('docs#3'),
    expect.stringContaining('任务 · 内置'),
  ]);
  const title = pane(page).locator('.run-conv-ref');
  await cardOf(page, 'billing#2 ').click();
  await expect(title).toHaveText('billing#2 · 内置');
  await cardOf(page, 'docs#3').click();
  await expect(title).toHaveText('docs#3');
  await toQueue(page);
  await expect(refs(region(page))).toHaveText(['billing#11 · acme', 'billing#12 · 内置', 'docs#13', 'infra#14 · acme', 'infra#14 · lab']);
});

test('AIHub 下拉的键盘：方向键打开，焦点在选中的那项，回车选定；Esc 只关下拉，焦点回到标签', async ({ page }) => {
  await openWorld(page, hubWorld(), [], hubs);
  await toQueue(page);
  const cards = region(page), acme = hubTab(cards, 'acme'), radio = (name: RegExp) => filterOf(cards).getByRole('radio', { name });
  await pickProject(cards, 'acme', 'docs-site');
  await expect(acme).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(radio(/^docs-site/)).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(radio(/^infra/)).toBeFocused();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await expect(acme).toHaveText('acme-engineering · mobile-gateway 3');
  await expect(acme).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(radio(/^mobile-gateway/)).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(radio(/./)).toHaveCount(0);
  await expect(acme).toBeFocused();
  await expect(acme).toHaveText('acme-engineering · mobile-gateway 3');
  await expect(pane(page)).toBeVisible();
});

test('在跑的工作流只有一张卡片时，下拉的每一项都点得到', async ({ page }) => {
  const many = [{ name: 'acme-engineering', projects: Array.from({ length: 11 }, (_, index) => `project-${index}`) }];
  await openWorld(page, { ...world(alpha), rows: hubRows(many), cards: hubWorld().cards.slice(0, 1) }, [], many);
  await expect(conversation(page)).toBeVisible();
  await expect(runCards(page).locator('.run-card')).toHaveCount(1);
  await hubTab(runCards(page), 'acme').click();
  const options = filterOf(runCards(page)).locator('label');
  await expect(options).toHaveCount(12);
  await expect.poll(() => options.evaluateAll(nodes => nodes.map(node => {
    const { left, top, width, height } = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(left + width / 2, top + height / 2));
  }))).toEqual(Array(12).fill(true));
});

test('按 AIHub 筛选时的各句提示：没有在跑的票写 AIHub 名，设置读不了只写它的，「只列了最新 200 张」带项目名；跳到筛选外的票回到「全部」', async ({ page }) => {
  const rows = hubRows().map(row => row.project === 'billing' ? { ...row, unread: { reason: `${row.cell} 的设置读不出来` } } : row);
  const { cards } = hubWorld(), item = { id: 'wi_run3', slug: 'billing#3', project: 'billing', profile: 'lab', status: 'running', goal: 'lab 的 billing#3',
    bundle_name: 'develop', updatedAt: '2026-12-23T10:00:00Z' };
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards, failures: [], truncated: [
    { profile: 'acme-engineering', project: 'mobile-gateway', status: 'draft' }, { profile: 'lab', project: 'billing', status: 'draft' }] } }));
  await page.route('**/api/polyforge/work-items**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/work-items')
    ? { pairs: [{ profile: 'lab', project: 'billing' }], items: [item] } : { item: { ...item, content: '# 票' } } }));
  await openWorld(page, { ...hubWorld(), rows }, [], hubs);
  await toQueue(page);
  const queue = region(page), unread = queue.locator('.run-unread'), cut = queue.locator('.queue-cut');
  const [acmeUnread, labUnread] = ['acme-engineering', 'lab'].map(hub => `billing · ${hub}：${hub} 的设置读不出来。修复前此项目的工单不会执行。`);
  await expect(unread).toHaveText([acmeUnread!, labUnread!]);
  await pickProject(queue, 'acme', '全部项目');
  await expect(unread).toHaveText([acmeUnread!]);
  await expect(cut).toHaveText('mobile-gateway 只列了最新 200 张，其余在工单页');
  await pickProject(queue, 'acme', 'mobile-gateway');
  await expect(unread).toHaveCount(0);
  await expect(cut).toHaveText('只列了最新 200 张，其余在工单页');
  await toRunning(page);
  await pickProject(runCards(page), 'acme', 'infra');
  await expect(runCards(page).locator('.run-empty')).toHaveText('infra 暂无运行中的工作流');
  await pickProject(runCards(page), '内置', '全部项目');
  await expect(runCards(page).locator('.run-empty')).toHaveText('内置 暂无运行中的工作流');
  const jump = async () => {
    await page.getByRole('button', { name: '工单入口', exact: true }).click();
    await page.getByRole('region', { name: '工单列表', exact: true }).getByRole('button', { name: /#3/ }).click();
    await page.getByRole('button', { name: '打开运行工单' }).click();
    await expect(cardOf(page, 'billing#3')).toHaveAttribute('aria-pressed', 'true');
  };
  await jump();
  await expect(hubTab(runCards(page), '全部')).toHaveAttribute('aria-pressed', 'true');
  await hubTab(runCards(page), 'lab').click();
  await jump();
  await expect(hubTab(runCards(page), 'lab')).toHaveAttribute('aria-pressed', 'true');
});

test('筛着的项目不在了，回到「全部」', async ({ page }) => {
  let rows = hubRows();
  await page.route('**/api/butler', route => route.fulfill({ json: { rows } }));
  await openWorld(page, hubWorld(), [], hubs);
  await toQueue(page);
  const cards = region(page);
  await pickProject(cards, 'acme', 'infra');
  await expect(refs(cards)).toHaveCount(0);
  rows = rows.filter(row => row.cell !== 'acme-engineering' || row.project === 'mobile-gateway');
  await pane(page).getByRole('button', { name: /^刷新/ }).click();
  await expect(hubTab(cards, 'acme')).toHaveText('acme-engineering 5');
  await expect(hubTab(cards, 'acme')).toHaveAttribute('aria-pressed', 'false');
  await expect(hubTab(cards, '全部')).toHaveAttribute('aria-pressed', 'true');
  await expect(refs(cards)).toHaveCount(6);
});

test('同名项目的提示里，内置的写「内置」', async ({ page }) => {
  const twins = [hubs[0]!, { name: 'default', projects: ['billing', 'notes'], builtin: 'unknown' }];
  const rows = hubRows(twins).map(row => row.cell === 'default' && row.project === 'billing' ? { ...row, unread: { reason: '设置读不出来' } } : row);
  await openWorld(page, { ...world(), rows }, [], twins);
  await expect(runCards(page).locator('.run-unread')).toHaveText('billing · 内置：设置读不出来。修复前此项目的工单不会执行。');
});

async function panelWidth(page: Page, width: number) {
  const handle = page.getByRole('separator', { name: '调整右栏宽度', exact: true }), box = (await handle.boundingBox())!;
  const x = box.x + box.width / 2, y = box.y + box.height / 2, now = Number(await handle.getAttribute('aria-valuenow'));
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + now - width, y, { steps: 4 });
  await page.mouse.up();
  await expect(handle).toHaveAttribute('aria-valuenow', String(width));
}

test('the confirm buttons sit beside the ticket number', async ({ page }) => {
  await openWorld(page, queueWorld());
  await toQueue(page);
  const cards = [{ ref: 'polyforge#633', buttons: 2 }, { ref: 'sandbox#91', buttons: 1 }, { ref: 'polyforge#654', buttons: 1 }];
  for (const width of [560, 480, 280]) {
    await panelWidth(page, width);
    for (const { ref, buttons } of cards) {
      const { card, title, number, tags, acts } = await headOf(queueCard(page, ref));
      const at = `${ref} at ${width}`;
      expect(acts, at).toHaveLength(buttons);
      expect(new Set(acts.map(act => act.top)).size, at).toBe(1);
      expect(Math.abs(card.right - acts.at(-1)!.right - 13), at).toBeLessThanOrEqual(1);
      for (const act of acts) {
        expect(act.bottom, at).toBeLessThanOrEqual(title.top);
        expect(act.left, at).toBeGreaterThan(card.left);
        for (const part of [number, ...tags]) expect(act.left >= part.right || act.top >= part.bottom, at).toBe(true);
      }
      if (width >= 480) expect(acts[0]!.top < number.bottom && acts[0]!.bottom > number.top, at).toBe(true);
    }
    await themes(page, `desktop-confirm-${width}`);
  }
});

test('被占的、等前置的票只写在等什么，没有「开跑」，开没开自动开跑都一样；开着时马上轮到的也没有；没被挡的就绪票才有', async ({ page }) => {
  const line = (n: number, status: string, more: Record<string, unknown>) => ({ ...queueCards()[1]!, key: `wi:default:wi_${n}`, wi: `wi_${n}`, slug: `polyforge#${n}`,
    goal: `第 ${n} 张`, status, reason: undefined, waitingFor: undefined, ...more });
  await openWorld(page, { ...queueWorld(), cards: [line(1, 'queued', { reason: '等 polyforge#9 做完：都改 client-renderer' }), line(2, 'queued', { reason: '等 polyforge#1 完成', waitingFor: ['polyforge#1'] }),
    line(3, 'queued', { reason: '轮到时自动开跑' }), line(4, 'ready', {}), line(5, 'ready', { reason: '等 polyforge#1 完成', waitingFor: ['polyforge#1'] }),
    line(6, 'ready', { reason: '前置票 polyforge#1 已失败', waitingFor: ['polyforge#1'] }), line(7, 'ready', { reason: '没有工作流，不能开跑：要先在会话里审查一次', noWorkflow: true })] });
  await toQueue(page);
  const notes = { 1: '等 polyforge#9 做完：都改 client-renderer', 2: '等 polyforge#1 完成', 3: '轮到时自动开跑', 5: '等 polyforge#1 完成', 6: '前置票 polyforge#1 已失败',
    7: '没有工作流，不能开跑：要先在会话里审查一次' };
  for (const [n, note] of Object.entries(notes)) {
    await expect(queueCard(page, `polyforge#${n}`).locator('p')).toHaveText([note]);
    await expect(queueCard(page, `polyforge#${n}`).locator('.desktop-button')).toHaveCount(0);
  }
  await expect(queueCard(page, 'polyforge#4').locator('.desktop-button')).toHaveText(['执行']);
  await queueCard(page, 'polyforge#2').getByRole('button', { name: /^polyforge#2 / }).click();
  const flyout = page.getByRole('dialog', { name: '运行详情 polyforge#2' });
  await expect(flyout.locator('.run-flyout-reason')).toHaveText('等 polyforge#1 完成');
  await expect(flyout.getByText(/没有此工单的运行记录|正在启动/)).toHaveCount(0);
});

const painted = (card: Locator) => card.evaluate(node => {
  const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
  const rgb = (color: string) => { canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1); return [...canvas.getImageData(0, 0, 1, 1).data]; };
  const light = (color: string) => rgb(color).slice(0, 3).map(part => part / 255).map(part => part <= .04045 ? part / 12.92 : ((part + .055) / 1.055) ** 2.4)
    .reduce((sum, part, index) => sum + part * [.2126, .7152, .0722][index]!, 0);
  const behind = (element: Element): string => {
    const color = getComputedStyle(element).backgroundColor;
    if (rgb(color)[3] === 255) return color;
    const under = behind(element.parentElement!);
    canvas.fillStyle = under; canvas.fillRect(0, 0, 1, 1);
    canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1);
    return `rgb(${[...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3)})`;
  };
  const texts = [...node.querySelectorAll('*')].filter(part => [...part.childNodes].some(child => child.nodeType === 3 && child.textContent!.trim()));
  const style = getComputedStyle(node);
  return { background: rgb(style.backgroundColor).join(), border: rgb(style.borderTopColor).join(), line: style.borderTopStyle,
    contrast: Math.min(...texts.map(part => { const [a, b] = [light(getComputedStyle(part).color), light(behind(part))].sort((x, y) => y - x); return (a! + .05) / (b! + .05); })) };
});

test('草稿灰底虚线、排队淡黄、没跑起来红、运行淡绿：三套主题下都分得清、读得清，悬停有变化，展开的仍是蓝边', async ({ page }) => {
  const running = world({ wi: 'wi_run', slug: 'polyforge#700', goal: '自带 AIHub' });
  await openWorld(page, { ...running, cards: [...running.cards, ...queueCards()] });
  const away = () => page.mouse.move(5, 5);
  const run = pane(page).getByRole('region', { name: '运行中' }).getByRole('button', { name: /polyforge#700/ });
  const blue = () => page.evaluate(() => {
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.color = 'var(--blue)';
    const value = getComputedStyle(probe).color;
    probe.remove();
    return value;
  });
  for (const theme of ['light', 'mist', 'dark']) {
    await page.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
    await toRunning(page);
    await away();
    const kinds: Record<string, Awaited<ReturnType<typeof painted>>> = { running: await painted(run) };
    await expect(run).toHaveAttribute('aria-pressed', 'true');
    await expect(run).toHaveCSS('border-top-color', await blue());
    await run.hover();
    expect((await painted(run)).background, `${theme} running hover`).not.toBe(kinds.running!.background);
    await toQueue(page);
    for (const [kind, ref] of Object.entries({ failed: 'polyforge#610', queued: 'polyforge#611', ready: 'polyforge#612', draft: 'polyforge#634' })) {
      const card = queueCard(page, ref);
      await away();
      kinds[kind] = await painted(card);
      await card.hover();
      const hovered = await painted(card);
      expect(hovered.background, `${theme} ${kind} hover`).not.toBe(kinds[kind]!.background);
      expect(hovered.contrast, `${theme} ${kind} hover text`).toBeGreaterThanOrEqual(4.5);
      await expect(card.locator('.queue-card-open')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    }
    for (const [kind, { contrast }] of Object.entries(kinds)) expect(contrast, `${theme} ${kind} text`).toBeGreaterThanOrEqual(4.5);
    const { running: green, failed, queued, ready, draft } = kinds;
    expect(ready, theme).toEqual({ ...queued, contrast: ready!.contrast });
    expect(new Set([green, failed, queued, draft].map(look => look!.background)).size, theme).toBe(4);
    expect([draft!.line, queued!.line, failed!.line], theme).toEqual(['dashed', 'solid', 'solid']);
    const card = queueCard(page, 'polyforge#611');
    await card.getByRole('button', { name: /^polyforge#611/ }).click();
    await expect(card).toHaveCSS('border-top-color', await blue());
    await page.keyboard.press('Escape');
  }
  await themes(page, 'desktop-2-colours');
});

test('「确认并开跑」连按只提交一次，成功后在排队中；被领走后的下一次读取出现在在跑的工作流；「开跑」同一个动作', async ({ page }) => {
  await openWorld(page, queueWorld());
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/polyforge/prep', async route => { await gate; await route.continue(); });
  const button = queueCard(page, 'polyforge#633').getByRole('button', { name: '确认并执行' });
  await button.click();
  await expect(button).toHaveText('正在提交…');
  await button.click({ force: true });
  release();
  await expect(page.getByText('polyforge#633 已开始执行')).toBeVisible();
  await expect(section(page, '排队中').getByRole('button', { name: /^polyforge#633/ })).toBeVisible();
  await expect(queueCard(page, 'polyforge#633')).toContainText('正在启动');
  await expect(section(page, '等你确认').getByRole('button', { name: /^polyforge#633/ })).toHaveCount(0);
  expect(await preps(page)).toEqual([submitted('wi_ask', { approve: true })]);
  await expect(tool(page, '工单队列').locator('.shell-tool-attention-count')).toHaveText('3');
  await queueCard(page, 'polyforge#612').getByRole('button', { name: '执行 polyforge#612' }).click();
  await expect(queueCard(page, 'polyforge#612')).toContainText('正在启动');
  expect(await preps(page)).toEqual([submitted('wi_ask', { approve: true }), submitted('wi_ready')]);
  const running = world({ wi: 'wi_ask', slug: 'polyforge#633', goal: '清理跟进台账' }).cards;
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: [...running, ...queueCards().filter(card => card.wi !== 'wi_ask')], failures: [] } }));
  await broadcast(page);
  await expect(queueCard(page, 'polyforge#633')).toHaveCount(0);
  await toRunning(page);
  await expect(pane(page).getByRole('region', { name: '运行中' }).getByRole('button', { name: /polyforge#633/ })).toBeVisible();
});

test('做完的票在「等你核对」：写明已经做完，没有「开跑」；红数算上它', async ({ page }) => {
  await openWorld(page, { ...queueWorld(), cards: queueCards().filter(card => card.wi === 'wi_check') });
  await expect(panelTitle(page, '工单队列')).toBeVisible();
  await expect(tool(page, '工单队列').locator('.shell-tool-attention-count')).toHaveText('1');
  await expect(panelTitle(page, '工单队列').getByLabel('1 张等你核对、等你确认或启动失败')).toHaveText('1');
  const card = section(page, '等你核对').getByRole('listitem');
  await expect(card).toHaveCount(1);
  await expect(card.locator('p')).toHaveText(['已经做完，等你核对；核对通过后关票']);
  await expect(card.locator('.desktop-button')).toHaveText(['核对通过，关工单']);
});

test('「核对通过，关票」：连点只发一次，关掉后卡片消失', async ({ page }) => {
  await openWorld(page, queueWorld());
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/polyforge/prep', async route => { await gate; await route.continue(); });
  const card = queueCard(page, 'polyforge#654'), button = card.getByRole('button', { name: '核对通过，关工单 polyforge#654' });
  await button.click();
  await expect(button).toHaveText('正在关工单…');
  await button.click({ force: true });
  release();
  await expect(page.getByText('polyforge#654 已关工单')).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect(section(page, '等你核对')).toHaveCount(0);
  await expect(tool(page, '工单队列').locator('.shell-tool-attention-count')).toHaveText('3');
  expect(await preps(page)).toEqual([{ ...submitted('wi_check'), action: 'close' }]);
});

test('「核对通过，关票」：在工单页关掉，队列里的卡片和红数跟着走；在卡片上关掉，打开着的工单页跟着变', async ({ page }) => {
  const second = { ...queueCards().find(card => card.wi === 'wi_check')!, key: 'wi:default:wi_check2', wi: 'wi_check2', slug: 'polyforge#660' };
  await page.route('**/api/polyforge/work-items**', async route => {
    const id = new URL(route.request().url()).pathname.split('/work-items/')[1];
    const { cards } = await (await page.request.get('/api/polyforge/cards')).json() as { cards: { wi: string }[] };
    const items = [['wi_check', 'polyforge#654'], ['wi_check2', 'polyforge#660']].map(([wi, slug]) => ({ id: wi, slug, project: 'polyforge', profile: 'default', goal: '真 Mac 上装一次',
      ...(cards.some(card => card.wi === wi) ? { status: 'ready', displayStatus: 'awaiting_check', displayReason: '已经做完，等你核对；核对通过后关票' } : { status: 'done', displayStatus: 'done' }) }));
    await route.fulfill({ json: id ? { item: items.find(item => item.id === id) } : { pairs: [{ profile: 'default', project: 'polyforge' }], items } });
  });
  await openWorld(page, { ...queueWorld(), cards: [...queueCards(), second] });
  const detail = page.getByRole('region', { name: '工单详情', exact: true }), box = detail.getByRole('group', { name: '等你核对' });
  const red = tool(page, '工单队列').locator('.shell-tool-attention-count');
  await expect(red).toHaveText('5');
  await queueCard(page, 'polyforge#654').getByRole('button', { name: /^polyforge#654/ }).click();
  await expect(box).toBeVisible();
  await toQueue(page);
  await expect(queueCard(page, 'polyforge#654')).toBeVisible();
  await box.getByRole('button', { name: '核对通过，关工单' }).click();
  await expect(detail.locator('.work-status')).toHaveText('已完成');
  await expect(queueCard(page, 'polyforge#654')).toHaveCount(0, { timeout: 5_000 });
  await expect(red).toHaveText('4');
  await queueCard(page, 'polyforge#660').getByRole('button', { name: /^polyforge#660/ }).click();
  await expect(box).toBeVisible();
  await queueCard(page, 'polyforge#660').getByRole('button', { name: /^核对通过，关工单/ }).click();
  await expect(detail.locator('.work-status')).toHaveText('已完成', { timeout: 5_000 });
  await expect(box).toHaveCount(0);
});

for (const [status, group] of [['queued', 'queue'], ['running', 'running']] as const) {
  test(`「核对通过，关票」被拒而票已经是 ${status}：提示写明没有关和原因`, async ({ page }) => {
    const error = '这张票带着工作流，由工作流收尾，不能在这里关';
    await openWorld(page, queueWorld());
    await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 409, json: { ok: false, outcome: 'refused', error } }));
    await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { failures: [], cards: queueCards().map(item => item.wi === 'wi_check' ? { ...item, status, group } : item) } }));
    await queueCard(page, 'polyforge#654').getByRole('button', { name: /^核对通过，关工单/ }).click();
    await expect(page.getByText(`polyforge#654 没有关工单：${error}`, { exact: true })).toBeVisible();
    await expect(section(page, '等你核对')).toHaveCount(0);
  });
}

test('「核对通过，关票」没收到结果而票已经关掉：当作关成功，不报错', async ({ page }) => {
  await openWorld(page, queueWorld());
  await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 502, json: { ok: false, outcome: 'unknown', error: '主机没有回应。' } }));
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { failures: [], cards: queueCards().filter(item => item.wi !== 'wi_check') } }));
  await queueCard(page, 'polyforge#654').getByRole('button', { name: /^核对通过，关工单/ }).press('Enter');
  await expect(page.getByText('polyforge#654 已关工单')).toBeVisible();
  await expect(page.getByText('未收到结果')).toHaveCount(0);
  await expect(queueCard(page, 'polyforge#633').getByRole('button', { name: /^polyforge#633/ })).toBeFocused();
});

for (const [what, failure] of [['这个项目', { profile: 'default', project: 'polyforge' }], ['它所在的 AIHub', { profile: 'default' }]] as const) {
  test(`「核对通过，关票」没收到结果，重读又没读到${what}：不说已关票`, async ({ page }) => {
    await openWorld(page, queueWorld());
    await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 502, json: { ok: false, outcome: 'unknown', error: 'AIHub 没有回应。' } }));
    await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { failures: [{ ...failure, reason: 'AIHub 没有回应' }],
      cards: queueCards().filter(item => 'project' in failure && item.project !== failure.project) } }));
    await queueCard(page, 'polyforge#654').getByRole('button', { name: /^核对通过，关工单/ }).click();
    await expect(page.getByText('polyforge#654 未收到结果，可能已关闭：AIHub 没有回应。可重试。')).toBeVisible();
    await expect(page.getByText('已关工单')).toHaveCount(0);
  });
}

test('用键盘关票：焦点到下一张卡片，没有下一张就到这一段的标题，队列空了到面板的标题', async ({ page }) => {
  const check = (n: number) => ({ ...queueCards().find(card => card.wi === 'wi_check')!, key: `wi:default:wi_${n}`, wi: `wi_${n}`, slug: `polyforge#${n}` });
  await openWorld(page, { ...queueWorld(), cards: [check(1), check(2), check(3)] });
  const close = async (n: number) => {
    await queueCard(page, `polyforge#${n}`).getByRole('button', { name: /^核对通过，关工单/ }).press('Enter');
    await expect(queueCard(page, `polyforge#${n}`)).toHaveCount(0);
  };
  await close(1);
  await expect(queueCard(page, 'polyforge#2').getByRole('button', { name: /^polyforge#2 / })).toBeFocused();
  await close(3);
  await expect(section(page, '等你核对').getByRole('heading')).toBeFocused();
  await close(2);
  await expect(panelTitle(page, '工单队列')).toBeFocused();
});

test('「核对通过，关票」被拒：卡片上写明原因，可以再点；没收到结果的不说没关', async ({ page }) => {
  await openWorld(page, queueWorld());
  const answer = (status: number, json: object) => page.route('**/api/polyforge/prep', route => route.fulfill({ status, json }), { times: 1 });
  const card = queueCard(page, 'polyforge#654'), button = card.getByRole('button', { name: '核对通过，关工单 polyforge#654' }), alert = card.getByRole('alert');
  await answer(409, { ok: false, outcome: 'refused', error: '这张票还有没结束的子票，子票都结束后才能关' });
  await button.click();
  await expect(alert).toHaveText('没有关工单：这张票还有没结束的子票，子票都结束后才能关');
  await expect(card.locator('p').first()).toHaveText('已经做完，等你核对；核对通过后关票');
  await themes(page, 'desktop-check-refused');
  await answer(403, { ok: false, outcome: 'refused', error: '只有工单的报告人、项目维护者或管理员能关这张票，请他们来点', code: 'AUTH-403' });
  await button.click();
  await expect(alert).toHaveText('没有关工单：只有工单的报告人、项目维护者或管理员能关这张票，请他们来点');
  await answer(502, { ok: false, outcome: 'unknown', error: '主机没有回应。' });
  await button.click();
  await expect(alert).toHaveText('未收到结果，可能已关闭：主机没有回应。可重试。');
  await button.click();
  await expect(card).toHaveCount(0);
});

test('提交被拒：卡片上写明原因，票换到另一段后还在，再点一次就重试；没聊清和没权限也写明', async ({ page }) => {
  await openWorld(page, queueWorld());
  const refuse = (status: number, body: object) => page.route('**/api/polyforge/prep', route => route.fulfill({ status, json: { ok: false, outcome: 'refused', ...body } }), { times: 1 });
  const card = queueCard(page, 'polyforge#633'), button = card.getByRole('button', { name: '确认并执行' });
  await refuse(409, { stage: 'before_ready', error: 'polyforge#633 的验收缺 AC2 的命令' });
  await button.click();
  await expect(card.getByRole('alert')).toHaveText('未开始执行：polyforge#633 的验收缺 AC2 的命令');
  await expect(button).toBeFocused();
  await card.evaluate(node => node.scrollIntoView({ block: 'center' }));
  await themes(page, 'desktop-3-refused');
  await refuse(403, { error: 'CORE-403: maintainer only' });
  await button.click();
  await expect(card.getByRole('alert')).toHaveText('只有工单的报告人、项目维护者或管理员能做这一步，什么都没有改。（CORE-403: maintainer only）');
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { failures: [], cards: queueCards().map(item =>
    item.wi === 'wi_ask' ? { ...item, status: 'ready', brief: undefined, verdict: undefined, approval: undefined } : item) } }));
  await refuse(409, { stage: 'after_ready', error: '前置票 polyforge#479 还没完成' });
  await button.click();
  await expect(section(page, '排队中').getByRole('button', { name: /^polyforge#633/ })).toBeVisible();
  await expect(card.getByRole('alert')).toHaveText('启动失败：前置票 polyforge#479 还没完成');
  await page.unroute('**/api/polyforge/cards');
  await card.getByRole('button', { name: '执行 polyforge#633' }).click();
  await expect(card).toContainText('正在启动');
  await expect(card.getByRole('alert')).toHaveCount(0);
  expect(await preps(page)).toHaveLength(1);
});

test('被拒的原因随票走：票后来变了，或者关掉面板，就不再显示；没收到结果的话只有一个句号', async ({ page }) => {
  let cards = queueCards();
  const now = (status: string, more = {}) => { cards = queueCards().map(item => item.wi === 'wi_ask' ? { ...item, status, ...more } : item); return broadcast(page); };
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards, failures: [] } }));
  await openWorld(page, queueWorld());
  const card = queueCard(page, 'polyforge#633'), alert = card.getByRole('alert');
  const refuse = async () => {
    await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 409, json: { ok: false, outcome: 'refused', stage: 'before_ready', error: '验收缺 AC2 的命令' } }), { times: 1 });
    const read = page.waitForResponse(item => item.url().endsWith('/api/polyforge/cards'));
    await card.getByRole('button', { name: /^(确认并执行|重试)/ }).click();
    await expect(alert).toHaveText('未开始执行：验收缺 AC2 的命令');
    await read;
  };
  await refuse();
  await pickProject(region(page), 'default', 'sandbox');
  await expect(card).toHaveCount(0);
  await hubTab(region(page), '全部').click();
  await expect(alert).toHaveCount(1);
  await now('draft');
  await expect(alert).toHaveCount(0);
  await now('awaiting_analysis');
  await expect(card.getByRole('button', { name: '确认并执行' })).toBeVisible();
  await expect(alert).toHaveCount(0);
  await refuse();
  await now('start_failed', { reason: '工作空间已停用', retry: 'submit' });
  await expect(card).toContainText('工作空间已停用');
  await expect(alert).toHaveCount(0);
  await refuse();
  await tool(page, '工单队列').click();
  await tool(page, '工单队列').click();
  await expect(card).toBeVisible();
  await expect(alert).toHaveCount(0);
  await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 502, json: { error: '主机没有回应。' } }), { times: 1 });
  await card.getByRole('button', { name: /^重试/ }).click();
  await expect(alert).toContainText('可重试，不会重复执行。');
  await expect(alert).not.toContainText('。。');
});

test('点开卡片：排队中的弹浮框，别的到工单详情；指向等你确认票的提问在在跑的工作流单独一行，点开到工单页', async ({ page }) => {
  const row = { id: 'wi_ask', slug: 'polyforge#633', project: 'polyforge', profile: 'default', status: 'needs_owner', goal: '清理跟进台账', bundle_name: 'develop', updatedAt: '2026-12-23T10:00:00Z' };
  await page.route('**/api/polyforge/work-items**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/work-items')
    ? { pairs: [{ profile: 'default', project: 'polyforge' }], items: [row] } : { item: { ...row, content: '# 清理跟进台账' } } }));
  const asked = { id: 'q1', at: '2026-12-23T10:01:00Z', slug: 'polyforge#633', title: '台账要不要留？', options: [] };
  const state = queueWorld();
  await openWorld(page, { ...state, rows: state.rows.map(item => item.project === 'polyforge' ? { ...item, pending: [asked] } : item) });
  await toRunning(page);
  const detail = page.getByRole('region', { name: '工单详情', exact: true });
  await pane(page).getByRole('region', { name: '卡住了，等你' }).getByRole('button', { name: /台账要不要留/ }).click();
  await expect(detail).toContainText('#633 清理跟进台账');
  await detail.getByRole('button', { name: '关闭详情' }).click();
  await toQueue(page);
  const line = region(page).getByRole('button', { name: /^polyforge#611/ });
  await line.click();
  const flyout = page.getByRole('dialog', { name: '运行详情 polyforge#611' });
  await expect(flyout).toContainText('前置票还没完成：polyforge#610');
  await expect(line).toHaveAttribute('aria-expanded', 'true');
  await toRunning(page);
  await expect(flyout).toHaveCount(0);
  await toQueue(page);
  await region(page).getByRole('button', { name: /^polyforge#633/ }).click();
  await expect(detail).toContainText('#633 清理跟进台账');
});

test('两个面板各开各的：读取不换面板；按票号打开先切到它的面板', async ({ page }) => {
  const rows = [['wi_line', 'polyforge#611'], ['wi_a', 'polyforge#500']].map(([id, slug]) => ({ id, slug, project: 'polyforge', profile: 'default',
    status: 'running', goal: slug, bundle_name: 'develop', updatedAt: '2026-12-23T10:00:00Z' }));
  await page.route('**/api/polyforge/work-items**', route => { const id = new URL(route.request().url()).pathname.split('/').at(-1);
    return route.fulfill({ json: id === 'work-items' ? { pairs: [{ profile: 'default', project: 'polyforge' }], items: rows }
      : { item: { ...rows.find(item => item.id === id), content: '# 票' } } }); });
  const stuck = world({ wi: 'wi_a', waiting: true }).cards, running = world({ wi: 'wi_a' }).cards;
  let cards: unknown[] = [...stuck, ...queueCards()];
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards, failures: [] } }));
  await openWorld(page, { ...world({ wi: 'wi_a', waiting: true }), rows: queueWorld().rows });
  const on = (name: '运行中的工作流' | '工单队列') => expect(panelTitle(page, name)).toBeVisible();
  await on('运行中的工作流');
  cards = [...running, ...queueCards()];
  await broadcast(page);
  await expect(pane(page).getByRole('region', { name: '运行中' })).toBeVisible();
  await on('运行中的工作流');
  await toQueue(page);
  cards = [...stuck, ...queueCards()];
  await broadcast(page);
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('1');
  await on('工单队列');
  await pickProject(region(page), 'default', 'sandbox');
  await page.getByRole('button', { name: '工单入口', exact: true }).click();
  const open = async (name: RegExp) => {
    await page.getByRole('region', { name: '工单列表', exact: true }).getByRole('button', { name }).click();
    await page.getByRole('button', { name: '打开运行工单' }).click();
  };
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /Pi 历史/ }).click();
  await on('工单队列');
  await page.getByRole('button', { name: '工单入口', exact: true }).click();
  await open(/#500/);
  await on('运行中的工作流');
  await expect(cardOf(page, 'polyforge#500')).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: '工单入口', exact: true }).click();
  await open(/#611/);
  await on('工单队列');
  await expect(region(page).getByRole('button', { name: /^polyforge#611/ })).toBeInViewport();
  const flyout = page.getByRole('dialog', { name: '运行详情 polyforge#611' });
  await expect(flyout).toBeVisible();
  cards = [...running, { ...queueCards()[1], status: 'running', group: 'running', reason: undefined }];
  await broadcast(page);
  await expect(flyout).toHaveCount(0);
  await page.getByRole('button', { name: '工单入口', exact: true }).click();
  await open(/#611/);
  await expect(conversation(page).getByRole('heading', { name: '编码成检查：集成时的标题要带票号' })).toBeVisible();
});

test('面板停在队列时来了卡住的票：没碰过对话的，切到在跑的工作流就看到它；选过的不变', async ({ page }) => {
  const state = world(alpha, gamma);
  let cards: unknown[] = [state.cards[0], ...queueCards()];
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards, failures: [] } }));
  await openWorld(page, state);
  await toQueue(page);
  await expect(panelTitle(page, '工单队列')).toBeVisible();
  cards = [...state.cards, ...queueCards()];
  await broadcast(page);
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveText('1');
  await toRunning(page);
  await expect(conversation(page).getByRole('heading', { name: '安装说明分页' })).toBeVisible();
  await cardOf(page, 'polyforge#500').click();
  await toQueue(page);
  await toRunning(page);
  await expect(conversation(page).getByRole('heading', { name: '登录页修复' })).toBeVisible();
});

test('切到队列再切回来：票对话里打了一半的字、光标和读到的位置都不变；票退回草稿后对话不再是它', async ({ page }) => {
  await longHistory(page, 'butler-wi_a');
  const state = world(alpha, beta);
  let cards: unknown[] = [...state.cards, ...queueCards()];
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards, failures: [] } }));
  await openWorld(page, state);
  await toRunning(page);
  await cardOf(page, 'polyforge#500').click();
  await composer(page).fill('打了一半');
  const row = thread(page).getByText('第 21 条记录', { exact: true });
  await row.evaluate(node => node.scrollIntoView({ block: 'center' }));
  await composer(page).evaluate((box: HTMLTextAreaElement) => { box.focus(); box.setSelectionRange(2, 2); box.dataset.same = 'yes'; });
  await page.evaluate(() => new Promise(requestAnimationFrame));
  const top = (await row.boundingBox())!.y;
  await toQueue(page);
  await expect(conversation(page)).toHaveCount(0);
  await expect(composer(page)).toHaveCount(0);
  await broadcast(page);
  await toRunning(page);
  await expect(composer(page)).toHaveValue('打了一半');
  expect(await composer(page).evaluate((box: HTMLTextAreaElement) => [box.selectionStart, box.selectionEnd, box.dataset.same])).toEqual([2, 2, 'yes']);
  expect(Math.abs((await row.boundingBox())!.y - top)).toBeLessThanOrEqual(1);
  cards = [{ ...state.cards[0], status: 'draft', group: 'queue' }, state.cards[1]];
  await broadcast(page);
  await expect(conversation(page).getByRole('heading', { name: '备份提醒' })).toBeVisible();
});

test('a host whose butlers\' questions cannot be read says so in the panel and counts nothing', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', { data: { butler: { refuse: '管家服务未启动。', cards: [], analyses: [] } } })).ok()).toBe(true);
  await signIn(page);
  if (await tool(page).getAttribute('aria-expanded') !== 'true') await tool(page).click();
  await expect(pane(page).getByRole('alert').filter({ hasText: '无法读取启动智能体的提问：管家服务未启动。' })).toBeVisible();
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveCount(0);
});

test('顶栏的数字与面板一致：红数是「卡住了，等你」的行数加队列里等你核对、等你确认和没跑起来的，蓝数只数运行中', async ({ page }) => {
  const at = '2026-12-08T10:10:00Z';
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: [
    { key: 'wi:default:wi_wait', wi: 'wi_wait', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#475', goal: '等你回答的票', status: 'awaiting_answer', group: 'waiting' },
    { key: 'wi:default:wi_run', wi: 'wi_run', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      slug: 'polyforge#473', goal: '运行中的票', status: 'running', group: 'running' },
    ...queueCards(),
  ], failures: [] } }));
  const butler = { rows: [
    { cell: 'default', project: 'polyforge', pending: [
      { id: 'q1', at, slug: 'polyforge#475', title: '这张票的问题', options: [] },
      { id: 'q2', at, slug: 'polyforge#470', title: '退回草稿的票的提问', options: [] },
    ] },
    { cell: 'default', project: 'sandbox', pending: [] },
  ], cards: [], analyses: [] };
  await openPane(page, butler);
  await expect(tool(page).locator('.shell-tool-count')).toHaveText('1');
  await expect(tool(page)).toHaveAccessibleDescription('1 个运行中，2 件卡住了，等你');
  await expect(tool(page, '工单队列')).toHaveAccessibleDescription('4 张等你核对、等你确认或启动失败');
  for (const [name, count] of [['运行中的工作流', '2'], ['工单队列', '4']] as const) await expect(tool(page, name).locator('.shell-tool-attention-count')).toHaveText(count);
  await expect(panelTitle(page, '运行中的工作流').locator('.side-tab-asks')).toHaveText('2');
  const waiting = pane(page).getByRole('region', { name: '卡住了，等你' });
  await expect(waiting.getByRole('heading')).toHaveText('卡住了，等你（2）');
  await expect(waiting.locator('.run-card')).toHaveCount(2);
  await expect(waiting.getByRole('button', { name: '启动智能体提问 这张票的问题' })).toHaveCount(0);
  await expect(waiting.getByText('这张票的问题')).toBeVisible();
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
        slug: 'polyforge#480', goal: '等你确认', status: 'awaiting_analysis', group: 'queue' }
      : { key: 'wi:default:wi_ana', wi: 'wi_ana', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
        slug: 'polyforge#480', goal: '等你确认', status: 'running', group: 'running' }], failures: [] } });
  });
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await signIn(page);
  if (await tool(page).getAttribute('aria-expanded') === 'true') await tool(page).click();
  await expect(page.getByRole('complementary', { name: '运行中的工作流', exact: true })).toBeHidden();
  await expect(tool(page, '工单队列').locator('.shell-tool-attention-count')).toHaveText('1');
  await expect(tool(page).locator('.shell-tool-count')).toHaveCount(0);
  const initial = reads;
  phase = 'running';
  await page.clock.fastForward(59_000);
  expect(reads).toBe(initial);
  await page.clock.fastForward(1_000);
  await expect.poll(() => reads).toBe(initial + 1);
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveCount(0);
  await expect(tool(page).locator('.shell-tool-count')).toHaveText('1');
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
  await expect(tool(page, '工单队列').locator('.shell-tool-attention-count')).toHaveText('1');
});


test('别的主机停下的票写明主机、时间、原因原文和接下来怎么说，没记原因的也写明；可打开工单', async ({ page }) => {
  const stoppedAt = new Date(new Date().getFullYear(), 11, 5, 14, 20).toISOString();
  const note = 'workflow blocked: step build failed; blocked reason: step failed 3 times\nsee /var/log/polyforge/a-very-long-path-that-has-to-wrap-inside-the-panel/build.log';
  const parked = { profile: 'default', workspace: '/fixture/work', project: 'polyforge', status: 'parked', group: 'waiting' };
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: [
    { ...parked, key: 'wi:default:wi_far9', wi: 'wi_far9', slug: 'polyforge#491', goal: '别处搁置的票' },
    { ...parked, key: 'wi:default:wi_far8', wi: 'wi_far8', slug: 'polyforge#492', goal: '没记原因的票' },
  ], failures: [] } }));
  await page.route('**/api/polyforge/runs/wi_far*', route => route.fulfill({ status: 404, json: { error: 'Run not open: wi_far' } }));
  const reads: string[] = [];
  await page.route('**/api/polyforge/work-items/wi_far*', route => {
    const { pathname, search } = new URL(route.request().url());
    reads.push(pathname + search);
    const { slug, stopped } = pathname.endsWith('wi_far9') ? { slug: 'polyforge#491', stopped: { at: stoppedAt, machine: 'build-host-2', note } }
      : { slug: 'polyforge#492', stopped: { at: stoppedAt } };
    return route.fulfill({ json: { item: { id: pathname.split('/').at(-1), slug, project: 'polyforge', profile: 'default', status: 'parked', stopped } } });
  });
  const butler = { rows: [{ cell: 'default', project: 'polyforge', pending: [] }], cards: [], analyses: [] };
  await openPane(page, butler, 2);
  await cardOf(page, 'polyforge#491').click();
  const detail = conversation(page);
  await expect(detail.getByText('这张工单 12-05 14:20 在主机 build-host-2 上停下，此主机没有它的执行步骤。', { exact: true })).toBeVisible();
  await expect(detail.getByText('停下的原因（原文）：', { exact: true })).toBeVisible();
  const reason = detail.locator('.run-stopped-note');
  expect(await reason.innerText()).toBe(note);
  expect(await reason.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0);
  await expect(detail.getByText('要继续执行，在会话里说「继续 polyforge#491」，由此主机接手；如果已完成，说「把 polyforge#491 关成完成」，等待它的工单会继续执行；如果不做了，说「取消 polyforge#491」。', { exact: true })).toBeVisible();
  await expect(detail.getByRole('button', { name: '打开工单' })).toBeVisible();
  await themes(page, 'stopped-elsewhere');
  await cardOf(page, 'polyforge#492').click();
  await expect(detail.getByText('这张工单 12-05 14:20 停下，此主机没有它的执行步骤。', { exact: true })).toBeVisible();
  await expect(detail.getByText('没有记下原因。', { exact: true })).toBeVisible();
  await expect(detail.getByText(/停下的原因/)).toHaveCount(0);
  await expect(detail.getByText(/「继续 polyforge#492」/)).toBeVisible();
  await themes(page, 'stopped-elsewhere-no-reason');
  expect([...new Set(reads)]).toEqual(['/api/polyforge/work-items/wi_far9?profile=default', '/api/polyforge/work-items/wi_far8?profile=default']);
});

test('the attention count sits at the top right of the 在跑的工作流 button, the running count at the bottom right', async ({ page }) => {
  await expectCountCorners(page);
});

test('the running count shows its title under the pointer and covers no part of the menu beside it', async ({ page }) => {
  await openWorld(page, world({ wi: 'wi_a' }));
  await tool(page).locator('.shell-tool-count').hover({ trial: true });
  const count = (await tool(page).locator('.shell-tool-count').boundingBox())!, menu = (await conversation(page).locator('summary[aria-label=更多操作]').boundingBox())!;
  expect(count.y + count.height <= menu.y || count.x + count.width <= menu.x).toBe(true);
});

const alpha: Ticket = { wi: 'wi_a', slug: 'polyforge#500', goal: '登录页修复' };
const beta: Ticket = { wi: 'wi_b', slug: 'sandbox#600', goal: '备份提醒' };
const gamma: Ticket = { wi: 'wi_c', slug: 'docs#700', goal: '安装说明分页', waiting: true };

test('打了一半的字、光标、输入法和读到的位置：「卡住了，等你」一组出现再消失都不变；停在最底下的继续停在最底下', async ({ page }) => {
  await longHistory(page, 'butler-wi_a');
  const state = world(alpha, beta, gamma);
  let cards = state.cards.slice(0, 2);
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards, failures: [] } }));
  await openWorld(page, state);
  const waiting = pane(page).getByRole('region', { name: '卡住了，等你' });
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
  const input = await page.context().newCDPSession(page);
  await input.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
  await composer(page).evaluate(box => box.addEventListener('compositionend', () => { (box as HTMLElement).dataset.ended = 'yes'; }));
  await show(3);
  await show(2);
  await kept('打了ni一半', 4);
  expect(await composer(page).evaluate(box => (box as HTMLElement).dataset.ended)).toBeUndefined();
  await input.send('Input.insertText', { text: '你' });
  await expect(composer(page)).toHaveValue('打了你一半');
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
  await page.route('**/api/agent/butler-wi_a', route => route.request().postDataJSON()?.type === 'prompt'
    ? route.fulfill({ status: 409, json: { accepted: false, error: '会话正在切换，暂不受理普通输入。', reason: 'lifecycle' } }) : route.fallback());
  const typed = await composer(page).inputValue();
  await conversation(page).getByRole('button', { name: /^发送/ }).click();
  await expect(conversation(page)).toContainText('待发送 1 条消息');
  await composer(page).fill('打了一半');
  await conversation(page).locator('input[type=file]').setInputFiles({ name: 'shot.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') });
  await expect(files.getByRole('listitem')).toHaveCount(1);
  await butlerIs(page, state, { generation: 2, sessionId: 'butler-wi_b' });
  await expect(conversation(page)).toContainText(typed);
  await expect(conversation(page)).not.toContainText('待发送 1 条消息');
  await expect(composer(page)).toHaveValue('打了一半');
  await expect(files.getByRole('listitem')).toHaveCount(1);
  await cardOf(page, 'docs#700').click();
  await composer(page).fill('原来的草稿');
  await cardOf(page, 'polyforge#500').click();
  await expect(composer(page)).toHaveValue('打了一半');
  await butlerIs(page, state, { generation: 3, sessionId: 'butler-wi_c' });
  await expect(composer(page)).toHaveValue('原来的草稿');
  await expect(files).toHaveCount(0);
});

test('票管家在跑、还没有会话编号：写正在启动，不报打不开', async ({ page }) => {
  const state = world(alpha);
  await openWorld(page, state);
  await expect(composer(page)).toBeEnabled();
  await butlerIs(page, state, { sessionId: undefined });
  await expect(conversation(page).getByRole('status').filter({ hasText: '启动智能体正在启动…' })).toBeVisible();
  await expect(conversation(page).getByRole('alert')).toHaveCount(0);
  await butlerIs(page, state, {});
  await expect(composer(page)).toBeEnabled();
});

test('a ticket butler is made public to teammates, and private again, in the menu of its conversation', async ({ page }) => {
  const state = world({ wi: 'wi_a', ticket: { public: true } });
  await openWorld(page, state);
  const patches: unknown[] = [];
  page.on('request', request => { if (request.method() === 'PATCH') patches.push([new URL(request.url()).pathname, request.postDataJSON()]); });
  const more = conversation(page).getByLabel('更多操作', { exact: true }).first();
  const toggle = conversation(page).getByRole('menuitemcheckbox', { name: '公开给队友', exact: true });
  for (const shared of [false, true]) {
    await more.click();
    await expect(toggle).toBeChecked({ checked: !shared });
    await toggle.click();
    await expect(toggle).toBeHidden();
    await expect.poll(() => patches.at(-1)).toEqual(['/api/sessions/butler-wi_a', { public: shared }]);
  }
  await more.click();
  await expect(toggle).toBeChecked();
  await themes(page, 'butler-public-menu');
  await more.click();
  const { origin } = new URL(page.url());
  const elsewhere = (shared: boolean) => page.request.patch('/api/sessions/butler-wi_a', { data: { public: shared }, headers: { origin } });
  expect((await elsewhere(false)).ok()).toBe(true);
  await more.click();
  await expect(toggle).not.toBeChecked();
  await more.click();
  expect((await elsewhere(true)).ok()).toBe(true);
  await more.click();
  await expect(toggle).toBeChecked();

  await page.route('**/api/sessions/butler-wi_a', route => route.request().method() === 'PATCH'
    ? route.fulfill({ status: 503, json: { error: '主机暂时写不了。' } }) : route.fallback());
  await toggle.click();
  await expect(conversation(page).getByRole('alert')).toHaveText('无法更改「公开给队友」：主机暂时写不了。');
  await more.click();
  await expect(toggle).toBeChecked();
  await more.click();

  await butlerIs(page, state, { state: 'starting', sessionId: undefined });
  await expect(conversation(page).getByRole('status').filter({ hasText: '启动智能体正在启动…' })).toBeVisible();
  await more.click();
  await expect(toggle).toBeDisabled();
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

test('默认选「卡住了，等你」第一张，没有就选「运行中」第一张；没有票时写一句，有去「票队列」的按钮；空的一组连标题都没有', async ({ page }) => {
  const confirm = { ...world({ wi: 'wi_z', slug: 'polyforge#1' }).cards[0]!, status: 'awaiting_analysis', group: 'queue' };
  await openWorld(page, { ...world(alpha, gamma), cards: [confirm, ...world(alpha, gamma).cards] });
  await expect(conversation(page).getByRole('heading', { name: '安装说明分页' })).toBeVisible();
  await expect(cardOf(page, 'docs#700')).toHaveAttribute('aria-pressed', 'true');
  await expect(cardOf(page, 'polyforge#500')).toHaveAttribute('aria-pressed', 'false');
  await openWorld(page, world(alpha, beta));
  await expect(conversation(page).getByRole('heading', { name: '登录页修复' })).toBeVisible();
  await expect(pane(page).getByText('卡住了，等你')).toHaveCount(0);
  await openWorld(page, { ...world(alpha), cards: [] });
  const body = pane(page).getByRole('region', { name: '运行卡片' });
  await expect(body.getByText('暂无运行中的工作流')).toBeVisible();
  await themes(page, 'desktop-empty');
  await body.getByRole('button', { name: '去「工单队列」' }).click();
  await expect(panelTitle(page, '工单队列')).toBeVisible();
  await expect(region(page)).toHaveText('暂无待执行的工单');
  await themes(page, 'desktop-2-empty');
});

test('设置读不了的项目：两个页签都有它的标签和原因，没有票时也有；有不认识的项时能打开它的设置页', async ({ page }, info) => {
  const queued = queueWorld().cards.filter(card => card.project === 'sandbox');
  const state = { ...world({ wi: 'wi_s', slug: 'sandbox#88' }) };
  const rows = [...state.rows, { cell: 'default', project: 'docs', pending: [], unread: { reason: '项目设置读不出来：Unexpected end of JSON input（/fixture/config/projects/default/docs.json）' } },
    { cell: 'default', project: 'polyforge', pending: [], unread: { reason: 'Invalid', unknown: ['butler.project', 'old'], file: '/fixture/config/projects/default/polyforge.json' } }];
  const hub = [{ id: 'default', name: 'default', state: 'serving', server: 'https://hub.example.test/', limit: 0, effectiveLimit: 8, workspaces: [] }];
  const unknown = 'polyforge：项目设置里有不认识的项 butler.project、old。修复前此项目的工单不会执行。文件：/fixture/config/projects/default/polyforge.json';
  const down = 'docs：项目设置读不出来：Unexpected end of JSON input（/fixture/config/projects/default/docs.json）。修复前此项目的工单不会执行。';
  await page.setViewportSize({ width: 1280, height: 900 });
  await openWorld(page, { ...state, rows, cards: [...state.cards, ...queued] }, hub);
  for (const [name, count] of [['运行卡片', 1], ['队列卡片', queued.length]] as const) {
    await (name === '队列卡片' ? toQueue(page) : toRunning(page));
    const cards = pane(page).getByRole('region', { name });
    await expect(filterOf(cards).getByRole('button')).toHaveText([`全部 ${count}`, `default ${count}`]);
    await hubTab(cards, 'default').click();
    await expect(filterOf(cards).locator('label')).toHaveText([`全部项目${count}`, 'docs0', 'polyforge0', `sandbox${count}`]);
    await page.keyboard.press('Escape');
    await expect(cards.getByRole('status').filter({ hasText: down })).toHaveText(down);
    await expect(cards.getByRole('status').filter({ hasText: down }).getByRole('button')).toHaveCount(0);
    await expect(cards.getByRole('status').filter({ hasText: unknown })).toBeVisible();
    await shot(page, info, `unread-${name === '运行卡片' ? 'run' : 'queue'}-1280`);
    await pickProject(cards, 'default', 'sandbox');
    await expect(cards.locator('.run-unread')).toHaveCount(0);
    await hubTab(cards, '全部').click();
  }
  await openWorld(page, { ...state, rows, cards: [] }, hub);
  const cards = pane(page).getByRole('region', { name: '运行卡片' });
  await expect(filterOf(cards).getByRole('button')).toHaveText(['全部 0', 'default 0']);
  await cards.getByRole('status').filter({ hasText: unknown }).getByRole('button', { name: '打开项目设置', exact: true }).click();
  await expect(page.getByRole('dialog', { name: '设置', exact: true }).getByRole('heading', { name: 'polyforge', exact: true })).toBeVisible();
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
  await composer(page).fill('打了一半');
  reply = { cards: [state.cards[0], state.cards[2]], failures: [{ profile: 'default', project: 'sandbox', reason: '读不到' }] };
  await broadcast(page);
  await expect(cardOf(page, 'sandbox#600')).toHaveCount(0);
  await expect(composer(page)).toBeFocused();
  await expect(composer(page)).toHaveValue('打了一半');
  reply = { cards: [state.cards[0], state.cards[2]], failures: [] };
  await broadcast(page);
  await expect(heading('安装说明分页')).toBeVisible();
  await pickProject(runCards(page), 'default', 'sandbox');
  await expect(pane(page).getByText('sandbox 暂无运行中的工作流')).toBeVisible();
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
  await expect(pane(page)).toBeHidden();
  await tool(page).click();
  await stepCell(page, '构建').click();
  const box = (await stepFlyout(page).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(12);
  expect(box.width).toBeGreaterThanOrEqual(300);
  expect(box.x + box.width).toBeLessThanOrEqual(720 - 12);
});

test('「确认并开跑」成功后焦点在这张卡片的标题上', async ({ page }) => {
  await openWorld(page, queueWorld());
  const card = queueCard(page, 'polyforge#633');
  await card.getByRole('button', { name: '确认并执行' }).press('Enter');
  await expect(card).toContainText('正在启动');
  await expect(card.getByRole('button', { name: /^polyforge#633/ })).toBeFocused();
});

test('开跑被拒而票已不在队列里：提示写票号和原因', async ({ page }) => {
  await openWorld(page, queueWorld());
  await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 409,
    json: { ok: false, outcome: 'refused', stage: 'before_ready', error: '这张票已经取消' } }), { times: 1 });
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: queueCards().filter(item => item.wi !== 'wi_ready'), failures: [] } }));
  await queueCard(page, 'polyforge#612').getByRole('button', { name: '执行 polyforge#612' }).click();
  await expect(page.getByText('polyforge#612 未开始执行：这张票已经取消', { exact: true })).toBeVisible();
  await expect(queueCard(page, 'polyforge#612')).toHaveCount(0);
});

test('等结果时焦点移到了别处：成功后不抢回来', async ({ page }) => {
  await openWorld(page, queueWorld());
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/polyforge/prep', async route => { await gate; await route.continue(); });
  await queueCard(page, 'polyforge#633').getByRole('button', { name: '确认并执行' }).press('Enter');
  const other = queueCard(page, 'polyforge#560').getByRole('button', { name: /^polyforge#560/ });
  await other.focus();
  release();
  await expect(queueCard(page, 'polyforge#633')).toContainText('正在启动');
  await expect(other).toBeFocused();
});

test('开跑被拒而票已经在跑：不说「没有开跑」', async ({ page }) => {
  await openWorld(page, queueWorld());
  await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 409, json: { ok: false, outcome: 'refused', stage: 'before_ready', error: 'wi_ready is running, not ready' } }));
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { failures: [], cards: queueCards().map(item => item.wi === 'wi_ready' ? { ...item, status: 'running', group: 'running' } : item) } }));
  await queueCard(page, 'polyforge#612').getByRole('button', { name: '执行 polyforge#612' }).click();
  await expect(queueCard(page, 'polyforge#612')).toHaveCount(0);
  await expect(tool(page).locator('.shell-tool-count')).toHaveText('1');
  expect(await page.getByText('未开始执行').waitFor({ timeout: 1500 }).then(() => true, () => false)).toBe(false);
});

test('票管家在没看着时换代：再点开那张票，没发出的字搬到新会话', async ({ page }) => {
  const state = world(alpha, beta, gamma);
  await openWorld(page, state);
  await cardOf(page, 'polyforge#500').click();
  await composer(page).fill('打了一半');
  await cardOf(page, 'docs#700').click();
  await expect(composer(page)).toBeEnabled();
  await expect(composer(page)).toHaveValue('');
  await butlerIs(page, state, { generation: 2, sessionId: 'butler-wi_b' });
  await cardOf(page, 'polyforge#500').click();
  await expect(composer(page)).toHaveValue('打了一半');
  await tool(page).click();
  await expect(pane(page)).toBeHidden();
  await butlerIs(page, state, { generation: 3, sessionId: 'butler-wi_a-3' });
  await tool(page).click();
  await cardOf(page, 'polyforge#500').click();
  await expect(composer(page)).toHaveValue('打了一半');
  await cardOf(page, 'docs#700').click();
  await expect(composer(page)).toBeEnabled();
  await expect(composer(page)).toHaveValue('');
});

test('面板的步骤条: 审单元时构建在跑、审查醒着，醒着的不转圈，点开是它的会话，停下后写等下一块', async ({ page }) => {
  const building = [{ kind: 'step.started', step: 'build', session: 'step-build', model: 'claude:claude-opus-5-5:high' }];
  const woken = (step: string, session: string, live: boolean) => ({ [step]: { session, live, model: 'pi:zai/glm-5.3:medium' } });
  let run = wokenRun('wi_a', building, woken('review', 'step-review', true));
  await page.route('**/api/polyforge/runs/wi_a?*', route => route.fulfill({ json: run }));
  await openWorld(page, world({ wi: 'wi_a' }));
  await cardOf(page, 'polyforge#500').click();
  const build = stepCell(page, '构建'), review = stepCell(page, '审查'), sync = stepCell(page, '同步'), box = stepFlyout(page);
  await expect(build).toHaveAttribute('data-state', 'running');
  await expect(review).toHaveAttribute('data-state', 'awake');
  await expect(review.locator('.run-step-dot')).toHaveCSS('animation-name', 'none');
  await expect(review.locator('small')).toHaveText('在审单元');
  await expect(review).toHaveAccessibleName('审查，在审单元，看这一步的会话');
  await themes(page, 'panel-1-both');
  await review.click();
  await expect(box).toHaveAccessibleName('审查');
  await expect(box.locator('.step-flyout-state')).toHaveText('在审单元');
  await expect(box.locator('.step-flyout-model')).toContainText('本轮 GLM 5.3');
  await expect(box.locator('header')).not.toContainText('第 1 轮');
  const session = box.getByRole('region', { name: '步骤记录', exact: true });
  await expect(session).toContainText('正在写 syncFactory 的测试。');
  await themes(page, 'panel-2-flyout');

  run = wokenRun('wi_a', building, woken('review', 'step-review', false));
  await broadcast(page);
  await expect(review.locator('small')).toHaveText('等下一块');
  await expect(review).toHaveAttribute('data-state', 'pending');
  await expect(build).toHaveAttribute('data-state', 'running');
  await review.click();
  await expect(box).toHaveCount(0);
  await themes(page, 'panel-3-next');
  await review.click();
  await expect(session).toContainText('正在写 syncFactory 的测试。');

  run = wokenRun('wi_a', building, woken('sync', 'step-review-1', true));
  await broadcast(page);
  await expect(sync.locator('small')).toHaveText('醒着');
  await sync.click();
  await expect(session).toContainText('上一轮审查提出了 3 个阻断问题。');
  await expect(box).not.toContainText('由程序执行');
  run = wokenRun('wi_a', [...building, { kind: 'step.handed_off', session: 'step-build' }, { kind: 'decision', action: 'next', target: 'sync', why: '同步' },
    { kind: 'tool.started', tool: 'sync', step: 'sync' }, { kind: 'tool.done', tool: 'sync', result: { repos: [{ name: 'polyforge', status: 'ff' }] } }], woken('sync', 'step-review-1', false));
  await broadcast(page);
  await expect(sync).toHaveAttribute('data-state', 'done');
  await expect(box).toContainText('不用模型，由程序执行');
  await expect(box).toContainText('已是最新，没有冲突。');
});

test('任务详情断网时打开，恢复后自己接着读；主机拒绝的照旧写原因', async ({ page }) => {
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: [
    { key: 'task:default:task_1', taskId: 'task_1', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
      goal: '清理旧日志', status: 'running', group: 'running' },
  ], failures: [] } }));
  await page.route('**/api/polyforge/tasks/task_1?*', route => route.fulfill({ json: { task: { id: 'task_1', project: 'polyforge', profile: 'default',
    status: 'done', goal: '清理旧日志', content: '删掉了 12 个旧日志。' } } }));
  await openPane(page, { rows: [], cards: [], analyses: [] }, 0);
  const card = pane(page).locator('.run-card'), report = page.getByRole('region', { name: '报告摘要', exact: true });
  const link = await outage(page, url => url.pathname === '/api/polyforge/tasks/task_1');
  await link.during(() => card.click());
  await expect(report.getByRole('status')).toHaveText('正在读取任务详情…');
  await expect(report.getByRole('alert')).toHaveCount(0);
  link.restore();
  await expect(report).toContainText('删掉了 12 个旧日志。', { timeout: 20_000 });

  await card.click();
  await expect(report).toHaveCount(0);
  await page.route('**/api/polyforge/tasks/task_1?*', route => route.fulfill({ status: 404, json: { error: '没有这个任务。' } }));
  await card.click();
  await expect(report.getByRole('alert')).toHaveText('无法读取任务详情：没有这个任务。');
});

test('工作流为主的卡片和对话标题：有票、不用票、准备中、卡住、失败各自排好，读屏也是工作流在前', async ({ page }) => {
  const customHeader = { format: 1, lane: '周报巡检', summary: '收集本周动态并写周报', steps: [
    { id: 'collect', run: 'session' }, { id: 'draft', run: 'session' }, { id: 'check', run: 'session' },
  ] };
  const state = world(
    { wi: 'wi_dev', slug: 'polyforge#501', goal: '卡片改成以工作流为主',
      card: { workflow: 'develop', workflowVersion: '20270101.1', step: 'review', stepIndex: 2, stepCount: 6, opener: 'agent-1', openerName: '巡检助手' } },
    { wi: 'wi_prep', slug: 'polyforge#502', goal: '刚认领还没进第一步',
      card: { workflow: 'integrate', workflowVersion: '20270101.1', step: undefined, stepIndex: undefined, stepCount: 6 } },
    { wi: 'wi_ctor', slug: 'polyforge#505', goal: '同名自定义工作流原样显示',
      card: { workflow: 'constructor', workflowVersion: '20270101.1', step: 'build', stepIndex: 1, stepCount: 2 } },
    { wi: 'wi_stuck', slug: 'polyforge#503', goal: '构建超时卡住等你', waiting: true,
      card: { workflow: 'develop', workflowVersion: '20270101.1', reason: '返工次数已用完：集成测试连续两次失败' } },
    { wi: 'wi_fail', slug: 'polyforge#504', goal: '收尾推送被拒绝',
      card: { workflow: 'develop', workflowVersion: '20270101.1', status: 'wrapping', group: 'running', reason: '推送失败：远端分支已更新' } },
  );
  await openWorld(page, {
    ...state,
    open: [{
      wi: 'run_9', workflow: '周报巡检', title: '整理第 1 周发布记录', state: 'running', header: customHeader,
      changes: [{ kind: 'step.started', session: 'step-collect', step: 'collect' }],
      more: { workflowVersion: '20270101.3', opener: 'auto-1', openerName: '定时巡检' },
    }],
  });

  const stuck = cardOf(page, 'polyforge#503');
  await expect(stuck.locator('.run-card-name')).toHaveText('开发');
  await expect(stuck.locator('.run-card-reason')).toHaveText('返工次数已用完：集成测试连续两次失败');
  await expect(stuck.locator('.run-card-sub')).toHaveText('polyforge#503 构建超时卡住等你');
  await expect(stuck).toHaveAccessibleName('开发，等你答复，返工次数已用完：集成测试连续两次失败，polyforge#503 构建超时卡住等你');

  const dev = cardOf(page, 'polyforge#501');
  await expect(dev.locator('.run-card-name')).toHaveText('开发');
  await expect(dev.locator('.run-card-progress small')).toHaveText('第 2 / 6 步 · 审查');
  await expect(dev.locator('.run-card-bar > i')).toBeVisible();
  await expect(dev.locator('.run-card-sub')).toHaveText('polyforge#501 卡片改成以工作流为主 · 巡检助手');
  await expect(dev).toHaveAccessibleName('开发，运行中，第 2 / 6 步 · 审查，polyforge#501 卡片改成以工作流为主 · 巡检助手');

  const prep = cardOf(page, 'polyforge#502');
  await expect(prep.locator('.run-card-name')).toHaveText('integrate');
  await expect(prep.locator('.run-card-progress small')).toHaveText('准备中');
  await expect(prep.locator('.run-card-bar')).toHaveCount(0);
  await expect(prep.locator('.run-card-sub')).toHaveText('polyforge#502 刚认领还没进第一步');

  const ctor = cardOf(page, 'polyforge#505');
  await expect(ctor.locator('.run-card-name')).toHaveText('constructor');
  await expect(ctor.locator('.run-card-sub')).toHaveText('polyforge#505 同名自定义工作流原样显示');

  const fail = cardOf(page, 'polyforge#504');
  await expect(fail.locator('.run-card-reason')).toHaveText('推送失败：远端分支已更新');

  const standalone = cardOf(page, '周报巡检 · run_9');
  await expect(standalone.locator('.run-card-name')).toHaveText('周报巡检');
  await expect(standalone.locator('.run-card-progress small')).toHaveText('第 1 / 3 步 · 收集');
  await expect(standalone.locator('.run-card-sub')).toHaveText('整理第 1 周发布记录 · 定时巡检');
  await expect(standalone).toHaveAccessibleName('周报巡检，运行中，第 1 / 3 步 · 收集，整理第 1 周发布记录 · 定时巡检');

  await dev.click();
  await expect(conversation(page).locator('.run-conv-workflow')).toHaveText('开发');
  await expect(conversation(page).locator('.run-conv-version')).toHaveText('20270101.1');
  await expect(conversation(page).locator('.run-conv-head h2')).toHaveText('polyforge#501 卡片改成以工作流为主');
  await expect(conversation(page).getByRole('button', { name: '打开工单' })).toBeVisible();

  await standalone.click();
  await expect(conversation(page).locator('.run-conv-workflow')).toHaveText('周报巡检');
  await expect(conversation(page).locator('.run-conv-version')).toHaveText('20270101.3');
  await expect(conversation(page).locator('.run-conv-head h2')).toHaveText('整理第 1 周发布记录');
});

test('队列里绑着已去掉工作流的就绪卡片显示原因和「去会话改」入口，不显示开跑按钮', async ({ page }) => {
  const reason = '这个工作流已经去掉，到会话里换一个';
  await page.route('**/api/polyforge/cards', route => route.fulfill({ json: { cards: [
    { key: 'wi:default:wi_old', wi: 'wi_old', slug: 'polyforge#699', profile: 'default', workspace: '/fixture/work',
      project: 'polyforge', goal: '旧工作流工单', status: 'ready', group: 'queue', reason },
  ], failures: [] } }));
  await openPane(page, { rows: [], cards: [], analyses: [] }, 0);
  await toQueue(page);
  const card = queueCard(page, 'polyforge#699');
  await expect(card).toContainText(reason);
  await expect(card.locator('.desktop-button')).toHaveText(['去会话改']);
  await card.getByRole('button', { name: '去会话改 polyforge#699' }).click();
  await expect(page.getByRole('dialog', { name: '选择会话开聊' })).toContainText('polyforge#699');
});

test('右侧栏步骤图展示条件支路、流水线运行图、状态区分、自动刷新、异常提示、退回轮次与窄栏竖排', async ({ page }) => {
  const lane = { project: 'polyforge', header: dagDevelopHeader };
  const makeRun = (
    wi: string,
    changes: Record<string, unknown>[],
    opts: { step?: string; awaiting?: string; woken?: Record<string, unknown>; pipelines?: unknown[] } = {},
  ) => ({
    hub: 'default',
    project: 'polyforge',
    run: {
      wi,
      step: opts.step ?? 'build',
      round: 1,
      session: opts.step === 'build' ? 'step-build' : undefined,
      lane,
      status: 'active',
      awaiting: opts.awaiting ?? 'session',
    },
    members: { agents: {}, butler: '', woken: opts.woken ?? {} },
    ledger: [{ kind: 'run.opened', lane, settings: {} }, ...changes].map((change, idx) => ({
      seq: idx + 1,
      at: at(idx),
      change,
    })),
    ...(opts.pipelines ? { pipelines: opts.pipelines } : {}),
  });

  const initialUnits = [
    { id: 'u1', label: '单元 1', step: 'review', state: 'running' },
    { id: 'u2', label: '单元 2', step: 'build', state: 'running' },
    { id: 'u3', label: '单元 3', step: 'build', state: 'waiting', waiting_for: ['u1'] },
    { id: 'u4', label: '单元 4', step: 'review', state: 'done', note: '已审过' },
    { id: 'u5', label: '单元 5', step: 'review', state: 'done', note: '已合入' },
    { id: 'u6', label: '单元 6', step: 'review', state: 'failed', note: '没审过' },
  ];
  const updatedUnits = [
    { id: 'u1', label: '单元 1', step: 'review', state: 'done', note: '已合入' },
    { id: 'u2', label: '单元 2', step: 'review', state: 'running' },
  ];
  let livePipe = [{ progress: 'artifacts/build/units.json', steps: ['build', 'review'], status: 'ok', units: initialUnits }];

  const base = world(
    { wi: 'wi_pass', slug: 'polyforge#701', goal: '验证一次通过', card: { step: 'publish', stepIndex: 5, stepCount: 6 } },
    { wi: 'wi_diag', slug: 'polyforge#702', goal: '验证没过走诊断', card: { step: 'diagnose', stepIndex: undefined, stepCount: 6 } },
    { wi: 'wi_pipe', slug: 'polyforge#703', goal: '流水线并行推进', card: { step: 'build', stepIndex: 1, stepCount: 6 } },
    { wi: 'wi_miss', slug: 'polyforge#704', goal: '进度文件缺失', card: { step: 'build', stepIndex: 1, stepCount: 6 } },
    { wi: 'wi_bad', slug: 'polyforge#705', goal: '进度文件损坏', card: { step: 'build', stepIndex: 1, stepCount: 6 } },
    { wi: 'wi_back', slug: 'polyforge#706', goal: '返工与同步回退', card: { step: 'sync', stepIndex: 3, stepCount: 6 } },
  );
  base.runs = {
    wi_pass: makeRun('wi_pass', [
      { kind: 'step.started', step: 'build', session: 's1' },
      { kind: 'step.handed_off', session: 's1' },
      { kind: 'step.started', step: 'review', session: 's2' },
      { kind: 'step.handed_off', session: 's2' },
      { kind: 'tool.started', tool: 'sync', step: 'sync' },
      { kind: 'tool.done', tool: 'sync' },
      { kind: 'tool.started', tool: 'script', step: 'verify' },
      { kind: 'tool.done', tool: 'script' },
      { kind: 'tool.started', tool: 'publish', step: 'publish' },
    ], { step: 'publish', awaiting: 'tool' }),
    wi_diag: makeRun('wi_diag', [
      { kind: 'step.started', step: 'build', session: 's1' },
      { kind: 'step.handed_off', session: 's1' },
      { kind: 'tool.started', tool: 'script', step: 'verify' },
      { kind: 'tool.done', tool: 'script', result: { status: 'fail', exit: 1, text: '红灯', fields: {}, log: 'v.log', output: '' } },
      { kind: 'decision', action: 'next', target: 'diagnose', why: '红灯诊断' },
      { kind: 'step.started', step: 'diagnose', session: 'step-review' },
    ], { step: 'diagnose', awaiting: 'session' }),
    wi_pipe: makeRun('wi_pipe', [
      { kind: 'step.started', step: 'build', session: 'step-build', model: 'claude:claude-opus-5-5:high' },
    ], {
      step: 'build',
      woken: { review: { session: 'step-review', live: true, model: 'pi:zai/glm-5.3:medium' } },
      pipelines: livePipe,
    }),
    wi_miss: makeRun('wi_miss', [{ kind: 'step.started', step: 'build', session: 'step-build' }], {
      step: 'build',
      pipelines: [{ progress: 'artifacts/build/units.json', steps: ['build', 'review'], status: 'missing' }],
    }),
    wi_bad: makeRun('wi_bad', [{ kind: 'step.started', step: 'build', session: 'step-build' }], {
      step: 'build',
      pipelines: [{ progress: 'artifacts/build/units.json', steps: ['build', 'review'], status: 'invalid', error: '进度文件需要 format: 1' }],
    }),
    wi_back: makeRun('wi_back', [
      { kind: 'step.started', step: 'build', session: 's1' },
      { kind: 'step.handed_off', session: 's1' },
      { kind: 'step.started', step: 'review', session: 's2' },
      { kind: 'step.handed_off', session: 's2' },
      { kind: 'decision', action: 'rework', target: 'build', why: '修阻断项' },
      { kind: 'step.started', step: 'build', session: 's3' },
      { kind: 'step.handed_off', session: 's3' },
      { kind: 'tool.started', tool: 'sync', step: 'sync' },
      { kind: 'tool.done', tool: 'sync' },
      { kind: 'tool.started', tool: 'merge', step: 'merge' },
      { kind: 'tool.done', tool: 'merge' },
      { kind: 'decision', action: 'next', target: 'sync', why: 'base-moved' },
    ], { step: 'sync', awaiting: 'butler' }),
  };

  await page.route('**/api/polyforge/runs/wi_pipe?*', route =>
    route.fulfill({ json: { ...base.runs.wi_pipe, pipelines: livePipe } }),
  );
  await openWorld(page, base);

  await expect(cardOf(page, 'polyforge#701')).toContainText('第 5 / 6 步');
  await cardOf(page, 'polyforge#701').click();
  const diagBypass = steps(page).locator('[data-step="diagnose"]');
  await expect(diagBypass).toHaveAttribute('data-untriggered', 'true');
  await expect(diagBypass.locator('small')).toHaveText('没过才走');
  await expect(diagBypass).not.toContainText('跳过');
  await expect(diagBypass).not.toContainText('未开始');

  await cardOf(page, 'polyforge#702').click();
  const diagLit = steps(page).locator('[data-step="diagnose"]');
  await expect(diagLit).toHaveAttribute('data-state', 'running');
  await expect(diagLit).not.toHaveAttribute('data-untriggered', 'true');

  await cardOf(page, 'polyforge#703').click();
  await expect(stepCell(page, '构建')).toHaveAttribute('data-state', 'running');
  await expect(stepCell(page, '审查')).toHaveAttribute('data-state', 'awake');
  const pipeToggle = conversation(page).locator('.run-pipe-toggle');
  await expect(pipeToggle).toContainText('6 个单元');
  await pipeToggle.click();
  const pipeGrid = conversation(page).locator('.wf-pipe-grid');
  await expect(pipeGrid.locator('[data-unit="u1"]')).toContainText('单元 1');
  await expect(pipeGrid.locator('[data-unit="u1"]')).toHaveAttribute('data-step', 'review');
  await expect(pipeGrid.locator('[data-unit="u2"]')).toHaveAttribute('data-step', 'build');
  await expect(pipeGrid.locator('[data-unit="u3"]')).toContainText('等待 单元 1');
  const reviewedBg = await pipeGrid.locator('[data-unit="u4"] .wf-pipe-badge').evaluate(el => getComputedStyle(el).backgroundColor);
  const mergedBg = await pipeGrid.locator('[data-unit="u5"] .wf-pipe-badge').evaluate(el => getComputedStyle(el).backgroundColor);
  const failedBg = await pipeGrid.locator('[data-unit="u6"] .wf-pipe-badge').evaluate(el => getComputedStyle(el).backgroundColor);
  expect(reviewedBg).not.toBe(mergedBg);
  expect(failedBg).not.toBe(mergedBg);
  await expect(pipeGrid.locator('[data-unit="u4"]')).toContainText('已审过');
  await expect(pipeGrid.locator('[data-unit="u5"]')).toContainText('已合入');
  await expect(pipeGrid.locator('[data-unit="u6"]')).toContainText('没审过');

  livePipe = [{ progress: 'artifacts/build/units.json', steps: ['build', 'review'], status: 'ok', units: updatedUnits }];
  await broadcast(page);
  await expect(pipeToggle).toContainText('2 个单元');

  await cardOf(page, 'polyforge#704').click();
  await expect(conversation(page)).toContainText('进度文件缺失（artifacts/build/units.json）');
  await expect(steps(page)).toBeVisible();

  await cardOf(page, 'polyforge#705').click();
  await expect(conversation(page)).toContainText('进度文件读取失败（artifacts/build/units.json）：进度文件需要 format: 1');
  await expect(steps(page)).toBeVisible();

  await cardOf(page, 'polyforge#706').click();
  await expect(stepCell(page, '构建')).toContainText('第 2 轮');
  await expect(stepCell(page, '构建')).toContainText('审查');
  await expect(stepCell(page, '同步')).toContainText('第 2 轮');
  await expect(stepCell(page, '同步')).toContainText('合并');
  const clipInfo = await steps(page).locator('button[data-step]').evaluateAll(els => els.map(el => [
    el.getAttribute('data-step'),
    ...['strong', 'small'].map(tag => {
      const node = el.querySelector(tag)!;
      return node.clientWidth >= node.scrollWidth;
    }),
  ]));
  expect(clipInfo.every(([, a, b]) => a && b)).toBe(true);
  const backGap = await steps(page).evaluate(el => {
    const backs = [...el.querySelectorAll<SVGPathElement>('path.run-dag-back')];
    return backs.filter(p => p.hasAttribute('marker-end')).map(p => {
      const origin = p.getPointAtLength(0);
      return Math.min(...backs.filter(s => !s.hasAttribute('marker-end')).map(s => {
        const end = s.getPointAtLength(s.getTotalLength());
        return Math.hypot(end.x - origin.x, end.y - origin.y);
      }));
    });
  });
  expect(backGap.length).toBeGreaterThan(0);
  expect(backGap.every(d => d < 2)).toBe(true);

  await cardOf(page, 'polyforge#703').click();
  const frameBox = (await steps(page).locator('.run-dag-group').boundingBox())!;
  const summaryBox = (await conversation(page).locator('.run-pipe-toggle').boundingBox())!;
  expect(summaryBox.y).toBeGreaterThanOrEqual(frameBox.y);
  expect(summaryBox.y + summaryBox.height).toBeLessThanOrEqual(frameBox.y + frameBox.height);

  await pane(page).evaluate(el => { (el as HTMLElement).style.width = '380px'; });
  await expect(steps(page)).toHaveAttribute('data-direction', 'TB');
  expect(await steps(page).evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
});

test('流水线运行中仅更新进度文件时每 12 秒自动刷新，关闭右侧栏或切走页签后停止轮询', async ({ page }) => {
  const lane = { project: 'polyforge', header: dagDevelopHeader };
  let units: Record<string, unknown>[] = [{ id: 'u1', label: '单元 1', step: 'build', state: 'running' }];
  let reads = 0;
  const state: Record<string, unknown> & { runs: Record<string, unknown> } = world({
    wi: 'wi_poll',
    slug: 'polyforge#710',
    goal: '自动刷新测试',
    card: { step: 'build', stepIndex: 1, stepCount: 6 },
  });
  const pollRun = {
    hub: 'default',
    project: 'polyforge',
    run: { wi: 'wi_poll', step: 'build', round: 1, session: 'step-build', lane, status: 'active', awaiting: 'session' },
    members: { agents: {}, butler: '', woken: {} },
    ledger: [
      { seq: 1, at: at(0), change: { kind: 'run.opened', lane, settings: {} } },
      { seq: 2, at: at(1), change: { kind: 'step.started', step: 'build', session: 'step-build' } },
    ],
  };
  state.runs = { wi_poll: pollRun };
  await page.clock.install();
  await page.route('**/api/polyforge/runs/wi_poll?*', route => {
    reads++;
    return route.fulfill({
      json: {
        ...pollRun,
        pipelines: [{ progress: 'artifacts/build/units.json', steps: ['build', 'review'], status: 'ok', units }],
      },
    });
  });
  await openWorld(page, state);
  await cardOf(page, 'polyforge#710').click();
  await expect(conversation(page).locator('.run-pipe-toggle')).toContainText('1 个构建进行中');

  units = [{ id: 'u1', label: '单元 1', step: 'review', state: 'done', note: '已合入' }];
  await page.clock.fastForward(12_500);
  await expect(conversation(page).locator('.run-pipe-toggle')).toContainText('1 个已合入');

  await tool(page, '运行中的工作流').click();
  await expect(pane(page)).toBeHidden();
  const afterClose = reads;
  await page.clock.fastForward(30_000);
  expect(reads).toBe(afterClose);
});

test('内置 develop 在中间栏宽 480、499、520 px 下横向不滚动且文字不截断不重叠', async ({ page }) => {
  const lane = { project: 'polyforge', header: dagDevelopHeader };
  const state: Record<string, unknown> & { runs: Record<string, unknown> } = world({
    wi: 'wi_mid',
    slug: 'polyforge#712',
    goal: '中间栏宽不横滚',
    card: { step: 'sync', stepIndex: 3, stepCount: 6 },
  });
  state.runs = {
    wi_mid: {
      hub: 'default',
      project: 'polyforge',
      run: { wi: 'wi_mid', step: 'sync', round: 2, lane, status: 'active', awaiting: 'butler' },
      members: { agents: {}, butler: '', woken: {} },
      ledger: [
        { seq: 1, at: at(0), change: { kind: 'run.opened', lane, settings: {} } },
        { seq: 2, at: at(1), change: { kind: 'step.started', step: 'build', session: 'b1' } },
        { seq: 3, at: at(2), change: { kind: 'step.handed_off', session: 'b1' } },
        { seq: 4, at: at(3), change: { kind: 'step.started', step: 'review', session: 'r1' } },
        { seq: 5, at: at(4), change: { kind: 'step.handed_off', session: 'r1' } },
        { seq: 6, at: at(5), change: { kind: 'decision', action: 'rework', target: 'build', why: '改' } },
        { seq: 7, at: at(6), change: { kind: 'step.started', step: 'build', session: 'b2' } },
        { seq: 8, at: at(7), change: { kind: 'step.handed_off', session: 'b2' } },
        { seq: 9, at: at(8), change: { kind: 'step.started', step: 'review', session: 'r2' } },
        { seq: 10, at: at(9), change: { kind: 'step.handed_off', session: 'r2' } },
        { seq: 11, at: at(10), change: { kind: 'tool.started', tool: 'sync', step: 'sync' } },
        { seq: 12, at: at(11), change: { kind: 'tool.done', tool: 'sync' } },
        { seq: 13, at: at(12), change: { kind: 'tool.started', tool: 'script', step: 'verify' } },
        { seq: 14, at: at(13), change: { kind: 'tool.done', tool: 'script' } },
        { seq: 15, at: at(14), change: { kind: 'tool.started', tool: 'publish', step: 'publish' } },
        { seq: 16, at: at(15), change: { kind: 'tool.done', tool: 'publish' } },
        { seq: 17, at: at(16), change: { kind: 'tool.started', tool: 'merge', step: 'merge' } },
        { seq: 18, at: at(17), change: { kind: 'tool.done', tool: 'merge' } },
        { seq: 19, at: at(18), change: { kind: 'decision', action: 'next', target: 'sync', why: 'base-moved' } },
      ],
      pipelines: [{
        progress: 'artifacts/build/units.json',
        steps: ['build', 'review'],
        status: 'ok',
        units: [
          { id: 'u1', label: '单元 1', step: 'review', state: 'done', note: '已合入' },
          { id: 'u2', label: '单元 2', step: 'review', state: 'done', note: '已审过' },
          { id: 'u3', label: '单元 3', step: 'review', state: 'running' },
          { id: 'u4', label: '单元 4', step: 'build', state: 'running' },
        ],
      }],
    },
  };
  await openWorld(page, state);
  await cardOf(page, 'polyforge#712').click();
  for (const width of [520, 499, 480]) {
    await pane(page).evaluate((el, w) => { (el as HTMLElement).style.width = `${w}px`; }, width);
    await expect(steps(page)).toHaveAttribute('data-direction', 'LR');
    await expect.poll(async () => steps(page).evaluate(el => {
      const buttons = [...el.querySelectorAll('button')];
      const clips: string[] = [];
      const overlaps: string[] = [];
      for (let i = 0; i < buttons.length; i++) {
        const a = buttons[i]!.getBoundingClientRect();
        for (let j = i + 1; j < buttons.length; j++) {
          const b = buttons[j]!.getBoundingClientRect();
          if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) {
            overlaps.push(`${i}-${j}`);
          }
        }
        for (const node of buttons[i]!.querySelectorAll('strong, small, .run-step-dot')) {
          const range = document.createRange();
          range.selectNodeContents(node);
          const box = node.matches('.run-step-dot') ? node.getBoundingClientRect() : range.getBoundingClientRect();
          const dist = Math.min(box.top - a.top, a.bottom - box.bottom, box.left - a.left, a.right - box.right);
          if (dist < -1) clips.push(`${node.textContent ?? ''}:${Math.round(dist)}`);
        }
      }
      return { overflow: el.scrollWidth - el.clientWidth, clips, overlaps };
    }), { message: `width ${width}` }).toEqual({ overflow: 0, clips: [], overlaps: [] });
  }
});

test('已完成或已合入单元保留前置依赖时不写正在等待，真正等待的单元照旧写等待', async ({ page }) => {
  const lane = { project: 'polyforge', header: dagDevelopHeader };
  const state: Record<string, unknown> & { runs: Record<string, unknown> } = world({
    wi: 'wi_deps',
    slug: 'polyforge#713',
    goal: '真实 units.json 保留依赖展示',
    card: { step: 'review', stepIndex: 2, stepCount: 6 },
  });
  state.runs = {
    wi_deps: {
      hub: 'default',
      project: 'polyforge',
      run: { wi: 'wi_deps', step: 'review', round: 1, session: 'r1', lane, status: 'active', awaiting: 'session' },
      members: { agents: {}, butler: '', woken: {} },
      ledger: [
        { seq: 1, at: at(0), change: { kind: 'run.opened', lane, settings: {} } },
        { seq: 2, at: at(1), change: { kind: 'step.started', step: 'build', session: 'b1' } },
        { seq: 3, at: at(2), change: { kind: 'step.handed_off', session: 'b1' } },
        { seq: 4, at: at(3), change: { kind: 'step.started', step: 'review', session: 'r1' } },
      ],
      pipelines: [{
        progress: 'artifacts/build/units.json',
        steps: ['build', 'review'],
        status: 'ok',
        units: [
          { id: 'A', label: '声明协议、校验与主线计步', step: 'review', state: 'done', note: '已合入' },
          { id: 'B1', label: '进度文件读取、内置 develop 与文档技能', step: 'review', state: 'done', note: '已合入', waiting_for: ['A'] },
          { id: 'B2', label: '工作流页结构图 DAG 与运行图组件', step: 'review', state: 'done', note: '已合入', waiting_for: ['A'] },
          { id: 'C', label: '右侧栏步骤图、实时刷新与 README', step: 'review', state: 'done', note: '已合入', waiting_for: ['B1', 'B2'] },
          { id: 'D', label: '收尾补测', step: 'build', state: 'waiting', waiting_for: ['C'] },
        ],
      }],
    },
  };
  await openWorld(page, state);
  await cardOf(page, 'polyforge#713').click();
  await conversation(page).locator('.run-pipe-toggle').click();
  const grid = conversation(page).locator('.wf-pipe-grid');
  await expect(grid.locator('[data-unit="B1"] .wf-pipe-wait')).toHaveText('前置 声明协议、校验与主线计步');
  await expect(grid.locator('[data-unit="B2"] .wf-pipe-wait')).toHaveText('前置 声明协议、校验与主线计步');
  await expect(grid.locator('[data-unit="C"] .wf-pipe-wait')).toHaveText(
    '前置 进度文件读取、内置 develop 与文档技能、工作流页结构图 DAG 与运行图组件',
  );
  await expect(grid.locator('[data-unit="D"] .wf-pipe-wait')).toHaveText('等待 右侧栏步骤图、实时刷新与 README');
});
