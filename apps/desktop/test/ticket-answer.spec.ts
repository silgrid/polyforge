// carries: packages/ui/src/execution/RunView.tsx, packages/ui/src/execution/ButlerAsk.tsx, packages/ui/src/execution/RetryButton.tsx, packages/ui/src/execution/RunFlyout.tsx, packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/LivePanels.tsx, packages/ui/src/session/useSessionPane.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/test/butler-fixture.mjs
// The owner answers a ticket in its own butler conversation: a question's buttons and the composer send one formal
// answer each and nothing to the session; a ticket that waits for nobody gets ordinary messages. A ticket that did not
// start, or whose butler is down, says why with a 「重试」.
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

const tool = (page: Page) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '运行态', exact: true });
const pane = (page: Page) => page.getByRole('complementary', { name: '运行态', exact: true });
const flyout = (page: Page) => page.getByRole('dialog', { name: /^运行详情/ });
const composer = (page: Page) => page.getByRole('region', { name: '票管家会话', exact: true }).getByLabel('消息', { exact: true });
const ask = (root: Page | Locator, title: RegExp) => root.getByRole('article', { name: title });
const at = (minutes: number) => new Date(Date.UTC(2026, 11, 23, 10, minutes)).toISOString();

const header = { format: 1, lane: 'develop', summary: '开发', steps: [{ id: 'build', run: 'session' }, { id: 'review', run: 'session' }] };
const smoke = { id: 'q1', at: at(1), slug: 'wi_a', step: 'build', title: '发布前要跑冒烟测试吗？', body: '我的建议：跑一遍。',
  options: [{ id: 'yes', label: '跑一遍', recommended: true }, { id: 'no', label: '直接发布' }] };
const wording = { id: 'q2', at: at(2), slug: 'wi_a', step: 'build', title: '新按钮叫什么？', options: [] };
const card = (extra: Record<string, unknown>) => ({ key: 'wi:default:wi_a', wi: 'wi_a', profile: 'default', workspace: '/fixture/work', project: 'polyforge',
  slug: 'polyforge#500', goal: '登录页修复', step: 'build', ...extra });

/** One ticket, wi_a: its questions, its card, whether its run waits for the owner, and its butler. */
function world({ pending = [], waiting = true, ticket = {}, card: over = {} }: {
  pending?: unknown[]; waiting?: boolean; ticket?: Record<string, unknown> | null; card?: Record<string, unknown>;
} = {}) {
  const group = waiting || pending.length ? { status: 'awaiting_answer', group: 'waiting' } : { status: 'running', group: 'running' };
  return { analyses: [], dispatch: { wi_a: { wi: 'wi_a', posture: 'running', steps: [] } }, cards: [card({ ...group, ...over })],
    rows: [{ cell: 'default', project: 'polyforge', pending, ...(ticket && { ticket: { wi: 'wi_a', state: 'running', generation: 1,
      sessionId: 'butler-a', harness: 'claude', cwd: '/fixture/work', ...ticket } }) }],
    runs: { wi_a: { hub: 'default', project: 'polyforge',
      run: { wi: 'wi_a', step: 'build', round: 1, lane: { project: 'polyforge', header }, status: waiting ? 'needs_owner' : 'active', awaiting: waiting ? 'owner' : 'butler' },
      ledger: [{ seq: 1, at: at(0), change: { kind: 'run.opened', lane: { project: 'polyforge', header }, settings: {} } },
        ...(waiting ? [{ seq: 2, at: at(1), change: { kind: 'decision', action: 'park', why: '返工次数已用完' } }] : [])] } },
  };
}

/** Signs in with `butler` as the host's state and opens the panel; answers what the page sends to a session from then on. */
async function openPane(page: Page, butler: Record<string, unknown>) {
  expect((await page.request.post('/__fixture/reset', { data: { butler, settings: { cells: [] },
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }],
      cells: [{ profile: 'default', state: 'serving', configHash: 'sha-1' }] } } })).ok()).toBe(true);
  const prompts: string[] = [];
  page.on('request', request => {
    if (request.method() !== 'POST' || !/^\/api\/agent\/[^/]+$/.test(new URL(request.url()).pathname)) return;
    const body = request.postDataJSON() as { type?: string; message?: string };
    if (['prompt', 'steer', 'follow_up'].includes(body.type ?? '')) prompts.push(body.message ?? '');
  });
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  if (await tool(page).getAttribute('aria-expanded') !== 'true') await tool(page).click();
  await expect(pane(page)).toBeVisible();
  return prompts;
}
async function openTicket(page: Page) {
  await pane(page).getByRole('button', { name: /^polyforge#500/ }).click();
  await expect(flyout(page)).toBeVisible();
  return flyout(page);
}
const writes = async (page: Page) => (await page.request.get('/__fixture/butler')).json() as Promise<Record<string, unknown>[]>;
/** Tells the page that the ticket's run, its butler and its cards may have changed. */
async function broadcast(page: Page) {
  const streams = await (await page.request.get('/__fixture/streams')).json() as Record<string, { topics?: string[] }>[];
  for (const stream of streams) for (const [channel, { topics }] of Object.entries(stream)) {
    if (topics?.length) await page.request.post('/__fixture/broadcast', { data: { channel, event: { epoch: 'e', seq: Math.floor(Math.random() * 1e6) } } });
  }
}
async function shot(page: Page, name: string) {
  if (!process.env.TICKET_ANSWER_SHOTS) return;
  for (const [theme, scheme] of [['浅色', 'light'], ['深色', 'dark'], ['雾青', 'mist']] as const) {
    await page.evaluate(value => document.documentElement.setAttribute('data-theme', value), scheme);
    await page.screenshot({ path: `${process.env.TICKET_ANSWER_SHOTS}/${name}-${theme}.png` });
  }
}

test.use({ viewport: { width: 1280, height: 900 } });
test.describe.configure({ timeout: 60_000 });

test('点选项：提问在票的对话里就地答，只发一次正式答复，不发给会话', async ({ page }) => {
  const prompts = await openPane(page, world({ pending: [smoke] }));
  const detail = await openTicket(page);
  const question = ask(detail, /冒烟测试/);
  await expect(composer(page)).toBeVisible();
  await expect(detail.getByRole('button', { name: /^待你确认/ })).toHaveCount(0);
  await shot(page, 'desktop-question');
  await question.getByRole('button', { name: '按建议：跑一遍' }).click();
  await expect(question).toHaveAttribute('data-done', 'true');
  await expect(question).toContainText('→ 你：跑一遍');
  await expect(question.getByRole('button')).toHaveCount(0);
  await expect(pane(page).getByRole('region', { name: '运行中' }).getByRole('button', { name: /^polyforge#500/ })).toBeVisible();
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveCount(0);
  await expect(question).toContainText('→ 你：跑一遍');
  await shot(page, 'desktop-answered');
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'q1', reply: 'yes' }]);
  expect(prompts).toEqual([]);
});

test('打字：直接打字答最新的一条提问，只发一次正式答复，不发给会话，焦点留在输入框', async ({ page }) => {
  // The run itself waits for nobody: an unanswered question alone makes the words formal.
  const prompts = await openPane(page, world({ pending: [smoke, wording], waiting: false }));
  const detail = await openTicket(page);
  await expect(detail.getByText('在这里发出的话是正式答复，答的是「新按钮叫什么？」。', { exact: true })).toBeVisible();
  await composer(page).fill('叫「重试」');
  await composer(page).press('Enter');
  await expect(ask(detail, /新按钮叫什么/)).toContainText('→ 你：叫「重试」');
  await expect(ask(detail, /冒烟测试/)).not.toHaveAttribute('data-done', 'true');
  await expect(composer(page)).toHaveValue('');
  await expect(composer(page)).toBeFocused();
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'q2', reply: '叫「重试」' }]);
  expect(prompts).toEqual([]);
});

test('我来说：点的是哪条就答哪条，打到一半又来新提问也不变；那条在别处答过就改答最新的', async ({ page }) => {
  const prompts = await openPane(page, world({ pending: [smoke], waiting: false }));
  const detail = await openTicket(page);
  const question = (item: typeof smoke | typeof wording) => ({ ...item, text: item.title, hub: 'default', project: 'polyforge', ref: { wi: 'wi_a', step: 'build' }, read: false });
  let inbox = [question(smoke)];
  await page.route('**/api/inbox?*', route => route.fulfill({ json: inbox }));
  const sent: unknown[] = [];
  await page.route('**/api/inbox/ack', async route => {
    const body = route.request().postDataJSON();
    sent.push(body);
    inbox = inbox.filter(item => item.id !== body.id);
    await route.fulfill({ json: { ok: true } });
  });
  await ask(detail, /冒烟测试/).getByRole('button', { name: '我来说' }).click();
  await expect(composer(page)).toBeFocused();
  await composer(page).pressSequentially('只跑登录');
  inbox = [question(smoke), question(wording)];
  await broadcast(page);
  await expect(ask(detail, /新按钮叫什么/)).toBeVisible();
  await expect(detail.getByText('在这里发出的话是正式答复，答的是「发布前要跑冒烟测试吗？」。', { exact: true })).toBeVisible();
  await composer(page).press('Enter');
  await expect(ask(detail, /冒烟测试/)).toContainText('→ 你：只跑登录');
  expect(sent).toEqual([{ id: 'q1', reply: '只跑登录' }]);
  // The next one: chosen, then answered elsewhere while a newer one is open.
  const later = { ...wording, id: 'q3', at: at(3), title: '日志要留吗？' };
  await ask(detail, /新按钮叫什么/).getByRole('button', { name: '我来说' }).click();
  inbox = [question(later)];
  await broadcast(page);
  await expect(detail.getByText('在这里发出的话是正式答复，答的是「日志要留吗？」。', { exact: true })).toBeVisible();
  await composer(page).fill('留着');
  await composer(page).press('Enter');
  await expect(ask(detail, /日志要留吗/)).toContainText('→ 你：留着');
  expect(sent).toEqual([{ id: 'q1', reply: '只跑登录' }, { id: 'q3', reply: '留着' }]);
  expect(prompts).toEqual([]);
});

test('答复的回执丢了：写明结果未知，字还在，不会自己发给会话', async ({ page }) => {
  const prompts = await openPane(page, world({ pending: [smoke], waiting: false }));
  const detail = await openTicket(page);
  await page.route('**/api/inbox/ack', async route => { await route.fetch(); await route.abort('connectionreset'); });
  await composer(page).fill('跑一遍');
  await composer(page).press('Enter');
  await expect(page.getByRole('region', { name: '票管家会话', exact: true }).getByRole('alert')).toHaveText('没有收到主机的回执，结果未知，请刷新核对后再操作。');
  await expect(ask(detail, /冒烟测试/)).toHaveCount(0);
  await expect(composer(page)).toHaveValue('跑一遍');
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'q1', reply: '跑一遍' }]);
  expect(prompts).toEqual([]);
});

test('答复的回执比新状态慢：回执到之前再按回车或发送，什么都不发', async ({ page }) => {
  const prompts = await openPane(page, world({ pending: [smoke], waiting: false }));
  const detail = await openTicket(page);
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/inbox/ack', async route => { const answer = await route.fetch(); await gate; await route.fulfill({ response: answer }); });
  await composer(page).fill('跑一遍');
  await composer(page).press('Enter');
  await expect.poll(async () => (await writes(page)).length).toBe(1);
  await broadcast(page);
  await expect(ask(detail, /冒烟测试/)).toHaveCount(0);
  await expect(page.getByRole('region', { name: '票管家会话', exact: true }).getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await composer(page).press('Enter');
  release();
  await expect(composer(page)).toHaveValue('');
  await composer(page).fill('接着做');
  await composer(page).press('Enter');
  await expect.poll(() => prompts).toEqual(['接着做']);
  expect(await writes(page)).toHaveLength(1);
});

test('会话还在打开时，带选项的提问不给答复框；票等答复时不能「从此处编辑」', async ({ page }) => {
  await page.route(/\/api\/sessions\/butler-a(\?|$)/, route => route.fulfill({ json: { sessionId: 'butler-a', context: { entryIds: ['m1', 'm2'], hasMore: false,
    messages: [{ role: 'user', requestId: 'r1', content: [{ type: 'text', text: '先看日志' }] }, { role: 'assistant', content: [{ type: 'text', text: '好。' }] }] } } }));
  await openPane(page, world({ pending: [smoke] }));
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/butler?wi=*', async route => { await gate; await route.continue(); });
  const question = ask(await openTicket(page), /冒烟测试/);
  await expect(question.getByRole('button', { name: '按建议：跑一遍' })).toBeVisible();
  await expect(question.getByRole('textbox')).toHaveCount(0);
  release();
  await expect(question.getByRole('button', { name: '我来说' })).toBeVisible();
  await expect(question.getByRole('textbox')).toHaveCount(0);
  const edit = page.getByRole('region', { name: '票管家会话', exact: true }).getByRole('button', { name: /从此处编辑/ });
  await expect(edit).toBeDisabled();
  await question.getByRole('button', { name: '按建议：跑一遍' }).click();
  await broadcast(page);
  await expect(edit).toBeEnabled();
});

test('没有选项的提问用自己的答复框回答，也算一次正式答复', async ({ page }) => {
  const prompts = await openPane(page, world({ pending: [wording] }));
  const question = ask(await openTicket(page), /新按钮叫什么/);
  await question.getByRole('textbox', { name: '答复' }).fill('叫「再来一次」');
  await question.getByRole('button', { name: '答复', exact: true }).click();
  await expect(question).toContainText('→ 你：叫「再来一次」');
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'q2', reply: '叫「再来一次」' }]);
  expect(prompts).toEqual([]);
});

test('票停着但没有提问：打字是给票的正式答复；票接着跑之后，打字只发给会话', async ({ page }) => {
  const prompts = await openPane(page, world());
  const detail = await openTicket(page);
  await expect(detail.getByRole('region', { name: '需要人处理' })).toContainText('票停着等你。在下面票管家的输入框里写怎么做，它就接着跑。');
  await shot(page, 'desktop-stopped');
  await composer(page).fill('放行');
  await composer(page).press('Enter');
  await expect(composer(page)).toHaveValue('');
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'wi_a', reply: '放行' }]);
  expect(prompts).toEqual([]);
  await broadcast(page);
  await expect(detail.getByRole('region', { name: '需要人处理' })).toHaveCount(0);
  await expect(detail.getByText('在这里发出的话是正式答复。')).toHaveCount(0);
  await composer(page).fill('先别合并');
  await composer(page).press('Enter');
  await expect.poll(() => prompts).toEqual(['先别合并']);
  expect(await writes(page)).toHaveLength(1);
});

test('答复没发出去：字留在输入框并写原因；答复不收附件', async ({ page }) => {
  const prompts = await openPane(page, world());
  await openTicket(page);
  const session = page.getByRole('region', { name: '票管家会话', exact: true });
  await page.route('**/api/inbox/ack', route => route.fulfill({ status: 409, json: { error: '这张票没在等你，没有发出' } }));
  await composer(page).fill('放行');
  await composer(page).press('Enter');
  await expect(session.getByRole('alert')).toHaveText('这张票没在等你，没有发出');
  await expect(composer(page)).toHaveValue('放行');
  await expect(composer(page)).toBeFocused();
  await session.locator('input[type=file]').setInputFiles({ name: 'log.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
  await expect(session.getByRole('alert')).toHaveText('正式答复只收文字，附件没有加入。');
  await expect(session.getByRole('list', { name: '待发送附件' })).toHaveCount(0);
  expect(prompts).toEqual([]);
});

test('打了一半的字、焦点和读到的位置：来了提问、重读成功或失败都还在', async ({ page }) => {
  await page.route(/\/api\/sessions\/butler-a(\?|$)/, route => route.fulfill({ json: { sessionId: 'butler-a', context: {
    entryIds: Array.from({ length: 40 }, (_, index) => `m${index}`), hasMore: false,
    messages: Array.from({ length: 40 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user',
      ...(index % 2 ? {} : { requestId: `r${index}` }), content: [{ type: 'text', text: `第 ${index} 条记录` }] })) } } }));
  const prompts = await openPane(page, world({ waiting: false }));
  const detail = await openTicket(page);
  await composer(page).fill('打了一半');
  const thread = page.getByRole('region', { name: '票管家会话', exact: true }).locator('.session-thread');
  const row = thread.getByText('第 21 条记录', { exact: true });
  await row.evaluate(node => node.scrollIntoView({ block: 'center' }));
  await composer(page).focus();
  const offset = () => row.evaluate(node => Math.round(node.getBoundingClientRect().top - node.closest('.session-thread')!.getBoundingClientRect().top));
  await page.evaluate(() => new Promise(requestAnimationFrame));
  const read = await offset();
  let fail = false;
  await page.route('**/api/polyforge/runs/wi_a?*', route => fail ? route.fulfill({ status: 503, json: { error: '读不到' } }) : route.continue());
  await page.route('**/api/inbox?*', route => route.fulfill({ json: [{ ...smoke, text: smoke.title, hub: 'default', project: 'polyforge',
    ref: { wi: 'wi_a', step: 'build' }, read: false }] }));
  const kept = async () => {
    await expect(composer(page)).toHaveValue('打了一半');
    await expect(composer(page)).toBeFocused();
    expect(Math.abs(await offset() - read)).toBeLessThanOrEqual(2);
  };
  await broadcast(page);
  await expect(ask(detail, /冒烟测试/)).toBeVisible();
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

test('票管家没起来：卡片在「等你处理」写原因，卡片和对话处都有「重试」', async ({ page }) => {
  const reason = '票管家没起来：票管家的模型链里没有本机可用的模型';
  await openPane(page, world({ waiting: false, ticket: { state: 'no-model', reason: '票管家的模型链里没有本机可用的模型', sessionId: undefined },
    card: { status: 'parked', group: 'waiting', reason, retry: 'butler' } }));
  const waiting = pane(page).getByRole('region', { name: '等你处理' });
  await expect(waiting.getByRole('button', { name: /^polyforge#500/ })).toContainText('出错搁置');
  await expect(waiting.getByRole('button', { name: /^polyforge#500/ })).toContainText(reason);
  await expect(waiting.getByRole('button', { name: '重试 polyforge#500' })).toBeVisible();
  const butler = (await openTicket(page)).getByRole('region', { name: '票管家', exact: true });
  await expect(butler.getByText(reason)).toBeVisible();
  await shot(page, 'desktop-butler-down');
  await butler.getByRole('button', { name: '重试 票管家' }).click();
  await expect(butler).toContainText('管家启动中');
  await expect(butler.getByText(reason)).toHaveCount(0);
  expect(await writes(page)).toEqual([{ action: 'restart', cell: 'default', project: 'polyforge', wi: 'wi_a' }]);
});

test('票没跑起来：卡片写原因，「重试」再提交一次；重试被拒时写出原因', async ({ page }) => {
  const reason = '没跑起来：前置票 polyforge#499 还没完成';
  await openPane(page, { ...world({ waiting: false, ticket: null, card: { status: 'parked', group: 'waiting', reason, retry: 'submit' } }), runs: {} });
  const waiting = pane(page).getByRole('region', { name: '等你处理' });
  const retry = waiting.getByRole('button', { name: '重试 polyforge#500' });
  await expect(waiting.getByRole('button', { name: /^polyforge#500/ })).toContainText(reason);
  const detail = await openTicket(page);
  await expect(detail.getByText(reason)).toBeVisible();
  await expect(detail.getByRole('button', { name: '重试 polyforge#500' })).toBeVisible();
  await expect(detail.getByText('本机没有此工单的运行记录')).toHaveCount(0);
  await shot(page, 'desktop-not-started');
  await detail.getByRole('button', { name: '关闭运行详情' }).click();
  await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 409,
    json: { ok: false, outcome: 'refused', stage: 'after_ready', error: '主机已暂停' } }), { times: 1 });
  await retry.click();
  await expect(waiting.getByRole('alert')).toHaveText('主机已暂停');
  await expect(retry).toBeFocused();
  await retry.click();
  await expect(pane(page).getByRole('region', { name: '排队中' }).getByRole('button', { name: /^polyforge#500/ })).toBeVisible();
  expect(await writes(page)).toEqual([{ prep: { wi: 'wi_a', profile: 'default', workspace: '/fixture/work', action: 'submit' } }]);
});

test('票已退回草稿的提问：「等你处理」留一行，点开到工单页回答', async ({ page }) => {
  const draft = { id: 'wi_a', slug: 'polyforge#500', project: 'polyforge', profile: 'default', status: 'draft', goal: '登录页修复',
    bundle_name: 'develop', updatedAt: at(0) };
  await page.route('**/api/polyforge/work-items**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/work-items')
    ? { pairs: [{ profile: 'default', project: 'polyforge' }], items: [draft] } : { item: { ...draft, content: '# 登录页修复' } } }));
  await openPane(page, { ...world({ pending: [smoke] }), cards: [], runs: {} });
  await pane(page).getByRole('region', { name: '等你处理' }).getByRole('button', { name: /发布前要跑冒烟测试吗/ }).click();
  const detail = page.getByRole('region', { name: '工单详情', exact: true });
  const question = ask(detail, /冒烟测试/);
  await expect(question).toBeVisible();
  await shot(page, 'desktop-draft-question');
  // No conversation to speak in: own words go into the question itself.
  await expect(question.getByRole('button', { name: '我来说' })).toHaveCount(0);
  await question.getByRole('textbox', { name: '答复' }).fill('只跑登录');
  await question.getByRole('button', { name: '答复', exact: true }).click();
  await expect(question).toContainText('→ 你：只跑登录');
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'q1', reply: '只跑登录' }]);
});

test('390 宽：点开卡片就能看到提问并完成回答，按钮高 44', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const prompts = await openPane(page, world({ pending: [smoke, wording] }));
  await shot(page, 'phone-cards');
  const detail = await openTicket(page);
  const question = ask(detail, /冒烟测试/);
  for (const button of await question.getByRole('button').all()) {
    const box = (await button.boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  }
  await shot(page, 'phone-question');
  await question.getByRole('button', { name: '按建议：跑一遍' }).tap();
  await expect(question).toContainText('→ 你：跑一遍');
  await composer(page).fill('叫「重试」');
  await shot(page, 'phone-typing');
  await page.getByRole('region', { name: '票管家会话', exact: true }).getByRole('button', { name: '发送', exact: true }).tap();
  await expect(ask(detail, /新按钮叫什么/)).toContainText('→ 你：叫「重试」');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'q1', reply: 'yes' }, { action: 'ack', id: 'q2', reply: '叫「重试」' }]);
  expect(prompts).toEqual([]);
  await context.close();
});
