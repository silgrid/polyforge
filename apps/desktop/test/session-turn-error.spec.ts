// carries: packages/ui/src/session/session-turns.ts, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/TurnActivity.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/useThreadScroll.ts, packages/ui/src/session/live/*, packages/ui/src/session/composer-state.ts, packages/ui/src/session/reading-position.ts, packages/ui/src/session/session-panel-props.ts, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/session-view.css, packages/contract/src/wire/client/wire.ts
import { test } from '@playwright/test';
import { errorRow, expect, expectErrorRow, failTurn, raw, reason, retry, send, working } from './session-turn-error.ts';
import { emit, fold, open, order, routeHistory, wakeLine } from './session-quiet.ts';
import { runningButton } from './running-popover.ts';

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

test('the retries count on the at-work line; the turn ends in its error row, which a reload keeps', async ({ page, request }, info) => {
  await open(page, /^Pi 历史/);
  await failTurn(page, request, async () => { await page.screenshot({ path: info.outputPath('retrying.png') }); });
  await expectErrorRow(page, info, 'live');
  await expect(fold(page).last()).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(async () => (await order(page)).slice(-2)).toEqual(['say:', 'notice']);
  await page.reload();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ }).click();
  await expectErrorRow(page, info, 'reload');
  await expect(fold(page).last()).toHaveAccessibleName(/1 次工具调用/);
  await expect(fold(page).last()).toHaveAttribute('aria-expanded', 'false');
});

const wrote = { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '写到一半' }] } };

for (const [name, id] of [['Pi', 'seed-pi'], ['Claude', 'seed-claude']] as const) {
  test(`${name}: a retry that writes takes the count off the at-work line, and its turn has no error row`, async ({ page, request }) => {
    await open(page, new RegExp(`^${name} 历史`));
    await send(page, '再试一次');
    await emit(request, id, wrote);
    if (name === 'Pi') await retry(request, id, 1);
    else await emit(request, id, { type: 'auto_retry_start', attempt: 1, maxAttempts: 3 });
    await expect(working(page)).toHaveText('服务出错，正在重试（第 1 次，共 3 次）');
    await emit(request, id, { type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } });
    await expect(working(page)).toContainText('思考中');
    expect((await request.post('/__fixture/release', { data: { id } })).ok()).toBe(true);
    await expect(page.locator('.session-state')).toHaveText('空闲');
    await expect(errorRow(page)).toHaveCount(0);
  });
}

test('progress of a background sub-agent leaves the retry on the at-work line', async ({ page, request }) => {
  await open(page, /^Pi 历史/);
  await send(page, '再试一次');
  await emit(request, 'seed-pi', wrote);
  await retry(request, 'seed-pi', 1);
  await expect(working(page)).toHaveText('服务出错，正在重试（第 1 次，共 3 次）');
  await emit(request, 'seed-pi', { type: 'subagent_update', toolCallId: 'agent-1', toolName: 'Agent',
    agent: { status: 'running', toolCount: 1, tools: [], background: true } });
  await emit(request, 'seed-pi', { type: 'background_task', taskId: 'agent-1', kind: 'agent', label: '检查代码', status: 'running' });
  await expect(runningButton(page)).toBeVisible();
  await expect(working(page)).toHaveText('服务出错，正在重试（第 1 次，共 3 次）');
});

test('a turn that background work woke shows its error beside the wake\'s line, which still names what woke it', async ({ page }) => {
  const notice = (text: string, source: string) => ({ role: 'notice', source, content: [{ type: 'text', text }] });
  await routeHistory(page, 'seed-pi', () => [
    ['u', { role: 'user', content: '跑一下构建' }],
    ['a', { role: 'assistant', content: [{ type: 'text', text: '回复 1' }] }],
    ['n', notice('Background task `c8ac0b73` succeeded\ncommand: npm run build · exit code 0 · duration 30.0s', 'background_task')],
    ['e', notice(`${reason}\n${raw}`, 'error')],
  ]);
  await open(page, /^Pi 历史/);
  await expect(errorRow(page)).toBeVisible();
  await expect(wakeLine(page)).toHaveAccessibleName(/^过程详情：\s*后台任务已完成$/);
  await expect.poll(() => order(page)).toEqual(['user', 'head', 'say:回复 1', 'wake', 'notice']);
});

test('a turn truncated at the output limit shows the truncation notice on the session page', async ({ page }, info) => {
  await routeHistory(page, 'seed-pi', () => [
    ['u', { role: 'user', content: '按方案实现并写入改动说明' }],
    ['a', { role: 'assistant', model: 'glm-5.3', provider: 'zai', content: [{ type: 'thinking', thinking: '先逐条梳理改动范围与边界条件，再核对现有协议实现……' }] }],
    ['e', { role: 'notice', source: 'error', content: [{ type: 'text', text: '没做完：输出到上限被截断。说一声「继续」就接着做。' }] }],
  ]);
  await open(page, /^Pi 历史/);
  const row = errorRow(page);
  await expect(row).toHaveCount(1);
  await expect(row).toBeVisible();
  await expect(row.locator('.session-notice-title')).toHaveText('模型错误：没做完：输出到上限被截断。说一声「继续」就接着做。');
  await expect(row.locator('.session-notice-toggle')).toBeDisabled();
  await page.screenshot({ path: info.outputPath('truncated-turn.png') });
});
