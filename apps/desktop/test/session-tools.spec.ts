// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/session-tools.css, packages/ui/src/session/session-view.css, packages/contract/src/wire/client/contract.ts, packages/contract/src/wire/client/wire.ts, packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts, packages/ui/src/session/connection/index.ts, packages/ui/src/kit/browser/page-stream.ts
import { expect, test } from '@playwright/test';

type Frame = { type: string } & Record<string, unknown>;
declare global {
  interface Window {
    testToolStream: { emit: (frames: Frame[]) => void; disconnect: () => void };
  }
}

const content = (text: string) => ({ content: [{ type: 'text', text }] });
/**
 * In the page: a fake of the page's event stream (GET /api/stream) whose watch answers with seed-pi's running
 * `connected`; `testToolStream.emit` writes seed-pi's events on the watch's channel, `disconnect` ends the stream.
 */
function fakePageStream() {
  const originalFetch = window.fetch.bind(window);
  const encoder = new TextEncoder();
  let serial = 0;
  let channel = '';
  window.fetch = (input, init) => {
    const path = typeof input === 'string' ? new URL(input, location.href).pathname : '';
    if (path === '/api/stream') {
      const id = `tool-page-${++serial}`;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const write = (frames: object[]) => {
            controller.enqueue(encoder.encode(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')));
          };
          window.testToolStream = { emit: frames => write(frames.map(event => ({ channel, event }))), disconnect: () => controller.close() };
          write([{ type: 'stream', id }]);
        },
      });
      return Promise.resolve(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
    }
    if (/^\/api\/stream\/tool-page-\d+\/(?:watch|close)$/.test(path)) {
      if (path.endsWith('/watch')) {
        // The page's topic watches share this stream: the emitted events stay on the session watch's channel.
        const opened = JSON.parse(String(init?.body));
        const session = opened.session ? opened.channel : channel;
        channel = opened.channel;
        window.testToolStream.emit([{ type: 'connected', sessionId: 'seed-pi', isStreaming: true }]);
        channel = session;
      }
      return Promise.resolve(Response.json({ ok: true }));
    }
    return originalFetch(input, init);
  };
}

const execution = (phase: 'start' | 'update' | 'end', id: string, name: string, fields: Record<string, unknown> = {}): Frame => ({
  type: `tool_execution_${phase}`, toolCallId: id, toolName: name, ...fields,
});

test('the transcript reconciles tool snapshots and outcomes across reconnects and turns', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  let running = true;
  const firstKey = '00000000-0000-4000-8000-000000000001';
  const secondKey = '00000000-0000-4000-8000-000000000002';
  const unfinishedKey = '00000000-0000-4000-8000-000000000003';
  const olderKey = '00000000-0000-4000-8000-000000000004';
  let tail: [string, Frame][] = [];
  let older: [string, Frame][] = [];
  // The settled turn folds as soon as the history read after it arrives: held until the unfolded card is checked.
  let showHistory = () => {};
  const historyShown = new Promise<void>(resolve => { showHistory = resolve; });
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, async route => {
    if (!tail.length) return route.fallback();
    await historyShown;
    const before = new URL(route.request().url()).searchParams.get('before');
    const rows = before === tail[0][0] ? older : tail;
    return route.fulfill({ json: { sessionId: 'seed-pi', before, context: {
      messages: rows.map(([, row]) => row), entryIds: rows.map(([id]) => id),
      oldestEntryId: rows[0]?.[0], hasMore: !before,
    } } });
  });
  await page.route('**/api/agent/seed-pi/lease', route => route.fulfill({ json: { success: true, running } }));
  await page.addInitScript(fakePageStream);
  const emit = (...frames: Frame[]) => page.evaluate(events => window.testToolStream.emit(events), frames);
  async function connect() {
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密钥').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
  }
  await page.goto('/');
  await connect();
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  const ready = page.getByText('实时事件已连接', { exact: false });
  await expect(ready).toBeVisible();
  const tools = page.getByRole('region', { name: '工具活动' });
  const cards = tools.locator('details');
  await expect(cards).toHaveCount(0);

  const firstIdentity = { toolKey: firstKey };
  await emit({ type: 'agent_start' }, execution('start', '__proto__', 'read', firstIdentity));
  const read = cards.filter({ hasText: 'read' });
  await expect(read).toHaveAttribute('data-state', 'running');
  await read.locator('summary').click();
  await emit(execution('update', '__proto__', 'read', { ...firstIdentity, partialResult: content('line 1') }));
  await expect(read.locator('pre')).toHaveText('line 1');
  const snapshot = execution('update', '__proto__', 'read', { ...firstIdentity, partialResult: content('line 1\nline 2') });
  await emit(snapshot, snapshot, execution('start', '__proto__', 'read', firstIdentity));
  await expect(read.locator('pre')).toHaveText('line 1\nline 2');
  await expect(cards).toHaveCount(1);

  const literal = '<img src="/not-a-tool-image" onerror="alert(1)"> [link](https://example.test)';
  await emit(execution('end', '__proto__', 'read', { ...firstIdentity, result: content(literal), isError: false }), snapshot,
    execution('end', '__proto__', 'read', { ...firstIdentity, result: content('duplicate terminal'), isError: true }),
    execution('update', 'no-start', 'search', { partialResult: content('before gap') }));
  const search = cards.filter({ hasText: 'search' });
  await expect(search).toHaveAttribute('data-state', 'running');
  await expect(read).toHaveAttribute('data-state', 'success');
  await expect(read.locator('pre')).toHaveText(literal);
  await expect(read.locator('a, img')).toHaveCount(0);

  await page.evaluate(() => window.testToolStream.disconnect());
  await expect(search).toHaveAttribute('data-state', 'unknown');
  await expect(ready).toBeVisible();
  await expect(search.locator('summary')).toContainText('before gap');
  await emit(execution('start', 'no-start', 'search'), execution('start', 'unfinished', 'write', { toolKey: unfinishedKey }));
  const write = cards.filter({ hasText: 'write' });
  await expect(write).toHaveAttribute('data-state', 'running');
  // The host starts again what still runs.
  await expect(search).toHaveAttribute('data-state', 'running');
  await emit(execution('update', 'no-start', 'search', { partialResult: content('after gap') }));
  await expect(search).toHaveAttribute('data-state', 'running');
  await expect(search.locator('summary')).toContainText('after gap');
  await emit(execution('end', 'no-start', 'search', { result: content('operation failed'), isError: true }),
    execution('end', 'no-start', 'unrelated-name', { result: content('unrelated'), isError: false }),
    execution('end', 'end-only', 'check', { result: content('no outcome') }));
  await expect(search).toHaveAttribute('data-state', 'error');
  await expect(cards.filter({ hasText: 'check' })).toHaveAttribute('data-state', 'unknown');

  const firstResult = { type: 'tool', toolKey: firstKey, toolName: 'read', ended: true, isError: false, output: literal };
  tail = [
    ['first-end', firstResult],
    ['unfinished', { type: 'tool', toolKey: unfinishedKey, toolName: 'write' }],
    ['assistant', { type: 'text', role: 'assistant', content: 'Pi 历史回答' }],
  ];
  older = [
    ['first-start', firstResult],
    ['older', { type: 'tool', toolKey: olderKey, toolName: 'older tool', ended: true, isError: true, output: 'older failure' }],
  ];
  running = false;
  await emit({ type: 'agent_settled' }, { type: 'prompt_done' });
  await expect(write).toHaveAttribute('data-state', 'unknown');
  showHistory();
  await expect(page.getByText('空闲', { exact: true })).toBeVisible();
  // The older page loads by itself once its sentinel is in reach; the history refreshes by a pull past the top. The
  // turn folds on its answer; the calls the host never recorded (no toolKey: search, check) go once their turn has
  // ended, as a refreshed page would not show them either.
  const loadOlder = page.getByRole('button', { name: '加载更早记录' });
  await page.getByRole('region', { name: '会话历史' }).locator('.session-process-toggle').click();
  await expect(cards).toHaveCount(3);
  await expect(cards.filter({ hasText: 'search' })).toHaveCount(0);
  await expect(read.locator('pre')).toHaveText(literal);
  const thread = page.getByRole('region', { name: '会话历史' });
  await thread.evaluate(el => { el.scrollTop = 0; });
  await thread.hover();
  await page.waitForTimeout(350);
  const reread = page.waitForResponse(response => /\/api\/sessions\/seed-pi\?/.test(response.url()));
  await page.mouse.wheel(0, -120);
  await reread;
  await expect(cards.filter({ hasText: 'older tool' })).toHaveAttribute('data-state', 'error');
  await expect(read).toHaveCount(1);
  await expect(loadOlder).toHaveCount(0);
  await expect(page.getByText('Pi 历史回答', { exact: true })).toHaveCount(1);

  running = true;
  await emit({ type: 'agent_start' }, execution('start', '__proto__', 'read', { toolKey: secondKey }),
    execution('end', '__proto__', 'read', { toolKey: secondKey, result: content('new turn'), isError: false }));
  await expect(read).toHaveCount(2);
  await expect(read.first().locator('pre')).toHaveText(literal);
  await expect(read.last().locator('summary')).toContainText('new turn');
  tail.push(['second-end', { ...firstResult, toolKey: secondKey, output: 'new turn' }]);
  running = false;
  await emit({ type: 'agent_settled' });
  await expect(page.getByText('空闲', { exact: true })).toBeVisible();
  await expect(read).toHaveCount(2);
  const navigation = page.getByRole('complementary', { name: '会话导航' });
  await navigation.getByRole('button', { name: 'Claude 历史' }).click();
  await expect(page.getByText('Claude 历史回答', { exact: true })).toBeVisible();
  await expect(cards).toHaveCount(0);

  // The page above loads by itself as well: the stored tools of both pages. The turn stopped on the new turn's call:
  // folded under its last reply, that call shown after it; opened, all four.
  async function expectStoredTools() {
    await expect(page.getByText('Pi 历史回答', { exact: true })).toBeVisible();
    await expect(read.last().locator('summary')).toContainText('new turn');
    const toggle = thread.locator('.session-process-toggle');
    if (await toggle.getAttribute('aria-expanded') === 'false') {
      await expect(cards).toHaveCount(1);
      await toggle.click();
    }
    await expect(cards).toHaveCount(4);
    await expect(loadOlder).toHaveCount(0);
    await expect(write).toHaveAttribute('data-state', 'unknown');
    await expect(read.first()).toHaveAttribute('data-state', 'success');
    await expect(read.last().locator('summary')).toContainText('new turn');
  }
  await page.getByRole('tab', { name: 'Pi 历史' }).click();
  await expectStoredTools();
  await page.getByRole('button', { name: '关闭 Pi 历史', exact: true }).click();
  const openPi = navigation.getByRole('button', { name: 'Pi 历史' });
  await openPi.click();
  await expectStoredTools();
  // The browser login resumes on reload.
  await page.reload();
  await openPi.click();
  await expectStoredTools();
  await expect(read).toHaveCount(2);
});

test("a command's card is titled by its description", async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  const key = (n: number) => `00000000-0000-4000-8000-${String(180 + n).padStart(12, '0')}`;
  const row = (n: number, args: Record<string, unknown>) =>
    ({ type: 'tool', toolKey: key(n), toolName: 'Bash', ended: true, isError: false, output: 'ok', args });
  const rows: [string, Record<string, unknown>][] = [
    ['u1', { role: 'user', content: '跑一下命令' }],
    ['t1', row(1, { command: 'cd /repo && npm test -- --runInBand', description: '从干净目录重打安卓包' })],
    ['t2', row(2, { command: 'git diff --stat' })],
    ['a1', { role: 'assistant', content: '跑完了。' }],
  ];
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: rows.map(([, value]) => value), entryIds: rows.map(([id]) => id), oldestEntryId: rows[0][0], hasMore: false,
  } } }));
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ }).click();
  const tools = page.getByRole('region', { name: '工具活动' });
  await tools.locator('.session-process-toggle').click();
  const withDescription = tools.locator('details').filter({ hasText: '从干净目录重打安卓包' });
  await expect(withDescription.locator('summary')).toContainText('运行 从干净目录重打安卓包');
  await expect(withDescription.locator('summary')).not.toContainText('npm test');
  await withDescription.locator('summary').click();
  await expect(withDescription.getByLabel('调用参数')).toContainText('cd /repo && npm test -- --runInBand');
  // Without a description the card keeps naming the command itself.
  const without = tools.locator('details').filter({ hasText: 'git diff --stat' });
  await expect(without.locator('summary')).toContainText('运行 git diff --stat');
  await expect(without.locator('summary')).not.toContainText('运行 运行');
});

test('a sub-agent that runs in the background by default shows its progress, not its launch receipt; a step\'s hover names its command', async ({ page, request }) => {
  const patient = expect.configure({ timeout: 20_000 });
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await page.route('**/api/agent/seed-pi/lease', route => route.fulfill({ json: { success: true, running: true } }));
  await page.addInitScript(fakePageStream);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ }).click();
  await patient(page.getByText('实时事件已连接', { exact: false })).toBeVisible();
  const emit = (...frames: Frame[]) => page.evaluate(events => window.testToolStream.emit(events), frames);
  const call = { toolCallId: 'agent-bg', toolName: 'Agent', toolKey: '00000000-0000-4000-8000-000000000190' };
  const step = { name: 'bash', args: { command: 'npm test -- --watch=false', description: '跑单元测试' } };
  const agent = (status: string, tools: object[], result?: string) => ({ type: 'subagent_update', ...call,
    agent: { status, toolCount: tools.length, tools, background: true, agentId: 'agent-1', ...(result ? { result } : {}) } });
  await emit({ type: 'agent_start' }, { type: 'tool_execution_start', ...call, args: { description: '查调用方', prompt: 'Find the callers.' } },
    agent('running', []), { type: 'tool_execution_end', ...call, isError: false, result: content('Started background agent agent-1') });
  const card = page.getByRole('region', { name: '子 Agent' }).locator('details');
  await patient(card.locator('.session-tool-status')).toHaveText('运行中');
  await card.locator('summary').click();
  await patient(card.getByRole('button', { name: '查看详情' })).toBeVisible();
  await patient(card).not.toContainText('Started background agent');
  await emit(agent('running', [{ ...step, status: 'running' }, { name: 'read', args: { path: 'a.md' }, status: 'success' }]));
  await patient(card.locator('li')).toHaveText(['运行 跑单元测试运行中', '读取 a.md已完成']);
  await patient(card.getByTitle('npm test -- --watch=false', { exact: true })).toHaveText('运行 跑单元测试');
  await patient(card.getByTitle('read', { exact: true })).toHaveText('读取 a.md');
  await emit(agent('completed', [{ ...step, status: 'success' }], '只有两处调用。'));
  await patient(card.locator('.session-tool-status')).toHaveText('已完成');
  await patient(card.getByLabel('子 Agent 结果')).toHaveText('只有两处调用。');
  await patient(card).not.toContainText('Started background agent');
});

test('tool cards show readable actions, arguments, file edits, plans and grouped sub-agents', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  const key = (n: number) => `00000000-0000-4000-8000-${String(100 + n).padStart(12, '0')}`;
  const ended = (n: number, toolName: string, fields: Record<string, unknown>) =>
    ({ type: 'tool', toolKey: key(n), toolName, ended: true, isError: false, ...fields });
  const subagent = (status: string, tools: { name: string; args: Record<string, unknown>; status: string }[], result: string) =>
    ({ status, toolCount: tools.length, tools, result });
  const rows: [string, Record<string, unknown>][] = [
    ['u1', { role: 'user', content: '核对会话卡片', timestamp: Date.UTC(2026, 10, 30, 9, 41) }],
    ['read', ended(1, 'read', { output: '# 升级说明', args: { path: 'docs/upgrade.md', limit: 40 } })],
    ['bash', ended(2, 'Bash', { output: 'ok', args: { command: 'npm test\nnpm run lint', description: '运行测试' } })],
    ['edit', ended(3, 'edit', {
      output: 'Successfully replaced 1 block(s) in notes.md.',
      args: { path: 'notes.md', edits: [{ oldText: 'old line', newText: 'new line' }] },
      diff: { patch: '--- notes.md\n+++ notes.md\n@@ -1,2 +1,2 @@\n # Notes\n-old line\n+new line', added: 1, removed: 1 },
    })],
    // A whole-file write has no removed count; a multi-file patch shows each file's headers as headers.
    ['write', ended(9, 'write', { output: 'Wrote new.md', args: { path: 'new.md', content: 'first\nsecond' }, diff: { patch: '@@\n+first\n+second', added: 2 } })],
    ['patch', ended(10, 'apply_patch', { output: 'Applied', diff: {
      patch: '--- a/a.md\n+++ b/a.md\n@@ -1 +1 @@\n-old a\n+new a\n--- a/b.md\n+++ b/b.md\n@@ -1 +1 @@\n-old b\n+new b', added: 2, removed: 2,
    } })],
    ['plan', ended(4, 'TodoWrite', { output: 'ok', args: { todos: [
      { content: '核对状态文案', status: 'completed', activeForm: '核对中' },
      { content: '检查 360px 窗格', status: 'in_progress', activeForm: '检查中' },
      { content: '补录深色基线', status: 'pending', activeForm: '补录中' },
    ] } })],
    ['agent-1', ended(5, 'Agent', {
      output: 'Async agent launched', args: { description: '文案核对', prompt: 'Check the copy.', subagent_type: 'general-purpose' },
      agent: subagent('completed', [{ name: 'Read', args: { file_path: 'copy.md' }, status: 'success' }, { name: 'Grep', args: { pattern: '运行中' }, status: 'success' }],
        '统一用「运行中／已完成／失败」。'),
    })],
    ['agent-2', ended(6, 'Agent', {
      output: 'Async agent launched', args: { description: '深色截图比对' },
      agent: subagent('failed', [{ name: 'Bash', args: { command: 'npm run shots' }, status: 'error' }], '缺少截图 fixtures/dark/session.png'),
    })],
    ['agent-3', ended(8, 'Agent', {
      output: 'Async agent launched', args: { description: '窄屏复核' },
      agent: subagent('running', [{ name: 'Read', args: { file_path: 'narrow.md' }, status: 'running' }], '正在展开失败记录'),
    })],
    ['a1', { role: 'assistant', content: '已完成核对。' }],
  ];
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: rows.map(([, row]) => row), entryIds: rows.map(([id]) => id), oldestEntryId: rows[0][0], hasMore: false,
  } } }));
  let running = true;
  await page.route('**/api/agent/seed-pi/lease', route => route.fulfill({ json: { success: true, running } }));
  await page.addInitScript(fakePageStream);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: 'Pi 历史' }).click();
  await expect(page.getByText('实时事件已连接', { exact: false })).toBeVisible();
  const tools = page.getByRole('region', { name: '工具活动' });
  await expect(page.getByText('已完成核对。', { exact: true })).toBeVisible();
  const emit = (...frames: Frame[]) => page.evaluate(events => window.testToolStream.emit(events), frames);

  const read = tools.locator('details').filter({ hasText: '读取 docs/upgrade.md' });
  await read.locator('summary').click();
  const readArgs = read.getByLabel('调用参数');
  await expect(readArgs.locator('dt')).toHaveText(['path', 'limit']);
  await expect(readArgs.locator('dd')).toHaveText(['docs/upgrade.md', '40']);
  await expect(read.locator('.session-tool-name')).toHaveText('工具 read');
  await expect(tools.locator('summary').filter({ hasText: '运行 运行测试' })).toHaveCount(1);

  const edit = tools.locator('details[data-kind="edit"]').filter({ hasText: 'notes.md' });
  await expect(edit.locator('summary')).toContainText('文件编辑 · notes.md');
  await expect(edit.getByLabel('新增 1 行，删除 1 行')).toHaveText('+1 −1');
  await edit.locator('summary').click();
  const diff = edit.getByLabel('文件变更');
  await expect(diff.locator('[data-change="add"]')).toHaveText('+new line');
  await expect(diff.locator('[data-change="remove"]')).toHaveText('-old line');
  // The card names its one file, so its diff starts at the hunk; a multi-file patch keeps each file's headers.
  await expect(diff.locator('[data-change="meta"]')).toHaveCount(0);
  await expect(diff.locator('[data-change="hunk"]')).toHaveText('@@ -1,2 +1,2 @@');
  await expect(edit.getByLabel('调用参数')).toHaveCount(0);
  const write = tools.locator('details[data-kind="edit"]').filter({ hasText: 'new.md' });
  await expect(write.locator('summary')).toContainText('写入文件 · new.md');
  await expect(write.locator('.session-tool-delta')).toHaveText('写入 2 行');
  await expect(write.locator('.session-tool-delta [data-change]')).toHaveCount(0);
  const patch = tools.locator('details[data-kind="edit"]').filter({ hasText: '+2 −2' });
  await patch.locator('summary').click();
  const files = patch.getByLabel('文件变更');
  await expect(files.locator('[data-change="meta"]')).toHaveText(['--- a/a.md', '+++ b/a.md', '--- a/b.md', '+++ b/b.md']);
  await expect(files.locator('[data-change="add"]')).toHaveText(['+new a', '+new b']);
  await expect(files.locator('[data-change="remove"]')).toHaveText(['-old a', '-old b']);

  // The latest plan opens by itself and counts finished items.
  const plan = tools.locator('details[data-kind="plan"]');
  await expect(plan).toHaveAttribute('open', '');
  await expect(plan.locator('summary')).toContainText('计划任务');
  await expect(plan.locator('summary')).toContainText('1 / 3 已完成');
  await expect(plan.locator('li')).toHaveText(['核对状态文案已完成', '检查 360px 窗格进行中', '补录深色基线排队中']);

  const group = tools.getByRole('region', { name: '子 Agent' });
  await expect(group).toHaveCount(1);
  const agents = group.locator('details[data-kind="agent"]');
  await expect(agents).toHaveCount(3);
  const unfinished = agents.filter({ hasText: '窄屏复核' });
  // Loaded while a turn runs, a sub-agent saved as running is unconfirmed until the live turn reports on it.
  await expect(unfinished.locator('.session-tool-status')).toHaveText('结果未知');
  await expect(unfinished.locator('li')).toHaveText(['读取 narrow.md结果未知']);
  await emit({ type: 'subagent_update', toolCallId: 'agent-3', toolName: 'Agent', toolKey: key(8),
    agent: subagent('running', [{ name: 'Read', args: { file_path: 'narrow.md' }, status: 'running' }], '正在展开失败记录') });
  await expect(unfinished.locator('.session-tool-status')).toHaveText('运行中');
  await expect(unfinished.locator('li')).toHaveText(['读取 narrow.md运行中']);
  await expect(agents.first().locator('summary')).toContainText('文案核对');
  await expect(agents.first().locator('summary')).toContainText('工具调用 2 次');
  await expect(agents.first().locator('.session-tool-status')).toHaveText('已完成');
  await expect(agents.nth(1).locator('.session-tool-status')).toHaveText('失败');
  await agents.first().locator('summary').click();
  await expect(agents.first().locator('li')).toHaveText(['读取 copy.md已完成', '搜索 运行中已完成']);
  await expect(agents.first().getByLabel('子 Agent 结果')).toHaveText('统一用「运行中／已完成／失败」。');
  await expect(agents.first()).toContainText('general-purpose · Check the copy.');

  // A live sub-agent joins the transcript as its own group and follows its snapshots after the call ended.
  const live = { toolCallId: 'live-agent', toolName: 'Agent', toolKey: key(7) };
  const snapshot = (status: string, result?: string) => ({ status, toolCount: 1, tools: [{ name: 'Bash', args: { command: 'npm test' }, status: 'running' }], ...(result ? { result } : {}) });
  await emit({ type: 'agent_start' }, { type: 'tool_execution_start', ...live, args: { description: '后台复核', run_in_background: true } });
  const pending = tools.locator('details').filter({ hasText: '子 Agent · 后台复核' });
  await expect(pending).toHaveAttribute('data-state', 'running');
  await emit({ type: 'subagent_update', ...live, agent: snapshot('running') },
    { type: 'tool_execution_end', ...live, isError: false, result: { content: [{ type: 'text', text: 'Async agent launched' }] } });
  const liveAgent = tools.getByRole('region', { name: '子 Agent' }).last().locator('details');
  await expect(liveAgent.locator('summary')).toContainText('后台复核');
  await expect(liveAgent.locator('.session-tool-status')).toHaveText('运行中');
  await emit({ type: 'subagent_update', ...live, agent: snapshot('completed', 'Tests passed.') });
  await expect(liveAgent.locator('.session-tool-status')).toHaveText('已完成');
  await liveAgent.locator('summary').click();
  await expect(liveAgent.getByLabel('子 Agent 结果')).toHaveText('Tests passed.');
  await expect(liveAgent.locator('li')).toHaveText(['运行 npm test结果未知']);

  // Once the turn ends, a sub-agent still saved as running cannot report how it ended. The host has saved the
  // live sub-agent's call, as it saves every call of the turn.
  rows.push(['agent-live', ended(7, 'Agent', { output: 'Async agent launched', args: { description: '后台复核', run_in_background: true },
    agent: snapshot('completed', 'Tests passed.') })]);
  running = false;
  await emit({ type: 'agent_settled' });
  await expect(page.getByText('空闲', { exact: true })).toBeVisible();
  // The turn stopped on that call: the calls before the reply fold, the call after it shows under it.
  const process = page.getByRole('region', { name: '会话历史' }).locator('.session-process-toggle');
  await expect(process).toHaveAttribute('aria-expanded', 'false');
  await expect(liveAgent.locator('.session-tool-status')).toHaveText('已完成');
  await expect(unfinished).toHaveCount(0);
  await process.click();
  await expect(unfinished.locator('.session-tool-status')).toHaveText('结果未知');
  await expect(unfinished).toHaveAttribute('data-state', 'unknown');
  await expect(unfinished.locator('li')).toHaveText(['读取 narrow.md结果未知']);
  await expect(liveAgent.locator('.session-tool-status')).toHaveText('已完成');

  // A later turn cannot report on an earlier turn's background sub-agent either.
  running = true;
  await emit({ type: 'agent_start' });
  await expect(page.locator('.session-state')).toHaveText('运行中');
  await expect(unfinished.locator('.session-tool-status')).toHaveText('结果未知');
  await expect(unfinished).toHaveAttribute('data-state', 'unknown');
  await expect(liveAgent.locator('.session-tool-status')).toHaveText('已完成');
});
