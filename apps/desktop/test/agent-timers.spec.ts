// carries: packages/ui/src/session/agents/page/AgentTimers.tsx, packages/ui/src/session/agents/page/AgentTimerDialog.tsx, packages/ui/src/session/agents/page/AgentSettings.tsx, packages/ui/src/session/agents/page/AgentDetail.tsx, packages/ui/src/session/agents/page/AgentsPage.tsx, packages/ui/src/session/agents/page/agents-page.css, packages/ui/src/session/agents/agents.ts, packages/ui/src/session/SessionRows.tsx, packages/ui/src/session/SessionMessage.tsx, packages/ui/src/kit/format.ts, packages/ui/src/kit/requests/page-client.ts
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { button, changes, content, detail, main, notes, open, opens, row, spaces, world } from './agents-fixture.ts';
import { signIn } from './page-fixture.ts';

function expectedClock(at: number, zone: string) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
}

const timerSwitch = (page: Page) => detail(page).getByRole('switch', { name: /^定时启动/ });
const timerItems = (page: Page) => detail(page).locator('.agents-timers > li');

test('enabling timers adds, persists, pauses, edits, validates, and deletes a weekly timer with browser timezone', async ({ page }) => {
  await open(page, { agents: [opens, notes], workspaces: spaces });
  const browserZone = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const sent = changes(page);

  await row(page, '代审').click();
  await expect(row(page, '代审').getByText('定时', { exact: true })).toHaveCount(0);
  await timerSwitch(page).check();
  await expect(detail(page).getByText('暂无定时器。')).toBeVisible();
  await expect(row(page, '代审').getByText('定时', { exact: true })).toHaveCount(0);

  await button(page, '＋ 加一个').click();
  const dialog = page.getByRole('dialog', { name: '新增定时器 · 代审' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: '那时说的一句话' })).toHaveValue('看一下当前分支。');

  await dialog.getByRole('button', { name: '每周几', exact: true }).click();
  for (const day of ['一', '三', '五']) await dialog.getByRole('button', { name: day, exact: true }).click();
  await expect(dialog.getByText('请至少选择一天。')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled();

  await dialog.getByRole('button', { name: '一', exact: true }).click();
  await dialog.getByRole('button', { name: '四', exact: true }).click();
  await dialog.getByRole('combobox', { name: '小时', exact: true }).selectOption('07');
  await dialog.getByRole('combobox', { name: '分钟', exact: true }).selectOption('30');
  await dialog.getByRole('combobox', { name: '在哪个工作空间', exact: true }).selectOption('/fixture/work');
  await dialog.getByRole('combobox', { name: '在哪个项目', exact: true }).selectOption('gmi/网关');
  await expect(dialog.getByRole('textbox', { name: '那时说的一句话' })).toHaveValue('看限流配置。');

  await dialog.getByRole('textbox', { name: '那时说的一句话' }).fill('   ');
  await expect(dialog.getByText('请填写到点要发送的内容。')).toBeVisible();
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled();

  await dialog.getByRole('textbox', { name: '那时说的一句话' }).fill('每周核对限流和依赖');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  const savedReq = sent.findLast(item => item.action === 'timers');
  expect(savedReq).toMatchObject({
    action: 'timers',
    id: 'opens',
    on: true,
    timers: [expect.objectContaining({
      at: '07:30',
      days: [1, 4],
      zone: browserZone,
      workspace: '/fixture/work',
      project: 'gmi/网关',
      text: '每周核对限流和依赖',
    })],
  });

  const item = timerItems(page).first();
  await expect(item).toContainText('每周一、四 07:30 · gmi-ws · 网关');
  await expect(item).toContainText('每周核对限流和依赖');
  await expect(item).toContainText(/下次 .+ 07:30/);
  await expect(item).toContainText('尚未运行');
  await expect(row(page, '代审').getByText('定时', { exact: true })).toBeVisible();

  await page.reload();
  await row(page, '代审').click();
  await expect(timerItems(page).first()).toContainText('每周一、四 07:30 · gmi-ws · 网关');
  await expect(row(page, '代审').getByText('定时', { exact: true })).toBeVisible();

  await timerItems(page).first().getByRole('button', { name: '暂停', exact: true }).click();
  await expect(timerItems(page).first()).toContainText('已暂停');
  await timerItems(page).first().getByRole('button', { name: '恢复', exact: true }).click();
  await expect(timerItems(page).first()).toContainText(/下次 .+ 07:30/);

  await timerItems(page).first().getByRole('button', { name: '编辑', exact: true }).click();
  const editDialog = page.getByRole('dialog', { name: '编辑定时器 · 代审' });
  await editDialog.getByRole('button', { name: '每天', exact: true }).click();
  await editDialog.getByRole('combobox', { name: '小时', exact: true }).selectOption('10');
  await editDialog.getByRole('combobox', { name: '分钟', exact: true }).selectOption('15');
  await editDialog.getByRole('textbox', { name: '那时说的一句话' }).fill('每天核对配置');
  await editDialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(timerItems(page).first()).toContainText('每天 10:15 · gmi-ws · 网关');
  await expect(timerItems(page).first()).toContainText('每天核对配置');

  await detail(page).locator('.agents-detail-head').getByRole('button', { name: '删除', exact: true }).click();
  const deleteAgentDialog = page.getByRole('dialog', { name: '删除「代审」？' });
  await expect(deleteAgentDialog).toContainText('定时器');
  await deleteAgentDialog.getByRole('button', { name: '取消', exact: true }).click();

  await timerSwitch(page).uncheck();
  await expect(timerItems(page)).toHaveCount(0);
  await expect(row(page, '代审').getByText('定时', { exact: true })).toHaveCount(0);
  await timerSwitch(page).check();
  await expect(timerItems(page)).toHaveCount(1);
  await expect(row(page, '代审').getByText('定时', { exact: true })).toBeVisible();

  await timerItems(page).first().getByRole('button', { name: '删除', exact: true }).click();
  const delDialog = page.getByRole('dialog', { name: '删除这条定时器？' });
  await expect(delDialog).toContainText('已创建的会话不受影响。');
  await delDialog.getByRole('button', { name: '删除', exact: true }).click();
  await expect(timerItems(page)).toHaveCount(0);
  await expect(row(page, '代审').getByText('定时', { exact: true })).toHaveCount(0);
});

test('every last-run state renders and opens its session; duty, ask, deregistered workspace, editor, and liaison behave as specified', async ({ page }) => {
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const otherZone = localZone === 'America/New_York' ? 'Asia/Shanghai' : 'America/New_York';
  const now = Date.now();
  const next = now + 3_600_000;
  const goneLastAt = now - 24 * 3_600_000;
  const dutyAgent = { id: 'duty', name: '值班看护', note: '盯着告警', prompt: '值守。', onDuty: true, access: 'guard' };
  const askAgent = { id: 'asker', name: '发版助手', note: '每步先问', prompt: '先问。', access: 'ask' };

  await open(page, {
    agents: [notes, dutyAgent, askAgent],
    workspaces: spaces,
    sessions: [
      { id: 's-done', name: '已完成会话', harness: 'claude', cwd: '/fixture/work', agent: { id: 'notes', name: '整理发布说明' }, timed: true },
      { id: 's-busy', name: '在做会话', harness: 'claude', cwd: '/fixture/work', agent: { id: 'notes', name: '整理发布说明' }, timed: true, running: true },
      { id: 's-wait', name: '等你回答会话', harness: 'claude', cwd: '/fixture/work', agent: { id: 'notes', name: '整理发布说明' }, timed: true, awaiting: true },
      { id: 's-stop', name: '停下会话', harness: 'claude', cwd: '/fixture/work', agent: { id: 'notes', name: '整理发布说明' }, timed: true },
      { id: 's-running', name: '上一次还在跑', harness: 'claude', cwd: '/fixture/work', agent: { id: 'notes', name: '整理发布说明' }, timed: true, running: true },
      { id: 's-duty', name: '值班看护', harness: 'claude', cwd: '/fixture/work', agent: { id: 'duty', name: '值班看护' } },
    ],
    agentTimers: {
      notes: {
        on: true,
        timers: [
          { id: 't-done', at: '09:00', zone: localZone, workspace: '/fixture/work', project: 'gmi/polyforge', text: '完成的任务', next, last: { at: now - 30 * 60_000, text: '已完成', session: 's-done' } },
          { id: 't-busy', at: '10:00', zone: localZone, workspace: '/fixture/work', project: 'gmi/网关', text: '在做的任务', next, last: { at: now - 20 * 60_000, text: '在做', session: 's-busy' } },
          { id: 't-wait', at: '11:00', zone: localZone, workspace: '/fixture/site', project: 'default/polyforge', text: '等回答的任务', next, last: { at: now - 15 * 60_000, text: '等你回答', session: 's-wait' } },
          { id: 't-stop', at: '12:00', zone: localZone, workspace: '/fixture/notes', text: '停下的任务', next, last: { at: now - 10 * 60_000, text: '停下了没做完', session: 's-stop' } },
          { id: 't-gone', at: '13:00', zone: otherZone, workspace: '/fixture/deleted-dir', text: '已删会话的任务', next, last: { at: goneLastAt } },
          { id: 't-off', at: '07:30', days: [1, 4], zone: localZone, workspace: '/fixture/work', project: 'gmi/polyforge', text: '关机跳过的任务', next, last: { at: now - 5 * 3_600_000, text: '跳过了：那时主机关着', skipped: true } },
          { id: 't-skip-busy', at: '09:00', every: 4, zone: localZone, workspace: '/fixture/work', project: 'gmi/网关', text: '忙着跳过的任务', next, last: { at: now - 5 * 60_000, text: '跳过了：上一次还没做完', skipped: true, session: 's-running' } },
          { id: 't-never', at: '20:00', zone: localZone, workspace: '/fixture/notes', text: '还没跑过的任务', next },
        ],
      },
      duty: {
        on: true,
        timers: [
          { id: 't-duty-sent', at: '08:30', zone: localZone, workspace: '/fixture/work', project: 'gmi/polyforge', text: '汇总告警', next, last: { at: now - 30 * 60_000, text: '已发给值守会话', session: 's-duty' } },
          { id: 't-duty-wait', at: '18:30', zone: localZone, workspace: '/fixture/site', text: '晚间汇总', next, last: { at: now - 5 * 60_000, text: '等值守会话忙完再发', session: 's-duty' } },
        ],
      },
      asker: { on: true, timers: [] },
    },
  });
  const sent = changes(page);

  await row(page, '整理发布说明').click();
  const rows = timerItems(page);
  await expect(rows).toHaveCount(8);

  await expect(rows.nth(0).getByRole('button', { name: /上次 .+ · 已完成/ })).toBeVisible();
  await expect(rows.nth(1).getByRole('button', { name: /上次 .+ · 在做/ })).toBeVisible();
  await expect(rows.nth(2).getByRole('button', { name: /上次 .+ · 等你回答/ })).toBeVisible();
  await expect(rows.nth(3).getByRole('button', { name: /上次 .+ · 停下了没做完/ })).toBeVisible();

  await expect(rows.nth(4)).toContainText('deleted-dir（已移除）');
  await expect(rows.nth(4)).toContainText(otherZone);
  await expect(rows.nth(4)).toContainText(`上次 昨天 ${expectedClock(goneLastAt, otherZone)}`);
  await expect(rows.nth(4).locator('.agents-timer-link')).toHaveCount(0);

  await rows.nth(4).getByRole('button', { name: '编辑', exact: true }).click();
  const editOtherZone = page.getByRole('dialog', { name: '编辑定时器 · 整理发布说明' });
  await expect(editOtherZone).toContainText(`按原时区（${otherZone}）计算`);
  await editOtherZone.getByRole('textbox', { name: '那时说的一句话' }).fill('改后的跨时区任务');
  await editOtherZone.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editOtherZone).toHaveCount(0);
  const editedZoneReq = sent.findLast(item => item.action === 'timers');
  expect(editedZoneReq && 'timers' in editedZoneReq && editedZoneReq.timers.find(item => item.id === 't-gone')?.zone).toBe(otherZone);

  await expect(rows.nth(5)).toContainText('跳过了：那时主机关着');
  await expect(rows.nth(5).locator('.agents-timer-link')).toHaveCount(0);

  await expect(rows.nth(6).getByRole('button', { name: /上次 .+ · 跳过了：上一次还没做完/ })).toBeVisible();
  await expect(rows.nth(7)).toContainText('尚未运行');

  await rows.nth(0).getByRole('button', { name: /上次 .+ · 已完成/ }).click();
  await expect(page.getByRole('heading', { name: '已完成会话' })).toBeVisible();

  await page.getByRole('button', { name: '智能体', exact: true }).click();
  await row(page, '值班看护').click();
  await expect(detail(page).getByText('长期值守已开启：到点会发给值守会话，不另开新会话。')).toBeVisible();
  await expect(timerItems(page).nth(0)).toContainText('每天 08:30 · gmi-ws');
  await expect(timerItems(page).nth(0)).not.toContainText('polyforge');
  await expect(timerItems(page).nth(0)).not.toContainText('网关');
  await expect(timerItems(page).nth(0).getByRole('button', { name: /已发给值守会话/ })).toBeVisible();
  await expect(timerItems(page).nth(1)).toContainText('每天 18:30 · osp-ws');
  await expect(timerItems(page).nth(1)).not.toContainText('polyforge');
  await expect(timerItems(page).nth(1).getByRole('button', { name: /等值守会话忙完再发/ })).toBeVisible();

  await button(page, '＋ 加一个').click();
  const dutyDialog = page.getByRole('dialog', { name: '新增定时器 · 值班看护' });
  await expect(dutyDialog.getByRole('combobox', { name: '在哪个项目' })).toHaveCount(0);
  await dutyDialog.getByRole('button', { name: '取消', exact: true }).click();

  await row(page, '发版助手').click();
  await expect(detail(page).getByText('权限为「按需确认」：到点后若无人确认，将会停在原地等待。')).toBeVisible();

  await button(page, '编辑').click();
  await expect(content(page).getByRole('switch', { name: /^定时启动/ })).toHaveCount(0);
  await page.getByRole('button', { name: '返回列表' }).click();

  await row(page, '联络员').click();
  await expect(detail(page).getByRole('switch', { name: /^定时启动/ })).toHaveCount(0);
});

test('timed session rows, scheduled messages, and handed-over timed sessions show their tags while manual ones do not', async ({ page }) => {
  const now = Date.now();
  await open(page, {
    agents: [notes],
    workspaces: spaces,
    sessions: [
      {
        id: 's-timed',
        name: '检查依赖更新',
        harness: 'claude',
        cwd: '/fixture/work',
        agent: { id: 'notes', name: '整理发布说明' },
        timed: true,
        context: [
          { role: 'user', content: [{ type: 'text', text: '检查依赖有没有安全更新' }], requestId: 'timer:t1:1700000000000', timestamp: now - 60_000 },
          { role: 'assistant', content: [{ type: 'text', text: '已检查，没有高危漏洞。' }], timestamp: now - 50_000 },
          { role: 'user', content: [{ type: 'text', text: '顺便看下过期的包' }], requestId: 'manual-req-1', timestamp: now - 40_000 },
          { role: 'assistant', content: [{ type: 'text', text: '有两个次版本更新。' }], timestamp: now - 30_000 },
        ],
      },
      {
        id: 's-manual',
        name: '手动整理说明',
        harness: 'claude',
        cwd: '/fixture/work',
        agent: { id: 'notes', name: '整理发布说明' },
        context: [
          { role: 'user', content: [{ type: 'text', text: '帮我整理发布说明' }], requestId: 'manual-req-2', timestamp: now - 20_000 },
          { role: 'assistant', content: [{ type: 'text', text: '好的。' }], timestamp: now - 10_000 },
        ],
      },
      {
        id: 's-old-timed',
        name: '换过会话的定时任务',
        harness: 'claude',
        cwd: '/fixture/work',
        agent: { id: 'notes', name: '整理发布说明' },
        timed: true,
        handedTo: 's-new-timed',
        archived: true,
      },
      {
        id: 's-new-timed',
        name: '换过会话的定时任务',
        harness: 'codex',
        cwd: '/fixture/work',
        agent: { id: 'notes', name: '整理发布说明' },
        timed: true,
        continues: 's-old-timed',
      },
    ],
  });

  await row(page, '整理发布说明').click();
  const runsRegion = detail(page).getByRole('region', { name: '会话', exact: true });
  await expect(runsRegion.locator('.shell-session-item', { hasText: '检查依赖更新' }).locator('.pf-tag')).toHaveText('定时');
  await expect(runsRegion.locator('.shell-session-item', { hasText: '换过会话的定时任务' }).locator('.pf-tag')).toHaveText('定时');
  await expect(runsRegion.locator('.shell-session-item', { hasText: '手动整理说明' }).locator('.pf-tag')).toHaveCount(0);

  await runsRegion.getByRole('button', { name: /检查依赖更新/ }).click();
  const timedMessage = page.locator('.session-message[data-role="user"]', { hasText: '检查依赖有没有安全更新' });
  await expect(timedMessage.locator('.session-message-actions .pf-tag')).toHaveText('定时发出');
  const followUpMessage = page.locator('.session-message[data-role="user"]', { hasText: '顺便看下过期的包' });
  await expect(followUpMessage.locator('.session-message-actions .pf-tag')).toHaveCount(0);

  await page.getByRole('complementary', { name: '会话导航' }).locator('[data-rail-agent="notes"]').click();
  await page.getByRole('dialog', { name: '整理发布说明的会话' }).getByRole('button', { name: /手动整理说明/ }).click();
  const manualMessage = page.locator('.session-message[data-role="user"]', { hasText: '帮我整理发布说明' });
  await expect(manualMessage.locator('.session-message-actions .pf-tag')).toHaveCount(0);
});

test('detail polls every 30s silently on failure, inherits host ask permission warning, and shows host 400 error in dialog', async ({ page }) => {
  await page.clock.install();
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const now = Date.now();
  const followHostAgent = { id: 'follow-ask', name: '跟随主机权限', note: '未单独设权限', prompt: '执行。' };
  const askChoice = { id: 'ask', label: '按需确认', description: '先问再做。', access: { autonomy: 'ask', files: 'workspace', network: 'open', confirm: [], deny: [] }, available: true, strengths: {} };
  expect((await page.request.post('/__fixture/reset', {
    data: {
      ...world,
      agents: [followHostAgent],
      workspaces: spaces,
      agentTimers: {
        'follow-ask': {
          on: true,
          timers: [
            { id: 't-poll', at: '09:00', zone: localZone, workspace: '/fixture/work', project: 'gmi/polyforge', text: '巡检状态', next: now + 3_600_000 },
          ],
        },
      },
    },
  })).ok()).toBe(true);
  await page.route('**/api/settings/session-defaults', route => route.fulfill({
    json: { harnessDefaults: [{ harness: 'pi', model: '', modelOptions: [], effort: '', effortOptions: [], permission: { requested: askChoice, presets: [askChoice] } }] },
  }));
  await signIn(page);
  await page.getByRole('button', { name: '智能体', exact: true }).click();
  await row(page, '跟随主机权限').click();
  await expect(detail(page).getByText('权限为「按需确认」：到点后若无人确认，将会停在原地等待。')).toBeVisible();
  await expect(timerItems(page).first()).toContainText('尚未运行');

  let pollMode: 'updated' | 'fail' = 'updated';
  await page.route('**/api/settings/agents', async route => {
    const req = route.request();
    if (req.method() === 'POST' && req.postDataJSON()?.action === 'timers') {
      return route.fulfill({ status: 400, json: { error: '时区名不对。' } });
    }
    if (req.method() === 'GET') {
      if (pollMode === 'fail') return route.fulfill({ status: 500, json: { error: '后台刷新失败。' } });
      const fetched = await route.fetch();
      const body = await fetched.json();
      body.timers['follow-ask'].timers[0].last = { at: now, text: '已完成' };
      return route.fulfill({ response: fetched, json: body });
    }
    return route.fallback();
  });

  await page.clock.fastForward(30_000);
  await expect(timerItems(page).first()).toContainText('已完成');

  pollMode = 'fail';
  const failed = page.waitForResponse(response => response.url().endsWith('/api/settings/agents') && response.status() === 500);
  await page.clock.fastForward(30_000);
  await (await failed).finished();
  await page.clock.runFor(100);
  await expect(main(page).getByRole('alert')).toHaveCount(0);
  await expect(timerItems(page).first()).toContainText('巡检状态');

  await button(page, '＋ 加一个').click();
  const dialog = page.getByRole('dialog', { name: '新增定时器 · 跟随主机权限' });
  await dialog.getByRole('textbox', { name: '那时说的一句话' }).fill('测试保存报错');
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('时区名不对。');
});
