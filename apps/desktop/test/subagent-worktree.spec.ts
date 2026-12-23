// carries: packages/ui/src/session/SubagentWorktree.tsx, packages/ui/src/session/subagent-worktree.css, packages/ui/src/session/SessionRunningDetail.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/SessionRunningList.tsx, packages/ui/src/session/SessionPopover.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/contract/src/wire/client/contract.ts, packages/contract/src/wire/client/wire.ts, packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts, packages/ui/src/session/connection/index.ts
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { runningButton, runningCount, runningList } from './running-popover.ts';

// SA4: a Pi sub-agent started with `isolation: "worktree"` — its worktree (branch, path, state, what it holds) in the
// detail drawer and on its card, and 「移除 worktree」 once it ended and kept one. The fixture plays the host's
// `…/background/<agentId>/worktree` (fixture.mjs).
const key = (n: number) => `00000000-0000-4000-8000-${String(700 + n).padStart(12, '0')}`;
const agentDrawer = (page: Page) => page.getByRole('dialog', { name: '子 Agent 详情' });
const emit = (request: APIRequestContext, event: object) => request.post('/__fixture/emit', { data: { id: 'seed-pi', event } });

const agentId = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const path = '/workspace/.polyforge-worktrees/app-7a1b2c3d';
const branch = 'polyforge/agent-7a1b2c3d';
const base = 'a'.repeat(40);
const changes = { commits: 1, dirty: 1, untracked: 1, files: 2, insertions: 12, deletions: 3,
  stat: ' src/app.ts | 10 +++++++---\n README.md  |  5 ++++-\n 2 files changed, 12 insertions(+), 3 deletions(-)\nuntracked: notes.md' };

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

async function seed(request: APIRequestContext, data: object) {
  expect((await request.post('/__fixture/background', { data: { id: 'seed-pi', ...data } })).ok()).toBe(true);
}

async function openRunning(page: Page) {
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密钥').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  await page.getByLabel('消息', { exact: true }).fill('隔离着改一下');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');
}

test('the drawer of an isolated sub-agent shows its worktree; once it ended and kept it, 移除 worktree asks first and removes it', async ({ page, request }) => {
  await openRunning(page);
  const identity = { toolCallId: 'call-1', toolName: 'Agent', toolKey: key(1) };
  await emit(request, { type: 'tool_execution_start', ...identity, args: { description: '隔离改动', prompt: '改 src/app.ts', isolation: 'worktree', run_in_background: true } });
  await emit(request, { type: 'tool_execution_end', ...identity, isError: false, result: { content: [{ type: 'text', text: 'Started background agent' }] } });
  const task = { taskId: agentId, kind: 'agent', label: '隔离改动', status: 'running', startedAt: Date.now() - 5_000, toolKey: key(1), detail: 'transcript',
    steerable: true, worktree: { path, branch, state: 'active' } };
  await seed(request, { task, transcript: { messages: [] }, worktree: { agentId, path, branch, base, state: 'active', changes: { commits: 0, dirty: 0, untracked: 0, files: 0, insertions: 0, deletions: 0, stat: '' } } });

  await (await runningList(page)).getByRole('button').click();
  const drawer = agentDrawer(page);
  const panel = drawer.getByRole('region', { name: '隔离 worktree' });
  await expect(panel.locator('dd')).toHaveText([branch, path, '子 Agent 正在其中工作', '无改动']);
  await expect(panel.getByRole('button', { name: '移除 worktree' })).toHaveCount(0);

  // It ends with changes: the host keeps the worktree; the drawer reads it again.
  await seed(request, { task: { ...task, status: 'completed', steerable: undefined, worktree: { path, branch, state: 'kept' } },
    worktree: { agentId, path, branch, base, state: 'kept', changes } });
  await expect(panel.locator('dd')).toHaveText([branch, path, '已保留（有改动）', '2 个文件 +12 −3，未跟踪文件 1 个，分支上 1 个提交']);
  await expect(panel.getByRole('region', { name: 'worktree 改动统计' }).or(panel.getByLabel('worktree 改动统计'))).toContainText('src/app.ts | 10 +++++++---');

  const remove = panel.getByRole('button', { name: '移除 worktree' });
  await remove.click();
  const confirm = panel.getByRole('group', { name: '确认移除 worktree' });
  await expect(confirm).toContainText('其中未提交的改动会一并删除；分支上有提交时保留分支。');
  await confirm.getByRole('button', { name: '取消' }).click();
  await expect(confirm).toHaveCount(0);
  await remove.click();
  const posted = page.waitForRequest(req => /\/background\/[^/]+\/worktree$/.test(req.url()) && req.method() === 'POST');
  await panel.getByRole('button', { name: '确认移除' }).click();
  expect((await posted).postDataJSON()).toEqual({ action: 'remove' });
  await expect(panel.getByRole('status')).toHaveText(`已移除 worktree，分支 ${branch} 已删除。`);
  await expect(panel.locator('dd')).toHaveText([branch, path, '已移除']);
  await expect(panel.getByRole('button', { name: '移除 worktree' })).toHaveCount(0);
});

test('a background isolated Agent card shows the worktree when opened; a removal the host refuses says why', async ({ page, request }) => {
  await openRunning(page);
  const identity = { toolCallId: 'call-2', toolName: 'Agent', toolKey: key(2) };
  await seed(request, { task: { taskId: agentId, kind: 'agent', label: '隔离改动', status: 'completed', toolKey: key(2), detail: 'transcript' },
    worktree: { agentId, path, branch, base, state: 'kept', changes }, worktreeRefusal: '没有移除 worktree：git could not remove the worktree: locked' });
  await emit(request, { type: 'tool_execution_start', ...identity, args: { description: '隔离改动', prompt: '改 src/app.ts', isolation: 'worktree', run_in_background: true } });
  await emit(request, { type: 'tool_execution_end', ...identity, isError: false, worktree: { agentId, path, branch, state: 'active' },
    result: { content: [{ type: 'text', text: 'Started background agent' }] } });

  const cardElement = page.locator(`[data-tool-key="${key(2)}"]`);
  await expect(cardElement).toBeVisible();
  const reads = () => page.evaluate(() => performance.getEntriesByType('resource').filter(entry => /\/worktree$/.test(entry.name)).length);
  // Folded, the card reads nothing; opened, it reads the worktree once.
  expect(await reads()).toBe(0);
  await cardElement.locator('summary').click();
  const panel = cardElement.getByRole('region', { name: '隔离 worktree' });
  await expect(panel.locator('dd')).toHaveText([branch, path, '已保留（有改动）', '2 个文件 +12 −3，未跟踪文件 1 个，分支上 1 个提交']);
  expect(await reads()).toBe(1);
  await panel.getByRole('button', { name: '移除 worktree' }).click();
  await panel.getByRole('button', { name: '确认移除' }).click();
  await expect(panel.getByRole('alert')).toHaveText('没有移除 worktree：git could not remove the worktree: locked');
  await expect(panel.locator('dd').nth(2)).toHaveText('已保留（有改动）');
  await expect(panel.getByRole('button', { name: '移除 worktree' })).toBeVisible();
});

// Owner 12-02: deleting a session whose sub-agents kept worktrees lists them (branch and path) in the confirmation and
// offers 「同时移除这 N 个子代理工作树」, unchecked; checked, the delete asks the host to remove them first.
test('deleting a session lists its kept worktrees and removes them only when asked', async ({ page, request }) => {
  const second = { agentId: '8b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e', path: '/workspace/.polyforge-worktrees/app-8b2c3d4e', branch: 'polyforge/agent-8b2c3d4e' };
  const seedKept = async (refusal?: string) => {
    for (const [n, worktree] of [[1, { agentId, path, branch }], [2, second]] as const) {
      await seed(request, { task: { taskId: worktree.agentId, kind: 'agent', label: `隔离 ${n}`, status: 'completed', toolKey: key(10 + n), detail: 'transcript' },
        worktree: { ...worktree, base, state: 'kept', changes }, worktreeRefusal: n === 2 ? refusal ?? null : null });
    }
  };
  await seedKept();
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密钥').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  const rail = page.getByRole('complementary', { name: '会话导航' });
  const openDelete = async () => {
    const summary = rail.locator('summary[aria-label="Pi 历史 会话菜单"]');
    await rail.locator('.shell-session-item').filter({ has: page.locator('summary[aria-label="Pi 历史 会话菜单"]') }).hover();
    await summary.click();
    await rail.getByRole('menu', { name: 'Pi 历史 会话菜单' }).getByRole('menuitem', { name: '删除', exact: true }).click();
    return page.getByRole('dialog', { name: '删除会话' });
  };
  const deletes: string[] = [];
  page.on('request', item => { if (item.method() === 'POST' && /\/api\/sessions\/[^/]+\/delete/.test(item.url())) deletes.push(new URL(item.url()).search); });

  let confirm = await openDelete();
  const list = confirm.getByRole('list', { name: '保留的子代理工作树' });
  await expect(list.getByRole('listitem')).toHaveText([`${branch}${path}`, `${second.branch}${second.path}`]);
  const removeToo = confirm.getByRole('checkbox', { name: '同时移除这 2 个子代理工作树' });
  await expect(removeToo).not.toBeChecked();
  await expect(confirm).toContainText('不勾选时它们留在主机上，之后只能在终端里用 git worktree remove 移除。');
  await confirm.getByRole('button', { name: '取消', exact: true }).click();

  // Checked, but the host refuses one: the session stays, the reason shows.
  const refusal = 'git could not remove the worktree: locked';
  await seedKept(refusal);
  confirm = await openDelete();
  await confirm.getByRole('checkbox', { name: '同时移除这 2 个子代理工作树' }).check();
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  // The refusal stays in the dialog (dev.30 CU8 (c)): its choice is still there to change, and the key works again.
  await expect(confirm.getByRole('alert')).toContainText(`会话未删除：没有移除 worktree：${refusal}`);
  await expect(confirm.getByRole('checkbox', { name: '同时移除这 2 个子代理工作树' })).toBeChecked();
  await expect(confirm.getByRole('button', { name: '删除', exact: true })).toBeEnabled();
  await expect(page.locator('.desktop-toast')).toHaveCount(0);
  expect(deletes).toEqual(['?worktrees=remove']);
  await confirm.getByRole('button', { name: '取消', exact: true }).click();
  await expect(rail.getByRole('button', { name: 'Pi 历史 Pi', exact: true })).toBeVisible();

  // Checked: both go with the session.
  await seedKept();
  confirm = await openDelete();
  await confirm.getByRole('checkbox', { name: '同时移除这 2 个子代理工作树' }).check();
  await confirm.getByRole('button', { name: '删除', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  expect(deletes).toEqual(['?worktrees=remove', '?worktrees=remove']);
  await expect(rail.getByRole('button', { name: 'Pi 历史 Pi', exact: true })).toHaveCount(0);
});

test('deleting a session without kept worktrees, or leaving them, asks as before', async ({ page, request }) => {
  await seed(request, { task: { taskId: agentId, kind: 'agent', label: '隔离', status: 'completed', toolKey: key(20), detail: 'transcript' },
    worktree: { agentId, path, branch, base, state: 'kept', changes } });
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '主机设置' });
  await settings.getByLabel('主机密钥').fill('fixture-secret');
  await settings.getByRole('button', { name: '连接', exact: true }).click();
  const rail = page.getByRole('complementary', { name: '会话导航' });
  const deletes: string[] = [];
  page.on('request', item => { if (item.method() === 'POST' && /\/api\/sessions\/[^/]+\/delete/.test(item.url())) deletes.push(new URL(item.url()).pathname + new URL(item.url()).search); });
  for (const title of ['Claude 历史', 'Pi 历史']) {
    const summary = rail.locator(`summary[aria-label="${title} 会话菜单"]`);
    await rail.locator('.shell-session-item').filter({ has: page.locator(`summary[aria-label="${title} 会话菜单"]`) }).hover();
    await summary.click();
    await rail.getByRole('menu', { name: `${title} 会话菜单` }).getByRole('menuitem', { name: '删除', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: '删除会话' });
    if (title === 'Pi 历史') await expect(confirm.getByRole('checkbox', { name: '同时移除这 1 个子代理工作树' })).not.toBeChecked();
    else {
      await expect(confirm).toContainText('删除会话「Claude 历史」？');
      await expect(confirm.getByRole('checkbox')).toHaveCount(0);
    }
    await confirm.getByRole('button', { name: '删除', exact: true }).click();
    await expect(confirm).toHaveCount(0);
  }
  expect(deletes).toEqual(['/api/sessions/seed-claude/delete', '/api/sessions/seed-pi/delete']);
});
