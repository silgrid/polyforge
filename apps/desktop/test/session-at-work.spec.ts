// carries: packages/ui/src/session/TurnActivity.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css, packages/contract/src/wire/client/wire.ts
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { emit, open } from './session-quiet.ts';
import { raw, retry, send } from './session-turn-error.ts';

// While a turn runs and waits for no answer, the bottom line names what it is at and for how long: the call it waits
// for (description first; several name the last started and count the rest), a reply being written, or a retry; not a
// background sub-agent, and nothing once an answer is awaited or the turn ends.

const line = (page: Page) => page.locator('.session-working');
const call = (n: number, toolName: string, args: Record<string, unknown>, more: Record<string, unknown> = {}) =>
  ({ toolCallId: `work-${n}`, toolName, toolKey: `00000000-0000-4000-8000-${String(700 + n).padStart(12, '0')}`, args, ...more });

async function endCall(request: APIRequestContext, n: number, toolName: string) {
  await emit(request, 'seed-pi', { type: 'tool_execution_end', toolCallId: `work-${n}`, toolName,
    toolKey: `00000000-0000-4000-8000-${String(700 + n).padStart(12, '0')}`, isError: false, result: { content: [{ type: 'text', text: 'ok' }] } });
}

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('a running command is named by its description and its time goes on', async ({ page, request }) => {
  await open(page, /^Pi 历史/);
  await send(page, '重打一个包');
  const startedAt = Date.now() - 80_000;
  await emit(request, 'seed-pi', { type: 'tool_execution_start', ...call(1, 'Bash', {
    command: 'cd /tmp/clean && ./build-android.sh --release', description: '从干净目录重打安卓包', run_in_background: false }, { startedAt }),
  });
  await expect(line(page)).toContainText('正在运行：从干净目录重打安卓包');
  await expect(line(page)).not.toContainText('build-android.sh');
  await expect(line(page)).toContainText(' · 1 分 20 秒');
  // The time is counted from the start event's startedAt and keeps going.
  await expect.poll(async () => (await line(page).textContent()) ?? '', { timeout: 5_000 }).toMatch(/1 分 2[12] 秒/);
  await endCall(request, 1, 'Bash');
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(line(page)).toHaveCount(0);
});

test('a command without a description, a read, a sub-agent and another tool are each named', async ({ page, request }) => {
  await open(page, /^Pi 历史/);
  await send(page, '看看各处');
  // A command with no description is named by its command text.
  await emit(request, 'seed-pi', { type: 'tool_execution_start', ...call(1, 'Bash', { command: 'npm test -- --run' }, { startedAt: Date.now() - 3_000 }) });
  await expect(line(page)).toContainText('正在运行：npm test -- --run');
  await endCall(request, 1, 'Bash');
  // A read is named by the file it reads.
  await emit(request, 'seed-pi', { type: 'tool_execution_start', ...call(2, 'Read', { file_path: 'src/app.ts' }, { startedAt: Date.now() - 3_000 }) });
  await expect(line(page)).toContainText('正在读取：src/app.ts');
  await endCall(request, 2, 'Read');
  // A sub-agent the turn waits for is named by its description.
  await emit(request, 'seed-pi', { type: 'tool_execution_start', ...call(3, 'Agent', { description: '核对文案', prompt: 'Check.' }, { startedAt: Date.now() - 3_000 }) });
  await expect(line(page)).toContainText('正在等子 Agent：核对文案');
  await endCall(request, 3, 'Agent');
  // Another known tool uses its card's verb; an unknown one says the tool's name.
  await emit(request, 'seed-pi', { type: 'tool_execution_start', ...call(4, 'Write', { file_path: 'notes.md', content: 'x' }, { startedAt: Date.now() - 3_000 }) });
  await expect(line(page)).toContainText('正在写入：notes.md');
  await endCall(request, 4, 'Write');
  await emit(request, 'seed-pi', { type: 'tool_execution_start', ...call(5, 'mcp__docs__lookup', { query: 'x' }, { startedAt: Date.now() - 3_000 }) });
  await expect(line(page)).toContainText('正在用 mcp__docs__lookup');
  await endCall(request, 5, 'mcp__docs__lookup');
});

test('several calls at once name the last and count them', async ({ page, request }) => {
  await open(page, /^Pi 历史/);
  await send(page, '一起跑几个');
  await emit(request, 'seed-pi', { type: 'tool_execution_start', ...call(1, 'Bash', { description: '先跑的' }, { startedAt: Date.now() - 10_000 }) });
  await emit(request, 'seed-pi', { type: 'tool_execution_start', ...call(2, 'Read', { file_path: 'b.ts' }, { startedAt: Date.now() - 6_000 }) });
  await emit(request, 'seed-pi', { type: 'tool_execution_start', ...call(3, 'Bash', { description: '最后跑的' }, { startedAt: Date.now() - 2_000 }) });
  await expect(line(page)).toContainText('正在运行：最后跑的');
  await expect(line(page)).toContainText('等 3 项');
  await expect(line(page)).toContainText(/\d+ 秒/);
  // The earlier one's name is not the one named.
  await expect(line(page)).not.toContainText('先跑的');
  await endCall(request, 3, 'Bash');
  await expect(line(page)).toContainText('正在读取：b.ts');
  await expect(line(page)).toContainText('等 2 项');
  await endCall(request, 2, 'Read');
  await expect(line(page)).toContainText('正在运行：先跑的');
  await expect(line(page)).not.toContainText('等 1 项');
  await endCall(request, 1, 'Bash');
});

test('a reply being written says so', async ({ page }) => {
  await open(page, /^Pi 历史/);
  await send(page, '写一段回复');
  // The fixture streams the reply's text at once: the line says it writes a reply, with no time beside it.
  await expect(line(page)).toContainText('正在回复');
  await expect(line(page).locator('.session-working-detail')).toHaveCount(0);
});

test('no line while an answer is awaited nor after the turn', async ({ page, request }) => {
  await open(page, /^Pi 历史/);
  await send(page, '问一下再做');
  await emit(request, 'seed-pi', { type: 'tool_execution_start', ...call(1, 'Bash', { command: 'rm -rf build' }, { startedAt: Date.now() - 1_000 }) });
  await expect(line(page)).toContainText('正在运行：rm -rf build');
  const dialog = { id: 'permission-1', method: 'confirm', title: '允许删除吗？', message: 'rm -rf build' };
  expect((await request.post('/__fixture/dialog', { data: { id: 'seed-pi', dialog } })).ok()).toBe(true);
  await expect(page.getByText(dialog.title, { exact: true })).toBeVisible();
  await expect(line(page)).toHaveCount(0);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state')).toHaveText('空闲');
  await expect(line(page)).toHaveCount(0);
});

test('a background sub-agent is not what the turn waits for', async ({ page, request }) => {
  await open(page, /^Pi 历史/);
  await send(page, '后台核对');
  const agent = { toolCallId: 'work-9', toolName: 'Agent', toolKey: '00000000-0000-4000-8000-000000000709' };
  await emit(request, 'seed-pi', { type: 'tool_execution_start', ...agent, args: { description: '后台复核', prompt: 'Check.', run_in_background: true } });
  await emit(request, 'seed-pi', { type: 'subagent_update', ...agent, agent: { status: 'running', toolCount: 0, tools: [], background: true, agentId: 'agent-9' } });
  await emit(request, 'seed-pi', { type: 'tool_execution_end', ...agent, isError: false,
    result: { content: [{ type: 'text', text: 'Async agent launched successfully.\nagentId: agent-9' }] } });
  expect((await request.post('/__fixture/background', { data: { id: 'seed-pi', task: { taskId: 'agent-9', kind: 'agent', label: '后台复核',
    status: 'running', toolKey: agent.toolKey, startedAt: Date.now() - 5_000 } } })).ok()).toBe(true);
  // Progress of a sub-agent whose call the page never saw is not waited for either.
  await emit(request, 'seed-pi', { type: 'subagent_update', toolCallId: 'ghost', toolName: 'Agent', toolKey: '00000000-0000-4000-8000-000000000710',
    agent: { status: 'running', toolCount: 1, tools: [], background: true, agentId: 'ghost-1', startedAt: Date.now() - 5_000 } });
  await expect(page.getByRole('button', { name: /后台：2 个子 Agent 或任务在运行/ })).toBeVisible();
  await expect(line(page)).toContainText('正在回复');
  await expect(line(page)).not.toContainText('正在等子 Agent');
  await expect(line(page)).not.toContainText('Agent');
});

test('a replayed background sub-agent is not waited for, while a foreground one is', async ({ page, request }) => {
  await open(page, /^Pi 历史/);
  await send(page, '后台核对');
  // What a watch that joins later receives for a background sub-agent whose call already ended: its call's start and
  // the sub-agent's snapshot, and no end event.
  const agentKey = '00000000-0000-4000-8000-000000000719';
  const agent = { toolCallId: 'f1-agent', toolName: 'Agent', toolKey: agentKey };
  const startedAt = Date.now() - 300_000;
  await emit(request, 'seed-pi', { type: 'tool_execution_start', ...agent,
    args: { description: '后台复核', prompt: 'Check.', run_in_background: true }, startedAt });
  await emit(request, 'seed-pi', { type: 'subagent_update', ...agent,
    agent: { status: 'running', toolCount: 0, tools: [], background: true, agentId: 'agent-9', startedAt } });
  expect((await request.post('/__fixture/background', { data: { id: 'seed-pi', task: { taskId: 'agent-9', kind: 'agent', label: '后台复核',
    status: 'running', toolKey: agentKey, startedAt } } })).ok()).toBe(true);
  // It is not named as what the turn waits for, even while another call runs: not counted in 等 N 项 either.
  await emit(request, 'seed-pi', { type: 'tool_execution_start', ...call(1, 'Read', { file_path: 'src/app.ts' }, { startedAt: Date.now() - 1_000 }) });
  await expect(line(page)).toContainText('正在读取：src/app.ts');
  await expect(line(page)).not.toContainText('正在等子 Agent');
  await expect(line(page)).not.toContainText('等 2 项');
  await endCall(request, 1, 'Read');
  await expect(line(page)).not.toContainText('正在等子 Agent');
  // A foreground sub-agent replayed the same way (its call is still running) is what the turn waits for.
  const frontKey = '00000000-0000-4000-8000-000000000720';
  const front = { toolCallId: 'f1-front', toolName: 'Agent', toolKey: frontKey };
  const frontAt = Date.now() - 80_000;
  await emit(request, 'seed-pi', { type: 'tool_execution_start', ...front, args: { description: '前台核对', prompt: 'Check.' }, startedAt: frontAt });
  await emit(request, 'seed-pi', { type: 'subagent_update', ...front,
    agent: { status: 'running', toolCount: 0, tools: [], agentId: 'agent-10', startedAt: frontAt } });
  await expect(line(page)).toContainText('正在等子 Agent：前台核对');
});

test('a retry shows no time', async ({ page, request }) => {
  await open(page, /^Pi 历史/);
  await send(page, '再试一次');
  await retry(request, 'seed-pi', 1);
  await expect(line(page)).toHaveText('服务出错，正在重试（第 1 次，共 3 次）');
  await expect(line(page).locator('.session-working-detail')).toHaveCount(0);
  await expect(line(page)).not.toContainText(/\d+ 秒/);
});

test('a retry is named instead of the command still running', async ({ page, request }) => {
  await open(page, /^Pi 历史/);
  await send(page, '边跑边重试');
  await emit(request, 'seed-pi', { type: 'tool_execution_start', ...call(1, 'Bash', { command: 'npm test' }, { startedAt: Date.now() - 80_000 }) });
  await expect(line(page)).toContainText('正在运行：npm test');
  // Only the announcement: the turn's new start, which retry() sends too, ends the calls.
  await emit(request, 'seed-pi', { type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2_000, errorMessage: raw });
  await expect(line(page)).toHaveText('服务出错，正在重试（第 1 次，共 3 次）');
  await expect(line(page).locator('.session-working-detail')).toHaveCount(0);
});
