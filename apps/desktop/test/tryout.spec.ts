// carries: packages/ui/src/kit/library/*, packages/ui/src/kit/SplitEditor.tsx, packages/ui/src/session/agents/page/*, packages/ui/src/session/skills/page/*, packages/ui/src/kit/requests/page-client.ts, packages/ui/src/kit/requests/tryout-request.ts, packages/ui/src/session/connection/index.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/draft-tryout.tsx
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { box as agentBox, button as agentButton, editor as agentEditor, open as openAgents, prepare as prepareAgents, prompts, row as agentRow, world as agentsWorld } from './agents-fixture.ts';
import { openPhoneApp } from './phone-fixture.ts';
import { signIn } from './page-fixture.ts';
import { button as skillButton, editor as skillEditor, row as skillRow, text as skillText } from './skills-fixture.ts';

const noticeBanner = '试用 · 用的是未保存的内容，会真的动手，也会用额度';

async function capture(page: Page, name: string, themes: readonly ('light' | 'dark')[] = ['light', 'dark']) {
  const dir = process.env.TRYOUT_SHOT_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const theme of themes) {
    await page.evaluate(value => document.documentElement.setAttribute('data-theme', value), theme);
    await page.screenshot({ path: join(dir, `${name}-${theme}.png`), animations: 'disabled' });
  }
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
}

function watchTryoutRequests(page: Page) {
  const events: { type: string; body?: Record<string, unknown>; id?: string }[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() === 'POST' && url.pathname === '/api/settings/agents') {
      const body = request.postDataJSON();
      if (body?.action === 'draft-change') events.push({ type: 'agent-draft-change', body });
    }
    if (request.method() === 'POST' && url.pathname === '/api/settings/skills') {
      const body = request.postDataJSON();
      if (body?.action === 'draft-change') events.push({ type: 'skill-draft-change', body });
    }
    if (request.method() === 'POST' && url.pathname === '/api/agent/new') {
      const body = request.postDataJSON();
      if (body?.tryout) events.push({ type: 'tryout', body });
    }
    const del = /^\/api\/sessions\/([^/]+)\/delete$/.exec(url.pathname);
    if (request.method() === 'POST' && del) events.push({ type: 'delete', id: del[1] });
  });
  return events;
}

test.use({ viewport: { width: 1360, height: 900 } });

test('agent editor tryout flushes unsaved edits, sends new opening, notifies on edits, restarts and closes cleanly', async ({ page }) => {
  await openAgents(page);
  const events = watchTryoutRequests(page);
  const sentPrompts = prompts(page);

  await agentRow(page, '整理发布说明').click();
  await agentButton(page, '编辑').click();
  const ed = agentEditor(page);

  await agentBox(page, '提示词').fill('未保存的新提示词：只列破坏性变更。');
  await agentBox(page, '默认开场消息').fill('帮我用新开场消息试跑一次。');

  await ed.locator('header').getByRole('button', { name: '试用', exact: true }).click();
  const menu = page.getByRole('menu', { name: '在哪里试用？' });
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: /^polyforge/ }).click();

  const pane = ed.getByRole('complementary', { name: '试用会话' });
  await expect(pane).toBeVisible();
  await expect(pane).toContainText(noticeBanner);
  await expect.poll(() => sentPrompts.at(-1)).toBe('帮我用新开场消息试跑一次。');
  await expect(pane.getByText('帮我用新开场消息试跑一次。')).toBeVisible();
  await capture(page, 'desktop-agent-tryout');

  const firstTryoutIndex = events.findIndex(item => item.type === 'tryout');
  expect(firstTryoutIndex).toBeGreaterThan(0);
  expect(events.slice(0, firstTryoutIndex).some(item => item.type === 'agent-draft-change')).toBe(true);
  expect(events[firstTryoutIndex]!.body).toMatchObject({
    type: 'ensure_session',
    tryout: { kind: 'agent', id: 'notes' },
    cwd: '/fixture/work',
    project: 'default/polyforge',
  });

  const nav = page.getByRole('complementary', { name: '会话导航' });
  await expect(nav.getByText('帮我用新开场消息试跑一次。')).toHaveCount(0);

  await agentBox(page, '提示词').fill('再改一次提示词：每条一行。');
  const stale = pane.getByRole('region', { name: '草稿已修改' });
  await expect(stale).toBeVisible();
  await expect(stale).toContainText('内容已修改，重新试用');
  await capture(page, 'desktop-agent-tryout-stale');

  await stale.getByRole('button', { name: '重新试用', exact: true }).click();
  await expect(stale).toHaveCount(0);
  await expect.poll(() => events.filter(item => item.type === 'tryout').length).toBe(2);
  await expect.poll(() => events.some(item => item.type === 'delete')).toBe(true);

  await pane.getByRole('button', { name: '关闭试用', exact: true }).click();
  await expect(pane).toHaveCount(0);
  await expect(ed.getByRole('complementary', { name: '编辑智能体的会话' })).toBeVisible();
});

test('liaison editor hides tryout and unreadable agent draft disables tryout', async ({ page }) => {
  await openAgents(page, {
    agentDrafts: [{ id: 'broken-one', fresh: true, name: '未命名', prompt: 'abc', problem: 'agent.json 不是有效的 JSON' }],
  });

  await agentRow(page, '联络员').click();
  await agentButton(page, '编辑').click();
  await expect(agentEditor(page).locator('header').getByRole('button', { name: '试用', exact: true })).toHaveCount(0);
  await agentEditor(page).getByRole('button', { name: '返回列表' }).click();

  await page.getByRole('group', { name: '未命名' }).getByRole('button', { name: '继续编辑' }).click();
  await expect(agentEditor(page).locator('header').getByRole('button', { name: '试用', exact: true })).toBeDisabled();
});

test('skill editor tryout opens on default ready harness, switches harness, and prompts to retry after editing', async ({ page }) => {
  expect((await page.request.post('/__fixture/reset', {
    data: {
      harnesses: { pi: 'ready', claude: 'ready', codex: 'ready', antigravity: 'missing' },
      workspaces: agentsWorld.workspaces,
    },
  })).ok()).toBe(true);
  await signIn(page);
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '技能', exact: true }).click();
  await expect(skillRow(page, '聊票')).toBeVisible({ timeout: 30_000 });

  const events = watchTryoutRequests(page);
  await skillButton(page, '编辑').click();
  const ed = skillEditor(page);
  await skillText(page).fill('# 聊票\n\n未保存的新技能步骤：先写目标和边界。');

  await ed.locator('header').getByRole('button', { name: '试用', exact: true }).click();
  await page.getByRole('menu', { name: '在哪里试用？' }).getByRole('menuitem', { name: /^polyforge/ }).click();

  const pane = ed.getByRole('complementary', { name: '试用会话' });
  await expect(pane).toBeVisible();
  await expect(pane).toContainText(noticeBanner);

  const picker = pane.getByRole('combobox', { name: '试用 Harness' });
  await expect(picker).toHaveValue('pi');
  await expect(picker.locator('option[value="antigravity"]')).toBeDisabled();
  await capture(page, 'desktop-skill-tryout');

  await picker.selectOption('claude');
  await expect.poll(() => events.filter(item => item.type === 'tryout').at(-1)?.body).toMatchObject({
    tryout: { kind: 'skill', id: 'ticket-talk' },
    harness: 'claude',
  });

  await skillText(page).fill('# 聊票\n\n第二次修改的技能正文。');
  const stale = pane.getByRole('region', { name: '草稿已修改' });
  await expect(stale).toContainText('内容已修改，重新试用');
  await capture(page, 'desktop-skill-tryout-stale');

  await stale.getByRole('button', { name: '重新试用', exact: true }).click();
  await expect(stale).toHaveCount(0);
  await expect.poll(() => events.filter(item => item.type === 'tryout').length).toBe(3);

  await pane.getByRole('button', { name: '关闭试用', exact: true }).click();
  await expect(pane).toHaveCount(0);
});

test('phone 390px wide supports tryout on both agent and skill editors', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await prepareAgents(page);
  await openPhoneApp(page, { ...agentsWorld, harnesses: { pi: 'ready', claude: 'ready', codex: 'ready' } });
  await page.reload();
  await expect(agentRow(page, '整理发布说明')).toBeVisible({ timeout: 30_000 });

  await agentRow(page, '整理发布说明').click();
  await agentButton(page, '编辑').click();
  const aEd = agentEditor(page);
  await aEd.getByRole('tab', { name: '智能体内容' }).click();
  await agentBox(page, '提示词').fill('手机上改的新提示词。');
  await aEd.locator('header').getByRole('button', { name: '试用', exact: true }).click();
  await page.getByRole('menu', { name: '在哪里试用？' }).getByRole('menuitem', { name: /^polyforge/ }).click();

  const aPane = aEd.getByRole('complementary', { name: '试用会话' });
  await expect(aPane).toBeVisible();
  await expect(aPane).toContainText(noticeBanner);
  const aOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(aOverflow).toBeLessThanOrEqual(1);

  await aEd.getByRole('tab', { name: '智能体内容' }).click();
  await agentBox(page, '提示词').fill('手机上第二次修改。');
  await aEd.getByRole('tab', { name: '试用' }).click();
  await expect(aPane.getByRole('region', { name: '草稿已修改' })).toContainText('内容已修改，重新试用');
  await capture(page, 'phone-390-agent-tryout-stale', ['light']);
  await aPane.getByRole('button', { name: '关闭试用', exact: true }).click();
  await aEd.getByRole('button', { name: '返回列表' }).click();

  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  const rail = page.getByRole('complementary', { name: '会话导航' });
  await expect(rail).toBeVisible();
  await rail.getByRole('button', { name: '技能', exact: true }).click();
  await expect(skillRow(page, '聊票')).toBeVisible({ timeout: 30_000 });
  await skillRow(page, '聊票').click();
  await skillButton(page, '编辑').click();
  const sEd = skillEditor(page);
  await sEd.getByRole('tab', { name: '技能内容' }).click();
  await skillText(page).fill('# 聊票\n\n手机上改的技能正文。');
  await sEd.locator('header').getByRole('button', { name: '试用', exact: true }).click();
  await page.getByRole('menu', { name: '在哪里试用？' }).getByRole('menuitem', { name: /^polyforge/ }).click();

  const sPane = sEd.getByRole('complementary', { name: '试用会话' });
  await expect(sPane).toBeVisible();
  await expect(sPane.getByRole('combobox', { name: '试用 Harness' })).toHaveValue('pi');
  const sOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(sOverflow).toBeLessThanOrEqual(1);

  await sEd.getByRole('tab', { name: '技能内容' }).click();
  await skillText(page).fill('# 聊票\n\n手机上第二次修改的技能正文。');
  await sEd.getByRole('tab', { name: '试用' }).click();
  await expect(sPane.getByRole('region', { name: '草稿已修改' })).toContainText('内容已修改，重新试用');
  await capture(page, 'phone-390-skill-tryout-stale', ['light']);
});

test('failed tryout close keeps pane open with error for retry and closing clears queued messages', async ({ page }) => {
  await openAgents(page);
  let deleteStatus = 409;
  let promptStatus = 503;
  let trySessionId = '';
  page.on('response', async response => {
    const req = response.request();
    if (req.method() !== 'POST' || new URL(req.url()).pathname !== '/api/agent/new') return;
    const body = req.postDataJSON() as Record<string, unknown> | null;
    if (!body?.tryout) return;
    const json = await response.json().catch(() => undefined) as { sessionId?: string } | undefined;
    if (json?.sessionId) trySessionId = json.sessionId;
  });
  await page.route('**/api/sessions/*/delete', async route => {
    if (deleteStatus) {
      const status = deleteStatus;
      deleteStatus = status === 409 ? 404 : 0;
      return route.fulfill({
        status,
        contentType: 'application/json',
        body: JSON.stringify(status === 409 ? { error: '会话正在停止，请重试。' } : { ok: false, outcome: 'refused', error: 'Session not found.' }),
      });
    }
    return route.fallback();
  });
  await page.route('**/api/agent/*', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path !== '/api/agent/new' && route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as Record<string, unknown> | null;
      if (body?.type === 'prompt' && trySessionId && path === `/api/agent/${trySessionId}`) {
        return route.fulfill({ status: promptStatus, contentType: 'application/json', body: JSON.stringify(promptStatus === 404 ? { ok: false, outcome: 'refused', error: 'Session not found.' } : { error: 'busy' }) });
      }
    }
    return route.fallback();
  });

  await agentRow(page, '整理发布说明').click();
  await agentButton(page, '编辑').click();
  const ed = agentEditor(page);
  await agentBox(page, '默认开场消息').fill('还没发出去的开场消息。');
  await ed.locator('header').getByRole('button', { name: '试用', exact: true }).click();
  await page.getByRole('menu', { name: '在哪里试用？' }).getByRole('menuitem', { name: /^polyforge/ }).click();

  const pane = ed.getByRole('complementary', { name: '试用会话' });
  await expect(pane).toBeVisible();
  await expect.poll(() => trySessionId).not.toBe('');

  const queuedCount = (id: string) => page.evaluate(target => {
    const raw = window.localStorage.getItem('polyforge.sendQueue.v2');
    if (!raw) return 0;
    const rows = JSON.parse(raw) as { session?: string }[];
    return rows.filter(item => item.session === target).length;
  }, id);
  await expect.poll(() => queuedCount(trySessionId)).toBeGreaterThan(0);

  await pane.getByRole('button', { name: '关闭试用', exact: true }).click();
  await expect(pane).toBeVisible();
  await expect(pane).toContainText('会话正在停止，请重试');

  await pane.getByRole('button', { name: '关闭试用', exact: true }).click();
  await expect(pane).toHaveCount(0);
  expect(await queuedCount(trySessionId)).toBe(0);

  promptStatus = 404;
  const prevId = trySessionId;
  await ed.locator('header').getByRole('button', { name: '试用', exact: true }).click();
  await page.getByRole('menu', { name: '在哪里试用？' }).getByRole('menuitem', { name: /^polyforge/ }).click();
  await expect.poll(() => trySessionId).not.toBe(prevId);
  await expect.poll(() => queuedCount(trySessionId)).toBe(0);
});
