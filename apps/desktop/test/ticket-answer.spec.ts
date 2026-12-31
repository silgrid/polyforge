// carries: packages/ui/src/execution/TicketConversation.tsx, packages/ui/src/execution/useAnswers.ts, packages/ui/src/execution/useTicketButler.ts, packages/ui/src/execution/RunTalk.tsx, packages/ui/src/execution/RunView.tsx, packages/ui/src/execution/ButlerAsk.tsx, packages/ui/src/execution/RetryButton.tsx, packages/ui/src/execution/RunFlyout.tsx, packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/LivePanels.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/test/butler-fixture.mjs, apps/desktop/test/run-world.ts
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { button, expectFinger } from './finger-target.ts';
import { ask, at, broadcast, cardOf, change, composer, conversation, longHistory, openPane, pane, shot, stepCell, thread, tool, world as tickets, writes } from './run-world.ts';
import type { Ticket } from './run-world.ts';

const smoke = { id: 'q1', at: at(1), slug: 'wi_a', step: 'build', title: '发布前要跑冒烟测试吗？', body: '我的建议：跑一遍。',
  options: [{ id: 'yes', label: '跑一遍', recommended: true }, { id: 'no', label: '直接发布' }] };
const wording = { id: 'q2', at: at(2), slug: 'wi_a', step: 'build', title: '新按钮叫什么？', options: [] };
const world = (ticket: Omit<Ticket, 'wi'> = {}) => tickets({ wi: 'wi_a', waiting: true, ...ticket });
async function openTicket(page: Page) {
  await cardOf(page, 'polyforge#500').click();
  await expect(conversation(page)).toBeVisible();
  return conversation(page);
}

const answers = (detail: Locator) => detail.getByRole('region', { name: '等你答复', exact: true });
const say = (text: string) => ({ action: 'say', wi: 'wi_a', text, taken: 'answer' });
const question = (item: object & { title: string }) => ({ ...item, text: item.title, hub: 'default', project: 'polyforge', ref: { wi: 'wi_a', step: 'build' }, read: false });

test.use({ viewport: { width: 1280, height: 900 } });
test.describe.configure({ timeout: 60_000 });

test('点选项：问题在输入框正上方，选项的文字发到票管家的会话，只发一次，不走收件箱', async ({ page }) => {
  const prompts = await openPane(page, world({ pending: [smoke] }));
  const detail = await openTicket(page), asked = ask(answers(detail), /冒烟测试/);
  await expect(thread(page).getByRole('article', { name: /冒烟测试/ })).toHaveCount(0);
  const [box, input] = await Promise.all([asked.boundingBox(), composer(page).boundingBox()]);
  expect(box!.y + box!.height).toBeLessThanOrEqual(input!.y);
  await expect(composer(page)).toHaveAttribute('placeholder', '或者直接写你的回答…');
  await shot(page, 'desktop-question');
  await asked.getByRole('button', { name: '按建议：跑一遍' }).click();
  await expect(answers(detail)).toHaveCount(0);
  await expect(composer(page)).toHaveAttribute('placeholder', '和启动智能体说话…');
  await expect(thread(page).getByText('你说：跑一遍')).toBeVisible();
  await expect(detail.getByText('待发送')).toHaveCount(0);
  await expect(pane(page).getByRole('region', { name: '运行中' }).getByRole('button', { name: /^polyforge#500/ })).toBeVisible();
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveCount(0);
  await shot(page, 'desktop-answered');
  expect(prompts).toEqual(['跑一遍']);
  expect(await writes(page)).toEqual([say('跑一遍')]);
});

test('打字也是答复：答的是最新的一条，焦点留在输入框', async ({ page }) => {
  const prompts = await openPane(page, world({ pending: [smoke, wording] }));
  const detail = await openTicket(page);
  await expect(ask(detail, /新按钮叫什么/).getByText('先答下面最新的一条。')).toHaveCount(0);
  await composer(page).fill('叫「重试」');
  await composer(page).press('Enter');
  await expect(ask(detail, /新按钮叫什么/)).toHaveCount(0);
  await expect(composer(page)).toHaveValue('');
  await expect(composer(page)).toBeFocused();
  expect(prompts).toEqual(['叫「重试」']);
  expect(await writes(page)).toEqual([say('叫「重试」')]);
});

test('票没停着时的提问：点选项和打字都是对那一条的答复，不当插话', async ({ page }) => {
  const prompts = await openPane(page, world({ pending: [wording, smoke].map((item, index) => ({ ...item, at: at(index + 1) })), waiting: false }));
  const detail = await openTicket(page);
  await ask(detail, /冒烟测试/).getByRole('button', { name: '按建议：跑一遍' }).click();
  await expect(ask(detail, /冒烟测试/)).toHaveCount(0);
  await expect(composer(page)).toHaveAttribute('placeholder', '或者直接写你的回答…');
  await composer(page).fill('叫「重试」');
  await composer(page).press('Enter');
  await expect(answers(detail)).toHaveCount(0);
  await expect(composer(page)).toHaveValue('');
  await expect(composer(page)).toBeFocused();
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveCount(0);
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'q1', reply: '跑一遍' }, { action: 'ack', id: 'q2', reply: '叫「重试」' }]);
  expect(prompts).toEqual([]);
});

test('票没停着时答复没送到：写明原因，字留在输入框，提问还在', async ({ page }) => {
  await openPane(page, world({ pending: [wording], waiting: false }));
  const detail = await openTicket(page);
  await page.route('**/api/inbox/ack', route => route.fulfill({ status: 503, json: { error: '主机正忙，没有收下' } }));
  await composer(page).fill('叫「重试」');
  await composer(page).press('Enter');
  await expect(detail.getByRole('alert').filter({ hasText: '主机正忙，没有收下' })).toBeVisible();
  await expect(composer(page)).toHaveValue('叫「重试」');
  await expect(ask(detail, /新按钮叫什么/)).toBeVisible();
});

test('两条没答的提问：只有最新的能点选项，早的那条只读，写明先答最新的', async ({ page }) => {
  await openPane(page, world({ pending: [smoke, { ...wording, options: [{ id: 'again', label: '重试' }] }] }));
  const detail = await openTicket(page), old = ask(detail, /冒烟测试/), now = ask(detail, /新按钮叫什么/);
  await expect(now.getByRole('button', { name: '重试' })).toBeEnabled();
  await expect(old.getByText('先答下面最新的一条。')).toBeVisible();
  await expect(old.getByRole('button')).toHaveCount(0);
  await now.getByRole('button', { name: '重试' }).click();
  await expect(now).toHaveCount(0);
  await expect(old).toBeVisible();
});

test('点的时候问题刚换掉：这句不发，写明换了，按钮换成新问题的', async ({ page }) => {
  const prompts = await openPane(page, world({ pending: [smoke] }));
  const detail = await openTicket(page), later = { ...wording, options: [{ id: 'again', label: '重试' }] };
  await expect(ask(detail, /冒烟测试/)).toBeVisible();
  await page.route('**/api/inbox?*', route => route.fulfill({ json: [question(later)] }));
  await ask(detail, /冒烟测试/).getByRole('button', { name: '直接发布' }).click();
  await expect(ask(detail, /新按钮叫什么/).getByRole('button', { name: '重试' })).toBeVisible();
  await expect(ask(detail, /冒烟测试/)).toHaveCount(0);
  expect(prompts).toEqual([]);
});

test('话打到一半来了提问：字、焦点和读到的位置都在，提问写在输入框上方', async ({ page }) => {
  await longHistory(page, 'butler-wi_a');
  const prompts = await openPane(page, world({ waiting: false }));
  const detail = await openTicket(page);
  const row = thread(page).getByText('第 21 条记录', { exact: true });
  await row.evaluate(node => node.scrollIntoView({ block: 'center' }));
  await composer(page).pressSequentially('打了一半');
  let fail = false;
  await page.route('**/api/polyforge/runs/wi_a?*', route => fail ? route.fulfill({ status: 503, json: { error: '读不到' } }) : route.continue());
  await page.route('**/api/inbox?*', route => route.fulfill({ json: [question(smoke)] }));
  const kept = async () => {
    await expect(composer(page)).toHaveValue('打了一半');
    await expect(composer(page)).toBeFocused();
    await expect(row).toBeInViewport();
  };
  await broadcast(page);
  await expect(ask(detail, /冒烟测试/)).toBeInViewport();
  await kept();
  fail = true;
  await broadcast(page);
  await expect(detail.getByRole('alert').filter({ hasText: '读不到' })).toBeVisible();
  await kept();
  fail = false;
  await broadcast(page);
  await expect(detail.getByRole('alert').filter({ hasText: '读不到' })).toHaveCount(0);
  await kept();
  expect([prompts, await writes(page)]).toEqual([[], []]);
});

test('会话还在打开时写明在打开；票等答复时不能「从此处编辑」，答了才能', async ({ page }) => {
  await page.route(/\/api\/sessions\/butler-wi_a(\?|$)/, route => route.fulfill({ json: { sessionId: 'butler-wi_a', context: { entryIds: ['m1', 'm2'], hasMore: false,
    messages: [{ role: 'user', requestId: 'r1', content: [{ type: 'text', text: '先看日志' }] }, { role: 'assistant', content: [{ type: 'text', text: '好。' }] }] } } }));
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/butler?wi=*', async route => { await gate; await route.continue(); });
  await openPane(page, world({ pending: [smoke] }));
  await expect(conversation(page).getByRole('status').filter({ hasText: '正在打开启动智能体的会话…' })).toBeVisible();
  await expect(composer(page)).toHaveCount(0);
  await shot(page, 'desktop-opening');
  release();
  const asked = ask(conversation(page), /冒烟测试/);
  await expect(asked).toBeVisible();
  await expect(composer(page)).toBeEnabled();
  const edit = conversation(page).getByRole('button', { name: /从此处编辑/ });
  await expect(edit).toBeDisabled();
  await expect(edit).toHaveAttribute('title', '会话在等你答复：答复后再从此处编辑。');
  await asked.getByRole('button', { name: '按建议：跑一遍' }).click();
  await expect(asked).toHaveCount(0);
  await expect(edit).toBeEnabled();
});

test('没有选项的提问只有文字；票没停着时有「已读」，点了只标成已读', async ({ page }) => {
  await openPane(page, world({ pending: [wording] }));
  await expect(ask(await openTicket(page), /新按钮叫什么/).locator('button, textarea')).toHaveCount(0);
  const prompts = await openPane(page, world({ pending: [wording], waiting: false }));
  const asked = ask(await openTicket(page), /新按钮叫什么/);
  await asked.getByRole('button', { name: '已读' }).click();
  await expect(asked).toHaveCount(0);
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'q2' }]);
  expect(prompts).toEqual([]);
});

test('提问比面板还高：从它的开头看起，在自己的框里滚，输入框还在', async ({ page }) => {
  await longHistory(page, 'butler-wi_a');
  await openPane(page, world({ pending: [{ ...smoke, body: Array.from({ length: 60 }, (_, line) => `第 ${line} 行`).join('\n') }] }));
  const detail = await openTicket(page);
  await expect(ask(detail, /冒烟测试/).getByRole('heading')).toBeInViewport();
  await expect(composer(page)).toBeInViewport();
  expect((await thread(page).boundingBox())!.height).toBeGreaterThan(30);
  await ask(detail, /冒烟测试/).getByRole('button', { name: '直接发布' }).scrollIntoViewIfNeeded();
  await expect(ask(detail, /冒烟测试/).getByRole('button', { name: '直接发布' })).toBeInViewport();
});

test('票停着但没有提问：说一句就接着跑，之后的话只是说话；又停下时再写明停着等你', async ({ page }) => {
  const prompts = await openPane(page, world());
  const detail = await openTicket(page), stopped = detail.getByText('停着等你。告诉启动智能体怎么做，它就接着跑。');
  await expect(stopped).toBeVisible();
  await expect(composer(page)).toHaveAttribute('placeholder', '说一句就接着跑…');
  await expect(stepCell(page, '构建')).toContainText('等你');
  await shot(page, 'desktop-stopped');
  await composer(page).fill('放行');
  await composer(page).press('Enter');
  await expect(stopped).toHaveCount(0);
  expect(await writes(page)).toEqual([say('放行')]);
  await expect(composer(page)).toHaveAttribute('placeholder', '和启动智能体说话…');
  await composer(page).fill('先别合并');
  await composer(page).press('Enter');
  await expect.poll(() => prompts).toEqual(['放行', '先别合并']);
  expect(await writes(page)).toHaveLength(1);
  await change(page, { wi: 'wi_a', decide: { why: '又停下' } });
  await expect(stopped).toBeVisible();
});

test('多行的提问：第一行是标题，其余照原来的换行是正文', async ({ page }) => {
  await openPane(page, world({ pending: [{ ...smoke, title: '过目一下？\n- 改了什么：按钮\n\n报告：artifacts/verify/report.md' }] }));
  const asked = (await openTicket(page)).getByRole('article', { name: '待你确认：过目一下？', exact: true });
  await expect(asked.getByRole('heading')).toHaveText('过目一下？');
  expect(await asked.locator('.butler-ask-body').evaluate(node => (node as HTMLElement).innerText)).toBe('- 改了什么：按钮\n\n报告：artifacts/verify/report.md\n我的建议：跑一遍。');
});

test('多行的提问没有卡片时：「卡住了，等你」那一行只写第一行，读屏也是', async ({ page }) => {
  await openPane(page, { ...world({ pending: [{ ...smoke, title: '过目一下？\n报告：artifacts/verify/report.md' }] }), cards: [], runs: {} });
  const line = pane(page).getByRole('region', { name: '卡住了，等你' }).getByRole('button', { name: '启动智能体提问 过目一下？', exact: true });
  await expect(line.locator('.run-card-title')).toHaveText('过目一下？');
});

test('很长的链接不把提问撑宽：右栏最窄和加宽时都在对话区里，没有横向滚动', async ({ page }) => {
  const link = `https://example.org/${'a'.repeat(180)}`;
  await openPane(page, world({ pending: [{ ...smoke, title: `看一下 ${link}\n报告在 ${link}`, options: [{ id: 'yes', label: `按这个来 ${link}` }] }] }));
  const asked = ask(await openTicket(page), /看一下/);
  await expect(asked).toBeVisible();
  const handle = page.getByRole('separator', { name: '调整右栏宽度', exact: true });
  const widths: number[] = [];
  for (const key of ['Home', 'End']) {
    await handle.press(key);
    let last = -1;
    await expect.poll(async () => { const was = last; last = (await pane(page).boundingBox())!.width; return last === was; }).toBe(true);
    widths.push(last);
    const fits = () => asked.evaluate(node => {
      const box = node.getBoundingClientRect(), around = node.closest('.run-asks')!, room = around.getBoundingClientRect();
      return { inside: box.left >= room.left && box.right <= room.right, scrolls: around.scrollWidth - around.clientWidth, spills: node.scrollWidth - node.clientWidth };
    });
    await expect.poll(fits).toEqual({ inside: true, scrolls: 0, spills: 0 });
  }
  expect(Math.abs(widths[0]! - widths[1]!)).toBeGreaterThan(100);
  await asked.getByRole('button', { name: /按这个来/ }).click();
  await expect(asked).toHaveCount(0);
});

test('答复被主机退回：字回到输入框并写原因；在问时不收图片', async ({ page }) => {
  await openPane(page, world({ pending: [smoke] }));
  const detail = await openTicket(page);
  await page.route('**/api/agent/butler-wi_a', route => (route.request().postDataJSON() as { type?: string }).type === 'prompt'
    ? route.fulfill({ status: 409, json: { accepted: false, reason: 'answered', error: '已经答过了，这句没有发出' } }) : route.continue());
  await composer(page).fill('放行');
  await composer(page).press('Enter');
  await expect(detail.getByRole('alert')).toHaveText('已经答过了，这句没有发出');
  await expect(composer(page)).toHaveValue('放行');
  await detail.locator('input[type=file]').setInputFiles({ name: 'log.png', mimeType: 'image/png', buffer: Buffer.from('x') });
  await expect(detail.getByRole('alert').filter({ hasText: '答复只能写字' })).toBeVisible();
  await expect(detail.getByRole('list', { name: '待发送附件' })).toHaveCount(0);
});

test('票管家没起来：卡片写原因，会话上面写原因和「重试」，重试后写正在启动，会话和写了一半的字一直在', async ({ page }) => {
  const reason = '启动智能体的模型链里没有本机可用的模型';
  const down = { state: 'no-model', reason };
  await openPane(page, world({ waiting: false, ticket: down, card: { status: 'butler_down', group: 'waiting', reason, retry: 'butler' } }));
  const card = pane(page).getByRole('region', { name: '卡住了，等你' }).getByRole('button', { name: /^polyforge#500/ });
  await expect(card).toContainText('启动智能体没起来');
  await expect(card).toContainText(reason);
  const detail = await openTicket(page);
  const alert = detail.getByRole('alert');
  await expect(alert).toContainText(`启动智能体没起来${reason}`);
  await composer(page).fill('写了一半');
  await shot(page, 'desktop-butler-down');
  await page.route('**/api/butler/default/polyforge/restart', route => route.fulfill({ status: 409, json: { error: '主机已暂停' } }), { times: 1 });
  const retry = alert.getByRole('button', { name: '重试 启动智能体' });
  await retry.click();
  await expect(alert.getByRole('alert')).toHaveText('主机已暂停');
  await expect(retry).toBeFocused();
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/butler?wi=*', async route => { await gate; await route.continue(); });
  await retry.click();
  await expect.poll(async () => (await writes(page)).length).toBe(1);
  await expect(retry).toHaveText('正在重试…');
  await retry.click({ force: true });
  release();
  await expect(detail.getByRole('status').filter({ hasText: '正在启动启动智能体…' })).toBeVisible();
  await expect(detail.locator('.run-conv-body')).toBeFocused();
  await shot(page, 'desktop-butler-starting');
  expect(await writes(page)).toEqual([{ action: 'restart', cell: 'default', project: 'polyforge', wi: 'wi_a' }]);
  const up = world({ waiting: false }).rows;
  await page.route('**/api/butler?wi=*', route => route.fulfill({ json: { rows: up, handoverThreshold: 1 } }));
  await broadcast(page);
  await expect(detail.getByRole('status').filter({ hasText: '正在启动启动智能体…' })).toHaveCount(0);
  await expect(composer(page)).toHaveValue('写了一半');
});

for (const [name, ticket, words] of [['打不开', { cwd: '' }, '无法打开启动智能体的会话：'], ['票管家读不到', {}, '无法读取启动智能体：读不到']] as const) {
  test(`会话没读到（${name}）：写明原因，没有输入框`, async ({ page }) => {
    if (!('cwd' in ticket)) await page.route(/\/api\/butler\?.*wi=wi_a/, route => route.fulfill({ status: 503, json: { error: '读不到' } }));
    await openPane(page, world({ ticket }));
    const detail = await openTicket(page);
    await expect(detail.getByRole('alert').filter({ hasText: words })).toBeVisible();
    await expect(composer(page)).toHaveCount(0);
    await shot(page, 'cwd' in ticket ? 'desktop-unopened' : 'desktop-unread');
  });
}

test('会话开着、票管家重读失败：照样能发，提示不变', async ({ page }) => {
  let fail = false;
  await page.route(/\/api\/butler\?.*wi=wi_a/, route => fail ? route.fulfill({ status: 503, json: { error: '读不到' } }) : route.continue());
  await openPane(page, world({ waiting: false }));
  const detail = await openTicket(page);
  await expect(composer(page)).toBeEnabled();
  fail = true;
  await broadcast(page);
  await expect(detail.getByRole('alert').filter({ hasText: '无法读取启动智能体：读不到' })).toBeVisible();
  await expect(composer(page)).toBeEnabled();
  await expect(composer(page)).toHaveAttribute('placeholder', '和启动智能体说话…');
});

const ticketPage = async (page: Page, status: string, state: Record<string, unknown>) => {
  const row = { id: 'wi_a', slug: 'polyforge#500', project: 'polyforge', profile: 'default', status, goal: '登录页修复', bundle_name: 'develop', updatedAt: at(0) };
  await page.route('**/api/polyforge/work-items**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/work-items')
    ? { pairs: [{ profile: 'default', project: 'polyforge' }], items: [row] } : { item: { ...row, content: '# 登录页修复' } } }));
  return openPane(page, state);
};

test('工单页的运行区也能答：问题在票管家的输入框上方，话发到同一个会话', async ({ page }) => {
  const prompts = await ticketPage(page, 'running', world({ pending: [smoke] }));
  await (await openTicket(page)).getByRole('button', { name: '打开工单' }).click();
  const detail = page.getByRole('region', { name: '工单详情', exact: true });
  await ask(detail, /冒烟测试/).getByRole('button', { name: '直接发布' }).click();
  await expect(ask(detail, /冒烟测试/)).toHaveCount(0);
  expect(prompts).toEqual(['直接发布']);
  expect(await writes(page)).toEqual([say('直接发布')]);
});

test('这台主机上没有会话的提问：「卡住了，等你」留一行，点开到工单页，写明到哪台主机上说', async ({ page }) => {
  await ticketPage(page, 'draft', { ...world({ pending: [smoke] }), cards: [], runs: {}, rows: [{ cell: 'default', project: 'polyforge', pending: [smoke] }] });
  await pane(page).getByRole('region', { name: '卡住了，等你' }).getByRole('button', { name: /发布前要跑冒烟测试吗/ }).click();
  const asked = ask(page.getByRole('region', { name: '工单详情', exact: true }), /冒烟测试/);
  await expect(asked).toContainText('要到跑它的那台主机上，对启动智能体说。');
  await shot(page, 'desktop-draft-question');
  await expect(asked.locator('button, textarea')).toHaveCount(0);
});

test('390 宽：点开卡片就能看到提问并答完，按钮高 32、能点到 44', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const prompts = await openPane(page, world({ pending: [wording, { ...smoke, at: at(3) }] }));
  await shot(page, 'phone-cards');
  const detail = await openTicket(page);
  await expect(pane(page).getByRole('region', { name: '运行卡片' })).toBeHidden();
  const asked = ask(detail, /冒烟测试/);
  await expect(asked.getByRole('button', { name: '按建议：跑一遍' })).toBeInViewport();
  await expect(composer(page)).toBeInViewport();
  for (const option of await asked.getByRole('button').all()) {
    await expectFinger(option, button);
    const box = (await option.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  }
  await shot(page, 'phone-question');
  await asked.getByRole('button', { name: '按建议：跑一遍' }).tap();
  await expect(asked).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  expect(prompts).toEqual(['跑一遍']);
  await context.close();
});

for (const changed of [true, false]) test(`手写答复前${changed ? '换了提问' : '读不到提问'}，文字留在输入框`, async ({ page }) => {
  const prompts = await openPane(page, world({ pending: [smoke] }));
  const detail = await openTicket(page);
  await expect(ask(detail, /冒烟测试/)).toBeVisible();
  await composer(page).fill('先跑一次');
  await page.route('**/api/inbox?*', route => route.fulfill(changed ? { json: [question(wording)] } : { status: 503, json: { error: '提问暂时不可用' } }));
  await composer(page).press('Enter');
  await expect(detail.getByRole('alert').filter({ hasText: changed ? '问题已经换了' : '无法核对提问' })).toBeVisible();
  await expect(composer(page)).toHaveValue('先跑一次');
  expect(prompts).toEqual([]);
});
