// carries: packages/ui/src/execution/TicketConversation.tsx, packages/ui/src/execution/useAnswers.ts, packages/ui/src/execution/useTicketButler.ts, packages/ui/src/execution/RunView.tsx, packages/ui/src/execution/ButlerAsk.tsx, packages/ui/src/execution/RetryButton.tsx, packages/ui/src/execution/RunFlyout.tsx, packages/ui/src/execution/RunPane.tsx, packages/ui/src/execution/LivePanels.tsx, packages/ui/src/session/useSessionPane.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/test/butler-fixture.mjs, apps/desktop/test/run-world.ts
// The owner answers a ticket in its own butler conversation: a question's buttons and the composer send one formal
// answer each and nothing to the session; a ticket that waits for nobody gets ordinary messages. A ticket that did not
// start, or whose butler is down, says why with a 「重试」.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { button, expectFinger } from './finger-target.ts';
import { ask, at, broadcast, cardOf, composer, conversation, longHistory, openPane, pane, queueCard, shot as capture, stepCell, thread, tool, world as tickets, writes } from './run-world.ts';
import type { Ticket } from './run-world.ts';

const shot = (page: Page, name: string) => capture(page, 'TICKET_ANSWER_SHOTS', name);
const smoke = { id: 'q1', at: at(1), slug: 'wi_a', step: 'build', title: '发布前要跑冒烟测试吗？', body: '我的建议：跑一遍。',
  options: [{ id: 'yes', label: '跑一遍', recommended: true }, { id: 'no', label: '直接发布' }] };
const wording = { id: 'q2', at: at(2), slug: 'wi_a', step: 'build', title: '新按钮叫什么？', options: [] };
/** One ticket, wi_a, stopped for its owner unless said otherwise. */
const world = (ticket: Omit<Ticket, 'wi'> = {}) => tickets({ wi: 'wi_a', waiting: true, ...ticket });
async function openTicket(page: Page) {
  await cardOf(page, 'polyforge#500').click();
  await expect(conversation(page)).toBeVisible();
  return conversation(page);
}

/** The run went on after the answer and stopped once more, with no question. */
async function stopAgain(page: Page, state: ReturnType<typeof world>) {
  const { run, ledger } = state.runs.wi_a!;
  const later = [{ kind: 'run.resumed' }, { kind: 'decision', action: 'park', why: '又停下' }].map((change, index) => ({ seq: ledger.length + 1 + index, at: at(30), change }));
  await page.route('**/api/polyforge/runs/wi_a?*', route => route.fulfill({ json: { run, ledger: [...ledger, ...later] } }));
  await broadcast(page);
}

test.use({ viewport: { width: 1280, height: 900 } });
test.describe.configure({ timeout: 60_000 });

test('点选项：提问在票的对话里就地答，只发一次正式答复，不发给会话', async ({ page }) => {
  const prompts = await openPane(page, world({ pending: [smoke] }));
  const detail = await openTicket(page);
  const question = ask(detail, /冒烟测试/);
  await expect(composer(page)).toBeVisible();
  // After the last message, in the thread; no tag line, and the box says it takes an answer too.
  await expect(thread(page).getByRole('article', { name: /冒烟测试/ })).toBeVisible();
  await expect(question.locator('.butler-tag')).toHaveCount(0);
  await expect(composer(page)).toHaveAttribute('placeholder', '也可以直接打字回答');
  await shot(page, 'desktop-question');
  await question.getByRole('button', { name: '按建议：跑一遍' }).click();
  await expect(question).toHaveAttribute('data-done', 'true');
  // One line is left of it: neither its words nor its buttons.
  await expect(question).toHaveText('已回答：跑一遍');
  await expect(question.getByRole('button')).toHaveCount(0);
  await expect(question).toBeFocused();
  await expect(composer(page)).toHaveAttribute('placeholder', '给票管家发消息');
  await expect(page.getByText('polyforge#500 已转到「运行中」')).toBeVisible();
  await expect(pane(page).getByRole('region', { name: '运行中' }).getByRole('button', { name: /^polyforge#500/ })).toBeVisible();
  await expect(tool(page).locator('.shell-tool-attention-count')).toHaveCount(0);
  await expect(question).toContainText('已回答：跑一遍');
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
  await expect(ask(detail, /新按钮叫什么/)).toContainText('已回答：叫「重试」');
  await expect(ask(detail, /冒烟测试/)).not.toHaveAttribute('data-done', 'true');
  await expect(composer(page)).toHaveValue('');
  await expect(composer(page)).toBeFocused();
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'q2', reply: '叫「重试」' }]);
  expect(prompts).toEqual([]);
});

test('我来说：点的是哪条就答哪条，打到一半又来新提问也不变；那条在别处答过就改答最新的', async ({ page }) => {
  const prompts = await openPane(page, world({ pending: [smoke], waiting: false }));
  const detail = await openTicket(page);
  const naming = { ...wording, options: [{ id: 'again', label: '重试' }] };
  const question = (item: typeof smoke | typeof naming) => ({ ...item, text: item.title, hub: 'default', project: 'polyforge', ref: { wi: 'wi_a', step: 'build' }, read: false });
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
  inbox = [question(smoke), question(naming)];
  await broadcast(page);
  await expect(ask(detail, /新按钮叫什么/)).toBeVisible();
  await expect(detail.getByText('在这里发出的话是正式答复，答的是「发布前要跑冒烟测试吗？」。', { exact: true })).toBeVisible();
  await composer(page).press('Enter');
  await expect(ask(detail, /冒烟测试/)).toContainText('已回答：只跑登录');
  expect(sent).toEqual([{ id: 'q1', reply: '只跑登录' }]);
  // The next one: chosen, then answered elsewhere while a newer one is open.
  const later = { ...naming, id: 'q3', at: at(3), title: '日志要留吗？' };
  await ask(detail, /新按钮叫什么/).getByRole('button', { name: '我来说' }).click();
  inbox = [question(later)];
  await broadcast(page);
  await expect(detail.getByText('在这里发出的话是正式答复，答的是「日志要留吗？」。', { exact: true })).toBeVisible();
  await composer(page).fill('留着');
  await composer(page).press('Enter');
  await expect(ask(detail, /日志要留吗/)).toContainText('已回答：留着');
  expect(sent).toEqual([{ id: 'q1', reply: '只跑登录' }, { id: 'q3', reply: '留着' }]);
  expect(prompts).toEqual([]);
});

test('给票管家的话打到一半来了提问：输入框上方立刻写明答的是哪条，只占一行', async ({ page }) => {
  await longHistory(page, 'butler-wi_a');
  await openPane(page, world({ waiting: false }));
  const detail = await openTicket(page);
  await thread(page).getByText('第 21 条记录', { exact: true }).evaluate(node => node.scrollIntoView({ block: 'center' }));
  await composer(page).pressSequentially('顺便把日志级别调低');
  await expect(detail.getByText('在这里发出的话是正式答复')).toHaveCount(0);
  const title = `发布前要跑冒烟测试吗？${'这一句很长，一行写不下。'.repeat(8)}`;
  await page.route('**/api/inbox?*', route => route.fulfill({ json: [{ ...smoke, title, text: title, hub: 'default', project: 'polyforge', ref: { wi: 'wi_a', step: 'build' }, read: false }] }));
  await broadcast(page);
  // The question itself is out of sight, below what is being read.
  await expect(ask(detail, /冒烟测试/)).not.toBeInViewport();
  const note = detail.getByText(`在这里发出的话是正式答复，答的是「${title}」。`, { exact: true });
  await expect(note).toBeInViewport();
  expect((await note.boundingBox())!.height).toBeLessThan(32);
});

test('点了选项又马上回车：写明上一条还在发送，那一条发完这句就没了，打的字留着', async ({ page }) => {
  const prompts = await openPane(page, world({ pending: [smoke, wording] }));
  const detail = await openTicket(page);
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/inbox/ack', async route => { const answer = await route.fetch(); await gate; await route.fulfill({ response: answer }); });
  await composer(page).fill('叫「重试」');
  await ask(detail, /冒烟测试/).getByRole('button', { name: '直接发布' }).click();
  await composer(page).press('Enter');
  const busy = detail.getByRole('alert').filter({ hasText: '上一条答复还在发送，请稍候。' });
  await expect(busy).toBeVisible();
  release();
  await expect(ask(detail, /冒烟测试/)).toContainText('已回答：直接发布');
  await expect(busy).toHaveCount(0);
  await expect(composer(page)).toHaveValue('叫「重试」');
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'q1', reply: 'no' }]);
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

test('会话还在打开时写明在打开、输入框不能用；票等答复时不能「从此处编辑」', async ({ page }) => {
  await page.route(/\/api\/sessions\/butler-wi_a(\?|$)/, route => route.fulfill({ json: { sessionId: 'butler-wi_a', context: { entryIds: ['m1', 'm2'], hasMore: false,
    messages: [{ role: 'user', requestId: 'r1', content: [{ type: 'text', text: '先看日志' }] }, { role: 'assistant', content: [{ type: 'text', text: '好。' }] }] } } }));
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/butler?wi=*', async route => { await gate; await route.continue(); });
  await openPane(page, world({ pending: [smoke] }));
  await expect(conversation(page).getByRole('status').filter({ hasText: '正在打开票管家会话…' })).toBeVisible();
  await expect(composer(page)).toBeDisabled();
  await expect(conversation(page).getByRole('button', { name: '重启票管家' })).toBeDisabled();
  await shot(page, 'desktop-opening');
  release();
  const question = ask(conversation(page), /冒烟测试/);
  await expect(question.getByRole('button', { name: '我来说' })).toBeVisible();
  await expect(question.getByRole('textbox')).toHaveCount(0);
  await expect(composer(page)).toBeEnabled();
  const edit = page.getByRole('region', { name: '票管家会话', exact: true }).getByRole('button', { name: /从此处编辑/ });
  await expect(edit).toBeDisabled();
  await question.getByRole('button', { name: '按建议：跑一遍' }).click();
  await broadcast(page);
  await expect(edit).toBeEnabled();
});

test('没有选项的提问只有文字，用输入框答；票停着时没有「已读」，没停时有', async ({ page }) => {
  const prompts = await openPane(page, world({ pending: [wording] }));
  const question = ask(await openTicket(page), /新按钮叫什么/);
  await expect(question).toBeVisible();
  await expect(question.locator('button, textarea')).toHaveCount(0);
  await composer(page).fill('叫「再来一次」');
  await composer(page).press('Enter');
  await expect(question).toContainText('已回答：叫「再来一次」');
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'q2', reply: '叫「再来一次」' }]);
  expect(prompts).toEqual([]);
  await openPane(page, world({ pending: [wording], waiting: false }));
  await ask(await openTicket(page), /新按钮叫什么/).getByRole('button', { name: '已读' }).click();
  await expect(ask(conversation(page), /新按钮叫什么/)).toContainText('已回答：已读');
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'q2' }]);
});

test('打开有提问的票：滚到提问卡；提问比面板还高时从它的开头看起', async ({ page }) => {
  await longHistory(page, 'butler-wi_a');
  await openPane(page, world({ pending: [{ ...smoke, body: Array.from({ length: 60 }, (_, line) => `第 ${line} 行`).join('\n') }] }));
  const title = ask(await openTicket(page), /冒烟测试/).getByRole('heading');
  await expect(title).toBeInViewport();
  const [heading, box] = await Promise.all([title.boundingBox(), thread(page).boundingBox()]);
  expect(heading!.y - box!.y).toBeLessThan(40);
});

test('票停着但没有提问：打字是给票的正式答复；票接着跑之后，打字只发给会话；又停下时再写明停着等你', async ({ page }) => {
  const state = world();
  const prompts = await openPane(page, state);
  const detail = await openTicket(page);
  const stopped = detail.getByText('票停着等你。告诉票管家怎么做，它就接着跑。');
  await expect(stopped).toBeVisible();
  await expect(composer(page)).toHaveAttribute('placeholder', '告诉票管家接下来怎么做');
  const note = detail.getByText('在这里发出的话是正式答复。', { exact: true });
  await expect(note).toBeVisible();
  await expect(stepCell(page, '构建')).toContainText('等你');
  await shot(page, 'desktop-stopped');
  await composer(page).fill('放行');
  await composer(page).press('Enter');
  await expect(composer(page)).toHaveValue('');
  // Answered: not said again while the page has only the run it answered.
  await expect(stopped).toHaveCount(0);
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'wi_a', reply: '放行' }]);
  expect(prompts).toEqual([]);
  await broadcast(page);
  await expect(composer(page)).toHaveAttribute('placeholder', '给票管家发消息');
  await expect(note).toHaveCount(0);
  await composer(page).fill('先别合并');
  await composer(page).press('Enter');
  await expect.poll(() => prompts).toEqual(['先别合并']);
  expect(await writes(page)).toHaveLength(1);
  await stopAgain(page, state);
  await expect(stopped).toBeVisible();
});

test('答过的提问留一行，票接着跑还在；票管家又做了决定就没了，也不变回未答；又停下时写「票停着等你」', async ({ page }) => {
  const state = world({ pending: [smoke] });
  await openPane(page, state);
  // The inbox lists the question to the end: what the page knows it answered never asks again.
  const inbox = await (await page.request.get('/api/inbox?for=owner&unread=true')).json() as unknown[];
  expect(inbox).toHaveLength(1);
  await page.route('**/api/inbox?*', route => route.fulfill({ json: inbox }));
  const { run, ledger } = state.runs.wi_a!, later: Record<string, unknown>[] = [];
  await page.route('**/api/polyforge/runs/wi_a?*', route => route.fulfill({ json: { run, ledger: [...ledger, ...later.map((change, index) =>
    ({ seq: ledger.length + 1 + index, at: at(30), change }))] } }));
  const detail = await openTicket(page), question = ask(detail, /冒烟测试/), stopped = detail.getByText('票停着等你。');
  await question.getByRole('button', { name: '直接发布' }).click();
  await expect(question).toHaveText('已回答：直接发布');
  later.push({ kind: 'run.resumed' });
  await broadcast(page);
  // The page read that record: the run it answered is not the last one any more.
  await expect(stopped).toBeVisible();
  await expect(question).toHaveText('已回答：直接发布');
  later.push({ kind: 'decision', action: 'park', why: '又停下' });
  await broadcast(page);
  await expect(question).toHaveCount(0);
  await expect(stopped).toBeVisible();
});

test('多行的提问：第一行是标题，其余照原来的换行是正文', async ({ page }) => {
  await openPane(page, world({ pending: [{ ...smoke, title: '过目一下？\n- 改了什么：按钮\n\n报告：artifacts/verify/report.md' }] }));
  const question = (await openTicket(page)).getByRole('article', { name: '待你确认：过目一下？', exact: true });
  await expect(question.getByRole('heading')).toHaveText('过目一下？');
  const body = question.locator('.butler-ask-body');
  expect(await body.evaluate(node => (node as HTMLElement).innerText)).toBe('- 改了什么：按钮\n\n报告：artifacts/verify/report.md\n我的建议：跑一遍。');
  // Whatever else names the question names it by that line.
  const note = '在这里发出的话是正式答复，答的是「过目一下？」。';
  await expect(conversation(page).getByText(note, { exact: true })).toBeVisible();
  await question.getByRole('button', { name: '直接发布' }).click();
  await expect(conversation(page).locator('.butler-ask')).toHaveText('已回答：直接发布');
});

test('多行的提问没有卡片时：「卡住了，等你」那一行只写第一行，读屏也是', async ({ page }) => {
  await openPane(page, { ...world({ pending: [{ ...smoke, title: '过目一下？\n报告：artifacts/verify/report.md' }] }), cards: [], runs: {} });
  const line = pane(page).getByRole('region', { name: '卡住了，等你' }).getByRole('button', { name: '票管家提问 过目一下？', exact: true });
  await expect(line.locator('.run-card-title')).toHaveText('过目一下？');
});

test('运行记录还没读到就作答：那一行在记录读到后按同样的规矩，票管家再做决定就没了', async ({ page }) => {
  const state = world({ pending: [smoke] }), { run, ledger } = state.runs.wi_a!, later: unknown[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/polyforge/runs/wi_a?*', async route => { await gate; await route.fulfill({ json: { run, ledger: [...ledger, ...later] } }); });
  await openPane(page, state);
  const question = ask(await openTicket(page), /冒烟测试/);
  await question.getByRole('button', { name: '直接发布' }).click();
  await expect(question).toHaveText('已回答：直接发布');
  release();
  await expect(stepCell(page, '构建')).toBeVisible();
  await expect(question).toHaveText('已回答：直接发布');
  later.push(...[{ kind: 'run.resumed' }, { kind: 'decision', action: 'park', why: '又停下' }].map((change, index) => ({ seq: ledger.length + 1 + index, at: at(30), change })));
  await broadcast(page);
  await expect(conversation(page).getByText('票停着等你。')).toBeVisible();
  await expect(question).toHaveCount(0);
});

test('很长的链接不把提问撑宽：右栏最窄和加宽时都在对话区里，没有横向滚动', async ({ page }) => {
  const link = `https://example.org/${'a'.repeat(180)}`;
  await openPane(page, world({ pending: [{ ...smoke, title: `看一下 ${link}\n报告在 ${link}`, options: [{ id: 'yes', label: `按这个来 ${link}` }] }] }));
  const question = ask(await openTicket(page), /看一下/);
  await expect(question).toBeVisible();
  const handle = page.getByRole('separator', { name: '调整右栏宽度', exact: true });
  const widths: number[] = [];
  for (const key of ['Home', 'End']) {
    await handle.press(key);
    let last = -1;
    await expect.poll(async () => { const was = last; last = (await pane(page).boundingBox())!.width; return last === was; }).toBe(true);
    widths.push(last);
    const fits = () => question.evaluate(node => {
      const box = node.getBoundingClientRect(), log = node.closest('.session-thread')!, room = log.getBoundingClientRect();
      return { inside: box.left >= room.left && box.right <= room.right, scrolls: log.scrollWidth - log.clientWidth, spills: node.scrollWidth - node.clientWidth };
    });
    await expect.poll(fits).toEqual({ inside: true, scrolls: 0, spills: 0 });
  }
  expect(Math.abs(widths[0]! - widths[1]!)).toBeGreaterThan(100);
  await question.getByRole('button', { name: /按这个来/ }).click();
  const line = conversation(page).locator('.butler-ask');
  await expect(line).toHaveText(`已回答：按这个来 ${link}`);
  expect((await line.boundingBox())!.height).toBeLessThan(44);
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
  await longHistory(page, 'butler-wi_a');
  const prompts = await openPane(page, world({ waiting: false }));
  const detail = await openTicket(page);
  await composer(page).fill('打了一半');
  const row = thread(page).getByText('第 21 条记录', { exact: true });
  await row.evaluate(node => node.scrollIntoView({ block: 'center' }));
  await composer(page).focus();
  const offset = () => row.evaluate(node => Math.round(node.getBoundingClientRect().top));
  await page.evaluate(() => new Promise(requestAnimationFrame));
  const read = await offset();
  let fail = false;
  await page.route('**/api/polyforge/runs/wi_a?*', route => fail ? route.fulfill({ status: 503, json: { error: '读不到' } }) : route.continue());
  await page.route('**/api/inbox?*', route => route.fulfill({ json: [{ ...smoke, text: smoke.title, hub: 'default', project: 'polyforge',
    ref: { wi: 'wi_a', step: 'build' }, read: false }] }));
  const kept = async () => {
    await expect(composer(page)).toHaveValue('打了一半');
    await expect(composer(page)).toBeFocused();
    // The line that comes or goes above the thread moves it for one frame, before the thread scrolls back to the row.
    await expect.poll(async () => Math.abs(await offset() - read)).toBeLessThanOrEqual(2);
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

test('票管家没起来：卡片写原因，对话处写原因和「重试」，输入框不能用；重试后写正在启动，起来后能用', async ({ page }) => {
  const reason = '票管家的模型链里没有本机可用的模型';
  const down = { state: 'no-model', reason };
  await openPane(page, world({ waiting: false, ticket: down, card: { status: 'butler_down', group: 'waiting', reason, retry: 'butler' } }));
  const card = pane(page).getByRole('region', { name: '卡住了，等你' }).getByRole('button', { name: /^polyforge#500/ });
  await expect(card).toContainText('票管家没起来');
  await expect(card).toContainText(reason);
  const detail = await openTicket(page);
  const alert = detail.getByRole('alert');
  await expect(alert).toContainText(`票管家没起来${reason}`);
  await expect(composer(page)).toBeDisabled();
  await expect(composer(page)).toHaveAttribute('placeholder', '票管家起来后才能发消息');
  await expect(detail.getByRole('button', { name: '发送', exact: true })).toBeDisabled();
  await expect(detail.getByRole('button', { name: '重启票管家' })).toBeDisabled();
  await shot(page, 'desktop-butler-down');
  await page.route('**/api/butler/default/polyforge/restart', route => route.fulfill({ status: 409, json: { error: '主机已暂停' } }), { times: 1 });
  const retry = alert.getByRole('button', { name: '重试 票管家' });
  await retry.click();
  await expect(alert.getByRole('alert')).toHaveText('主机已暂停');
  await expect(retry).toBeFocused();
  // Busy until the new state is read: a second press sends nothing.
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/butler?wi=*', async route => { await gate; await route.continue(); });
  await retry.click();
  await expect.poll(async () => (await writes(page)).length).toBe(1);
  await expect(retry).toHaveText('正在重试…');
  await retry.click({ force: true });
  release();
  await expect(detail.getByRole('status').filter({ hasText: '正在启动票管家…' })).toBeVisible();
  await expect(composer(page)).toBeDisabled();
  await expect(detail.locator('.run-conv-body')).toBeFocused();
  await shot(page, 'desktop-butler-starting');
  expect(await writes(page)).toEqual([{ action: 'restart', cell: 'default', project: 'polyforge', wi: 'wi_a' }]);
  const up = world({ waiting: false }).rows;
  await page.route('**/api/butler?wi=*', route => route.fulfill({ json: { rows: up, handoverThreshold: 1 } }));
  await broadcast(page);
  await expect(composer(page)).toBeEnabled();
});

for (const [name, ticket, words] of [['打不开', { cwd: '' }, '无法打开票管家会话：'], ['票管家读不到', {}, '无法读取票管家：读不到']] as const) {
  test(`会话没读到（${name}）：输入框写明现在不能发消息，不叫人在这里答`, async ({ page }) => {
    if (!('cwd' in ticket)) await page.route(/\/api\/butler\?.*wi=wi_a/, route => route.fulfill({ status: 503, json: { error: '读不到' } }));
    await openPane(page, world({ ticket }));
    const detail = await openTicket(page);
    await expect(detail.getByRole('alert').filter({ hasText: words })).toBeVisible();
    await expect(composer(page)).toBeDisabled();
    await expect(composer(page)).toHaveAttribute('placeholder', '会话没读到，现在不能发消息');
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
  await expect(detail.getByRole('alert').filter({ hasText: '无法读取票管家：读不到' })).toBeVisible();
  await expect(composer(page)).toBeEnabled();
  await expect(composer(page)).toHaveAttribute('placeholder', '给票管家发消息');
});

test('票没跑起来：队列里的卡片写原因，「重试」再提交一次；重试被拒时写出原因，只写一遍', async ({ page }) => {
  const reason = '前置票 polyforge#499 还没完成';
  await openPane(page, { ...world({ waiting: false, ticket: null, card: { status: 'start_failed', group: 'queue', reason, retry: 'submit' } }), runs: {} });
  // It has not run here: it is no card of 运行态, and the panel opens where it is.
  await expect(conversation(page)).toHaveCount(0);
  const card = queueCard(page, 'polyforge#500');
  await expect(card).toContainText('没跑起来');
  await expect(card.getByText(reason)).toBeVisible();
  await shot(page, 'desktop-not-started');
  await page.route('**/api/polyforge/prep', route => route.fulfill({ status: 409,
    json: { ok: false, outcome: 'refused', stage: 'after_ready', error: '主机已暂停' } }), { times: 1 });
  const retry = card.getByRole('button', { name: '重试 polyforge#500' });
  await retry.click();
  await expect(card.getByRole('alert')).toHaveText('没有跑起来：主机已暂停');
  await expect(retry).toBeFocused();
  await retry.click();
  await expect(card).toContainText('正在开跑');
  await expect(card.getByRole('alert')).toHaveCount(0);
  await expect(retry).toHaveCount(0);
  expect(await writes(page)).toEqual([{ prep: { wi: 'wi_a', profile: 'default', workspace: '/fixture/work', action: 'submit' } }]);
});

test('工单页的运行区照旧：没有选项的提问用自己的答复框答；票停着又没有提问时写在哪里答', async ({ page }) => {
  const row = { id: 'wi_a', slug: 'polyforge#500', project: 'polyforge', profile: 'default', status: 'running', goal: '登录页修复', bundle_name: 'develop', updatedAt: at(0) };
  await page.route('**/api/polyforge/work-items**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/work-items')
    ? { pairs: [{ profile: 'default', project: 'polyforge' }], items: [row] } : { item: { ...row, content: '# 登录页修复' } } }));
  const open = async (state: ReturnType<typeof world>) => {
    await openPane(page, state);
    await (await openTicket(page)).getByRole('button', { name: '打开工单' }).click();
    return page.getByRole('region', { name: '工单详情', exact: true });
  };
  const question = ask(await open(world({ pending: [wording] })), /新按钮叫什么/);
  await question.getByRole('textbox', { name: '答复' }).fill('叫「再来一次」');
  await question.getByRole('button', { name: '答复', exact: true }).click();
  await expect(question).toContainText('已回答：叫「再来一次」');
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'q2', reply: '叫「再来一次」' }]);
  const detail = await open(world());
  await expect(detail.getByRole('region', { name: '需要人处理' })).toContainText('票停着等你。在下面票管家的输入框里写怎么做，它就接着跑。');
  await expect(detail.getByText('在这里发出的话是正式答复。', { exact: true })).toBeVisible();
});

test.describe('手机', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('工单页的答复框里有没发的字时，「刷新页面」先问一句', async ({ page }) => {
    const row = { id: 'wi_a', slug: 'polyforge#500', project: 'polyforge', profile: 'default', status: 'running', goal: '登录页修复', bundle_name: 'develop', updatedAt: at(0) };
    await page.route('**/api/polyforge/work-items**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/work-items')
      ? { pairs: [{ profile: 'default', project: 'polyforge' }], items: [row] } : { item: { ...row, content: '# 登录页修复' } } }));
    await openPane(page, world({ pending: [wording] }));
    await (await openTicket(page)).getByRole('button', { name: '打开工单' }).click();
    const detail = page.getByRole('region', { name: '工单详情', exact: true });
    await ask(detail, /新按钮叫什么/).getByRole('textbox', { name: '答复' }).fill('叫「再来一次」');
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await page.getByRole('button', { name: '刷新页面', exact: true }).click();
    await expect(page.getByRole('dialog', { name: '刷新页面？', exact: true })).toContainText('刷新后会丢：工单的答复。');
  });
});

test('票已退回草稿的提问：「卡住了，等你」留一行，点开到工单页回答', async ({ page }) => {
  const draft = { id: 'wi_a', slug: 'polyforge#500', project: 'polyforge', profile: 'default', status: 'draft', goal: '登录页修复',
    bundle_name: 'develop', updatedAt: at(0) };
  await page.route('**/api/polyforge/work-items**', route => route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/work-items')
    ? { pairs: [{ profile: 'default', project: 'polyforge' }], items: [draft] } : { item: { ...draft, content: '# 登录页修复' } } }));
  await openPane(page, { ...world({ pending: [smoke] }), cards: [], runs: {} });
  await pane(page).getByRole('region', { name: '卡住了，等你' }).getByRole('button', { name: /发布前要跑冒烟测试吗/ }).click();
  const detail = page.getByRole('region', { name: '工单详情', exact: true });
  const question = ask(detail, /冒烟测试/);
  await expect(question).toBeVisible();
  await shot(page, 'desktop-draft-question');
  // No conversation to speak in: own words go into the question itself.
  await expect(question.getByRole('button', { name: '我来说' })).toHaveCount(0);
  await question.getByRole('textbox', { name: '答复' }).fill('只跑登录');
  await question.getByRole('button', { name: '答复', exact: true }).click();
  await expect(question).toContainText('已回答：只跑登录');
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'q1', reply: '只跑登录' }]);
});

test('390 宽：点开卡片就能看到提问并完成回答，按钮高 32、能点到 44', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const prompts = await openPane(page, world({ pending: [smoke, wording] }));
  await shot(page, 'phone-cards');
  const detail = await openTicket(page);
  // A page of its own, its steps at the top; the cards are behind 「‹」.
  await expect(pane(page).getByRole('region', { name: '运行卡片' })).toBeHidden();
  const question = ask(detail, /冒烟测试/);
  await expect(question.getByRole('button', { name: '按建议：跑一遍' })).toBeVisible();
  for (const option of await question.getByRole('button').all()) {
    await expectFinger(option, button);
    const box = (await option.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  }
  await shot(page, 'phone-question');
  await question.getByRole('button', { name: '按建议：跑一遍' }).tap();
  await expect(question).toContainText('已回答：跑一遍');
  await composer(page).fill('叫「重试」');
  await shot(page, 'phone-typing');
  await page.getByRole('region', { name: '票管家会话', exact: true }).getByRole('button', { name: '发送', exact: true }).tap();
  await expect(ask(detail, /新按钮叫什么/)).toContainText('已回答：叫「重试」');
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  expect(await writes(page)).toEqual([{ action: 'ack', id: 'q1', reply: 'yes' }, { action: 'ack', id: 'q2', reply: '叫「重试」' }]);
  expect(prompts).toEqual([]);
  await context.close();
});
