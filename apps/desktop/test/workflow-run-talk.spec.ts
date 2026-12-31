// carries: packages/ui/src/execution/TicketConversation.tsx, packages/ui/src/execution/RunTalk.tsx, packages/ui/src/execution/useAnswers.ts, packages/ui/src/execution/ButlerAsk.tsx, packages/ui/src/execution/RunPane.tsx, packages/ui/src/session/live/*, packages/ui/src/session/connection/*, packages/ui/src/session/send-queue.ts, packages/ui/src/session/composer-state.ts, packages/ui/src/session/Composer.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/SessionSender.tsx, apps/desktop/src/renderer/App.tsx, packages/ui/src/kit/requests/page-client.ts, apps/desktop/test/butler-fixture.mjs, apps/desktop/test/run-world.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { runningList } from './running-popover.ts';
import { ask, asks, at, cardOf, change, composer, conversation, openPane, pane, thread, tool, withRuns, world, writes } from './run-world.ts';

test.use({ viewport: { width: 1440, height: 900 } });
test.describe.configure({ timeout: 60_000 });

const words = '这份周报按什么排？', options = [{ id: 'by-time', label: '按时间排', recommended: true }, { id: 'by-person', label: '按人排' }];
const other = { wi: 'wi_b', slug: 'sandbox#600', goal: '备份提醒' };
const kinds = [
  { kind: '票', wi: 'wi_a', session: 'butler-wi_a', card: 'polyforge#500', who: '启动智能体',
    start: (page: Page, state = 'running') => openPane(page, world({ wi: 'wi_a', waiting: state === 'waiting',
      ...(state === 'waiting' && { pending: [{ id: 'q1', at: at(1), slug: 'wi_a', title: words, options }] }) }, other)),
    ask: (page: Page) => change(page, { wi: 'wi_a', inbox: { id: 'q9', at: at(9), title: words, options }, decide: { why: '要你定' } }) },
  { kind: '没有票的', wi: 'run_7', session: 'agent-run_7', card: 'note · run_7', who: '「note」的启动智能体',
    start: (page: Page, state: 'running' | 'waiting' = 'running') => openPane(page, withRuns(world(other), { wi: 'run_7', state, changes: state === 'waiting' ? [asks(words, options)] : [] })),
    ask: (page: Page) => change(page, { wi: 'run_7', decide: { why: '要你定', question: words, options } }) },
];
const png = { name: 'a.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTaUAAAAASUVORK5CYII=', 'base64') };
const waitingToSend = (page: Page) => conversation(page).getByRole('region', { name: '待发送', exact: true });
const post = async (page: Page, path: string, data: object) => expect((await page.request.post(`/__fixture/${path}`, { data })).ok()).toBe(true);
const said = async (page: Page) => (await writes(page)).filter(({ action }) => action === 'say').map(({ text, taken }) => [text, taken]);

function bodies(page: Page, session: string) {
  const sent: { type?: string; message?: string; queued?: boolean }[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === `/api/agent/${session}`) sent.push(request.postDataJSON());
  });
  return sent;
}
async function openCard(page: Page, card: string) {
  await cardOf(page, card).click();
  await expect(composer(page)).toBeEnabled();
}
async function busy(page: Page) {
  await composer(page).fill('先做着');
  await composer(page).press('Enter');
  await expect(conversation(page).getByRole('button', { name: '排队', exact: true })).toBeVisible();
}
async function queue(page: Page, text: string) {
  await composer(page).fill(text);
  await conversation(page).getByRole('button', { name: '排队', exact: true }).click();
  await expect(waitingToSend(page)).toContainText(text);
  await expect(composer(page)).toHaveValue('');
}

async function foldAndReload(page: Page) {
  const folded = page.waitForRequest(request => request.url().endsWith('/api/client-state') && request.method() === 'PATCH');
  await tool(page).click();
  await folded;
  await page.reload();
  await expect(tool(page).locator('.shell-tool-count')).toBeVisible();
  await expect(pane(page)).toBeHidden();
}

test('票管家在等答复时，给 Claude 子 agent 的插话不能代替答复', async ({ page }) => {
  const { start, session, card } = kinds[0]!;
  const sent = bodies(page, session);
  await start(page, 'waiting');
  await openCard(page, card);
  await expect(conversation(page).locator('.session-message').first()).toBeVisible();
  const task = { taskId: 'a7b6c5d4e3f2a1b0c', kind: 'agent', label: '查周报', status: 'running', startedAt: Date.now(), detail: 'transcript' };
  await post(page, 'background', { id: session, task, transcript: { subagentType: 'general-purpose', messages: [] } });
  await (await runningList(page)).getByRole('button', { name: /查周报/ }).click();
  const input = page.getByRole('form', { name: '插话' }).getByLabel('插话内容');
  await input.fill('也查一下上周的');
  await input.press('Enter');
  const relay = () => sent.find(({ message }) => message?.includes('SendMessage'));
  await expect.poll(relay).toBeDefined();
  expect(relay()).toMatchObject({ queued: true });
  expect(relay()).not.toHaveProperty('asked');
  await expect(ask(conversation(page), /这份周报按什么排/)).toBeVisible();
  expect(await said(page)).toEqual([]);
});

for (const { kind, wi, session, card, who, start, ask: question } of kinds) {
  test(`${kind}在问：自己写一句、点一个选项，发的都是文字，走会话那条路；它起来以后不刷新就看得到新的回复`, async ({ page }) => {
    const acks: string[] = [], sent = bodies(page, session);
    page.on('request', request => { if (request.url().endsWith('/api/inbox/ack')) acks.push(request.postData() ?? ''); });
    const prompts = await start(page, 'waiting');
    await openCard(page, card);
    await ask(conversation(page), /这份周报按什么排/).getByRole('button', { name: '按人排' }).click();
    await expect(ask(conversation(page), /这份周报按什么排/)).toHaveCount(0);
    await expect(thread(page).getByText('收到「按人排」，接着做。')).toBeVisible();
    await expect(waitingToSend(page)).toHaveCount(0);
    await question(page);
    await expect(ask(conversation(page), /这份周报按什么排/)).toBeVisible();
    await composer(page).fill('先按人，再按时间');
    await composer(page).press('Enter');
    await expect(thread(page).getByText('收到「先按人，再按时间」，接着做。')).toBeVisible();
    await expect(composer(page)).toHaveValue('');
    await expect(waitingToSend(page)).toHaveCount(0);
    expect(prompts).toEqual(['按人排', '先按人，再按时间']);
    expect(await said(page)).toEqual([['按人排', 'answer'], ['先按人，再按时间', 'answer']]);
    expect(acks).toEqual([]);
    expect(sent.filter(({ type }) => type === 'resume')).toEqual([]);
  });

  test(`${kind}停住了：说一句就接着跑；在问和停住时不收图片`, async ({ page }) => {
    await start(page);
    await openCard(page, card);
    await change(page, { wi, decide: { why: '停住', held: true } });
    await expect(composer(page)).toHaveAttribute('placeholder', '说一句就接着跑…');
    await conversation(page).locator('input[type=file]').setInputFiles(png);
    await expect(conversation(page).getByRole('alert').filter({ hasText: '答复只能写字' })).toBeVisible();
    await expect(conversation(page).getByRole('list', { name: '待发送附件' })).toHaveCount(0);
    await composer(page).fill('按刚才说的做');
    await composer(page).press('Enter');
    await expect(composer(page)).toHaveAttribute('placeholder', `和${who}说话…`);
    await expect(thread(page).getByText('收到「按刚才说的做」，接着做。')).toBeVisible();
    expect(await said(page)).toEqual([['按刚才说的做', 'continue']]);
  });

  test(`${kind}写了一半：换到会话页还在，换回来也在`, async ({ page }) => {
    await start(page, 'waiting');
    await openCard(page, card);
    await composer(page).fill('写了一半');
    await conversation(page).getByRole('button', { name: '打开会话' }).click();
    const own = page.locator('.conversation-pane[data-selected="true"]').getByRole('textbox', { name: '消息', exact: true });
    await expect(own).toHaveValue('写了一半');
    await own.fill('写了一半，又加几个字');
    await expect(composer(page)).toHaveValue('写了一半，又加几个字');
  });

  test(`${kind}排着队：切到另一张卡片，再断线重连，还是送到，只送一次`, async ({ page }) => {
    const prompts = await start(page);
    await openCard(page, card);
    await busy(page);
    await queue(page, '顺便写上下周的');
    await openCard(page, 'sandbox#600');
    await post(page, 'drop', {});
    await post(page, 'release', { id: session });
    await expect.poll(() => prompts.filter(text => text === '顺便写上下周的')).toHaveLength(1);
    await openCard(page, card);
    await expect(thread(page).getByText('顺便写上下周的', { exact: true })).toHaveCount(1);
    await expect(waitingToSend(page)).toHaveCount(0);
    expect(prompts).toEqual(['先做着', '顺便写上下周的']);
  });

  test(`${kind}排着队的插话：轮到时它正在问，就放回输入框，不当答复`, async ({ page }) => {
    const sent = bodies(page, session);
    await start(page);
    await openCard(page, card);
    await busy(page);
    await queue(page, '顺便写上下周的');
    await question(page);
    await expect(ask(conversation(page), /这份周报按什么排/)).toBeVisible();
    await post(page, 'release', { id: session });
    await expect(composer(page)).toHaveValue('顺便写上下周的');
    await expect(conversation(page).getByRole('alert')).toHaveText('它已经停下来了，这句是之前写的，没有当成答复');
    await expect(waitingToSend(page)).toHaveCount(0);
    expect(sent.filter(({ type, message }) => type === 'prompt' && message === '顺便写上下周的')).toMatchObject([{ queued: true }]);
    expect(await said(page)).toEqual([]);
  });

  test(`${kind}排着队：收起右侧再刷新，不回去也送到，只送一次`, async ({ page }) => {
    const prompts = await start(page);
    await openCard(page, card);
    await busy(page);
    await queue(page, '顺便写上下周的');
    await foldAndReload(page);
    await post(page, 'release', { id: session });
    await expect.poll(() => prompts).toEqual(['先做着', '顺便写上下周的']);
    await expect(pane(page)).toBeHidden();
  });

  test(`${kind}排着队、切到另一张卡片以后被退回：回去看得到为什么，字还在输入框里`, async ({ page }) => {
    await start(page);
    await openCard(page, card);
    await busy(page);
    await queue(page, '顺便写上下周的');
    await openCard(page, 'sandbox#600');
    await question(page);
    await post(page, 'release', { id: session });
    await expect(cardOf(page, card)).toContainText('等你');
    await page.waitForTimeout(500);
    await openCard(page, card);
    await expect(composer(page)).toHaveValue('顺便写上下周的');
    await expect(conversation(page).getByRole('alert')).toHaveText('它已经停下来了，这句是之前写的，没有当成答复');
    await composer(page).fill('按人排');
    await composer(page).press('Enter');
    await expect(conversation(page).getByRole('alert')).toHaveCount(0);
    await expect.poll(() => said(page)).toEqual([['按人排', 'answer']]);
  });

  test(`${kind}换了会话：中间打开的标签跟着换，写了一半的带过去，发到新会话`, async ({ page }) => {
    const sent = bodies(page, 'agent-next');
    await start(page);
    await openCard(page, card);
    await conversation(page).getByRole('button', { name: '打开会话' }).click();
    const own = page.locator('.conversation-pane[data-selected="true"]');
    await own.getByRole('textbox', { name: '消息', exact: true }).fill('写了一半');
    await openCard(page, 'sandbox#600');
    await change(page, { wi, ticket: { sessionId: 'agent-next', generation: 2 } });
    await expect(own).toHaveAttribute('data-session', 'agent-next');
    await expect(page.locator('.conversation-pane')).toHaveCount(1);
    await expect(own.getByRole('textbox', { name: '消息', exact: true })).toHaveValue('写了一半');
    await own.getByRole('textbox', { name: '消息', exact: true }).press('Enter');
    await expect.poll(() => sent.flatMap(({ type, message }) => type === 'prompt' ? [message] : [])).toEqual(['写了一半']);
  });

  test(`${kind}发出去时断线、没收到回执：连上后只答了一次`, async ({ page }) => {
    await start(page, 'waiting');
    await openCard(page, card);
    let lost = false;
    await page.route(`**/api/agent/${session}`, async route => {
      if (lost || route.request().postDataJSON().type !== 'prompt') return route.continue();
      lost = true;
      await route.fetch();
      await route.abort('connectionreset');
    });
    await ask(conversation(page), /这份周报按什么排/).getByRole('button', { name: '按建议：按时间排' }).click();
    await expect(thread(page).getByText('收到「按时间排」，接着做。')).toBeVisible();
    await expect(waitingToSend(page)).toHaveCount(0);
    await expect(composer(page)).toHaveValue('');
    expect(lost).toBe(true);
    expect(await said(page)).toEqual([['按时间排', 'answer']]);
  });
}

for (const [name, body] of [['会话退役', { error: '管家会话已退役。' }], ['维护中', { error: '主机正在维护', reason: 'maintenance' }], ['别处答过', { error: '已经答过了，这句没有发出', reason: 'answered' }]] as const) {
  test(`${name}被退回：字回到输入框，写出主机的话，不自己重发`, async ({ page }) => {
    const { start, session, card } = kinds[1]!;
    const prompts = await start(page, 'waiting');
    await openCard(page, card);
    await page.route(`**/api/agent/${session}`, route => route.request().postDataJSON().type === 'prompt' ? route.fulfill({ status: 409, json: { accepted: false, ...body } }) : route.continue());
    await composer(page).fill('按人排');
    await composer(page).press('Enter');
    await expect(conversation(page).getByRole('alert')).toHaveText(body.error);
    await expect(composer(page)).toHaveValue('按人排');
    await expect(waitingToSend(page)).toHaveCount(0);
    expect(prompts).toEqual(['按人排']);
  });
}

test('刷新以后断线：点「待发送」的提示，打开的是那次运行', async ({ page }) => {
  const { start, card } = kinds[1]!;
  await start(page);
  await openCard(page, card);
  await busy(page);
  await queue(page, '顺便写上下周的');
  await foldAndReload(page);
  await post(page, 'drop', { failures: 1_000 });
  await page.locator('.connection-bar').getByRole('button', { name: '1 条消息待发送' }).click({ timeout: 20_000 });
  await expect(cardOf(page, card)).toHaveAttribute('aria-pressed', 'true');
  await expect(waitingToSend(page)).toContainText('顺便写上下周的');
});

test('排着队的插话，轮到时被停住了：也放回输入框，不当成接着跑', async ({ page }) => {
  const { start, session, card, wi } = kinds[1]!;
  await start(page);
  await openCard(page, card);
  await busy(page);
  await queue(page, '顺便写上下周的');
  await change(page, { wi, decide: { why: '停住', held: true } });
  await post(page, 'release', { id: session });
  await expect(composer(page)).toHaveValue('顺便写上下周的');
  expect(await said(page)).toEqual([]);
  await expect(conversation(page).getByRole('button', { name: '接着跑' })).toBeVisible();
});

test('点的时候问题刚换掉：不发，按钮换成新问题的', async ({ page }) => {
  const { start, card, wi } = kinds[1]!;
  const prompts = await start(page, 'waiting');
  await openCard(page, card);
  const first = ask(conversation(page), /这份周报按什么排/);
  await expect(first).toBeVisible();
  await change(page, { wi, silent: true, resume: true, decide: { why: '要你定', question: '要不要附上图？', options: [{ id: 'y', label: '附上' }] } });
  await first.getByRole('button', { name: '按人排' }).click();
  await expect(conversation(page).getByRole('alert')).toHaveText('问题已经换了，这句没有发出');
  await expect(ask(conversation(page), /要不要附上图/).getByRole('button', { name: '附上' })).toBeVisible();
  await expect(first).toHaveCount(0);
  expect(await said(page)).toEqual([]);
});

for (const [how, put, text] of [
  ['点的选项', async (page: Page) => ask(conversation(page), /这份周报按什么排/).getByRole('button', { name: '按人排' }).click(), '按人排'],
  ['写的答复', async (page: Page) => { await composer(page).fill('先按人'); await composer(page).press('Enter'); }, '先按人'],
] as const) test(`${how}还在排队时别处答了、又问了新的：不答到新问题上，放回输入框`, async ({ page }) => {
  const { start, session, card, wi } = kinds[1]!;
  const prompts = await start(page);
  await openCard(page, card);
  await busy(page);
  await change(page, { wi, decide: { why: '要你定', question: words, options } });
  await put(page);
  await expect(waitingToSend(page)).toContainText(text);
  await change(page, { wi, resume: true, decide: { why: '要你定', question: '要不要附上图？', options: [{ id: 'y', label: '附上' }] } });
  await expect(ask(conversation(page), /要不要附上图/)).toBeVisible();
  await post(page, 'release', { id: session });
  await expect(conversation(page).getByRole('alert')).toHaveText('问题已经换了，这句没有发出');
  await expect(composer(page)).toHaveValue(text);
  await expect(waitingToSend(page)).toHaveCount(0);
  expect(prompts).toEqual(['先做着', text]);
  expect(await said(page)).toEqual([]);
});

test('普通的话第一次没发出去，等重发时它正在问：放回输入框，不当答复', async ({ page }) => {
  const { start, session, card, wi } = kinds[1]!;
  await start(page);
  await openCard(page, card);
  let refused = 0;
  await page.route(`**/api/agent/${session}`, async route => {
    if (refused || route.request().postDataJSON().type !== 'prompt') return route.continue();
    refused++;
    await change(page, { wi, decide: { why: '要你定', question: words, options } });
    await route.fulfill({ status: 409, json: { accepted: false, reason: 'session-busy', error: '正忙' } });
  });
  await composer(page).fill('顺便写上下周的');
  await composer(page).press('Enter');
  await expect(composer(page)).toHaveValue('顺便写上下周的');
  await expect(conversation(page).getByRole('alert')).toHaveText('它已经停下来了，这句是之前写的，没有当成答复');
  await expect(ask(conversation(page), /这份周报按什么排/)).toBeVisible();
  expect(refused).toBe(1);
  expect(await said(page)).toEqual([]);
});

test('做完后能聊、能带图，不重新开跑', async ({ page }) => {
  const { start, session, card, wi } = kinds[1]!;
  const prompts = await start(page);
  await openCard(page, card);
  await change(page, { wi, about: { state: 'done', result: '写好了，在 weekly.md。', endedAt: new Date().toISOString() } });
  await expect(conversation(page).getByRole('heading', { name: '结果' })).toBeVisible();
  await conversation(page).locator('input[type=file]').setInputFiles(png);
  await expect(conversation(page).getByRole('list', { name: '待发送附件' })).toBeVisible();
  await composer(page).fill('这张图对吗');
  await composer(page).press('Enter');
  await expect.poll(() => prompts).toEqual(['这张图对吗']);
  await post(page, 'release', { id: session });
  await expect(thread(page).getByText('流式回答完成')).toBeVisible();
  expect(await writes(page)).toEqual([]);
});

test('普通的归档会话照旧不能写', async ({ page }) => {
  await kinds[1]!.start(page);
  await post(page, 'row', { id: 'seed-pi', archived: true });
  await page.reload();
  const rail = page.getByRole('complementary', { name: '会话导航' });
  await rail.getByRole('button', { name: '已归档 1', exact: true }).click();
  await rail.getByRole('button', { name: /^Pi 历史/ }).click();
  const pane = page.locator('.conversation-pane[data-selected="true"]');
  await expect(pane.getByText('Pi 历史回答')).toBeVisible();
  await expect(pane.getByRole('textbox', { name: '消息', exact: true })).toHaveCount(0);
});

for (const refused of [true, false]) test(`关页期间换了管家，排队的话只交给接手的会话一次，${refused ? '被退回' : '已送达'}`, async ({ page }) => {
  const { start, card, wi } = kinds[1]!;
  const sent = bodies(page, 'agent-next');
  await start(page);
  await openCard(page, card);
  await busy(page);
  await queue(page, '顺便写下周');
  await tool(page).click();
  await page.goto('about:blank');
  if (refused) await page.route('**/api/agent/agent-next', route => route.request().postDataJSON().type === 'prompt'
    ? route.fulfill({ status: 409, json: { accepted: false, error: '现在停着，插话没有发出。' } }) : route.continue());
  await change(page, { wi, ticket: { sessionId: 'agent-next', generation: 2 } });
  await page.goto('/');
  await expect(tool(page).locator('.shell-tool-count')).toBeVisible();
  await expect.poll(() => sent.filter(row => row.type === 'prompt').map(row => row.message)).toEqual(['顺便写下周']);
  if (refused) {
    if (!await pane(page).isVisible()) await tool(page).click();
    await openCard(page, card);
    await expect(waitingToSend(page).getByRole('alert')).toContainText('插话没有发出');
    await expect(composer(page)).toHaveValue('');
  }
});

for (const refused of [true, false]) test(`交接后才收到原管家的${refused ? '拒绝' : '未知结果'}，在新会话里处理`, async ({ page }) => {
  const { start, card, wi, session } = kinds[1]!;
  const sent = bodies(page, 'agent-next');
  await start(page);
  await openCard(page, card);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/agent/${session}`, async route => {
    if (route.request().postDataJSON().type !== 'prompt') return route.continue();
    await wait;
    await route.fulfill(refused ? { status: 409, json: { accepted: false, error: '管家会话已退役。' } } : { status: 500, json: { error: '未确认' } });
  });
  const request = page.waitForRequest(r => r.url().endsWith('/api/agent/' + session) && r.postDataJSON()?.type === 'prompt');
  await composer(page).fill('退回给我');
  await composer(page).press('Enter');
  await request;
  await change(page, { wi, ticket: { sessionId: 'agent-next', generation: 2 } });
  await expect.poll(() => sent.length).toBeGreaterThan(0);
  await composer(page).fill('接手后写的新草稿');
  release();
  await expect(waitingToSend(page)).toContainText('退回给我');
  await expect(waitingToSend(page).getByRole('alert')).toContainText(refused ? '管家会话已退役' : '先看原来的会话');
  await expect(composer(page)).toHaveValue('接手后写的新草稿');
  expect(sent.filter(row => row.type === 'prompt')).toEqual([]);
});
