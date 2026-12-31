// carries: packages/ui/src/session/SessionRows.tsx, packages/ui/src/session/HarnessIcon.tsx, packages/ui/src/session/session-activity.ts, packages/ui/src/session/session-tools.css, apps/desktop/src/renderer/app-shell.css, apps/desktop/src/renderer/pages/ListedSession.tsx
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const rowButton = (scope: Locator, name: string) => scope.getByRole('button', { name, exact: true });
const rowItem = (page: Page, scope: Locator, name: string) => scope.locator('.shell-session-item')
  .filter({ has: page.getByRole('button', { name, exact: true }) });
const minute = 60_000;

async function start(page: Page, request: APIRequestContext, options: Record<string, unknown>) {
  const response = await request.post('/__fixture/reset', { data: { empty: true, backgrounds: [], ...options } });
  expect(response.ok()).toBe(true);
  await signIn(page);
}

test.use({ viewport: { width: 1280, height: 860 } });

test('each Harness has its own icon before the title, and the line below no longer names it', async ({ page, request }) => {
  const now = Date.now();
  await start(page, request, {
    sessions: [
      { id: 's-claude', harness: 'claude', name: 'Claude 会话', cwd: '/fixture/work' },
      { id: 's-codex', harness: 'codex', name: 'Codex 会话', cwd: '/fixture/work' },
      { id: 's-pi', harness: 'pi', name: 'Pi 会话', cwd: '/fixture/work' },
      { id: 's-agy', harness: 'antigravity', name: 'Antigravity 会话', cwd: '/fixture/work' },
      { id: 's-old', harness: 'other', name: '很早的会话', cwd: '/fixture/work' },
    ],
    lastMessageAt: {
      's-claude': now - 5 * minute,
      's-codex': now - 10 * minute,
      's-pi': now - 15 * minute,
      's-agy': now - 20 * minute,
      's-old': now - 25 * minute,
    },
    messageCounts: {
      's-claude': 12,
      's-codex': 34,
      's-pi': 56,
      's-agy': 78,
      's-old': null,
    },
  });

  const nav = rail(page);
  const cases = [
    { harness: 'claude', title: 'Claude 会话', label: 'Claude Code', short: 'Claude Code', meta: '5分钟前 · 12 条', desc: '5分钟前 · 12 条消息 · Claude Code' },
    { harness: 'codex', title: 'Codex 会话', label: 'Codex', short: 'Codex', meta: '10分钟前 · 34 条', desc: '10分钟前 · 34 条消息 · Codex' },
    { harness: 'pi', title: 'Pi 会话', label: 'Pi', short: 'pi', meta: '15分钟前 · 56 条', desc: '15分钟前 · 56 条消息 · pi' },
    { harness: 'antigravity', title: 'Antigravity 会话', label: 'Antigravity', short: 'Antigravity', meta: '20分钟前 · 78 条', desc: '20分钟前 · 78 条消息 · Antigravity' },
  ];

  for (const entry of cases) {
    const accessibleName = `${entry.title} ${entry.label}`;
    const item = rowItem(page, nav, accessibleName);
    const mark = item.locator('.shell-session-mark');
    const icon = mark.locator(`svg[data-harness="${entry.harness}"]`);
    const meta = item.locator('.shell-session-meta');

    await expect(icon).toBeVisible();
    await expect(mark).toHaveAttribute('title', entry.label);
    await expect(rowButton(nav, accessibleName)).toHaveAccessibleDescription(entry.desc);
    await expect(meta).toHaveText(entry.meta);
    await expect(meta).not.toContainText(entry.short);
    await expect(meta).not.toContainText(entry.label);
    await expect(meta).toHaveAttribute('title', entry.desc);

    const iconBox = (await icon.boundingBox())!;
    const stateBox = (await item.locator('.shell-session-state > .shell-session-status').boundingBox())!;
    const titleBox = (await item.locator('.shell-session-title').boundingBox())!;
    const metaBox = (await meta.boundingBox())!;
    expect(Math.abs(iconBox.width - 12)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(iconBox.height - 12)).toBeLessThanOrEqual(0.5);
    expect(iconBox.x + iconBox.width).toBeLessThanOrEqual(titleBox.x);
    expect(stateBox.y).toBeGreaterThanOrEqual(iconBox.y + iconBox.height);
    expect(Math.abs((iconBox.x + iconBox.width / 2) - (stateBox.x + stateBox.width / 2))).toBeLessThanOrEqual(1);
    expect(Math.abs((stateBox.y + stateBox.height / 2) - (metaBox.y + metaBox.height / 2))).toBeLessThanOrEqual(1.5);
  }

  const unknownItem = rowItem(page, nav, '很早的会话 未知');
  const unknownMark = unknownItem.locator('.shell-session-mark');
  await expect(unknownMark.locator('svg[data-harness]')).toHaveCount(0);
  await expect(unknownMark.locator('svg.shell-icon')).toBeVisible();
  await expect(unknownItem.locator('.shell-session-state .shell-session-idle svg.shell-icon')).toBeVisible();
  await expect(unknownMark).toHaveAttribute('title', '未知');
  await expect(rowButton(nav, '很早的会话 未知')).toHaveAccessibleDescription('25分钟前 · 未知');
  await expect(unknownItem.locator('.shell-session-meta')).toHaveText('25分钟前');
  await expect(unknownItem.locator('.shell-session-meta')).toHaveAttribute('title', '25分钟前 · 未知');
});

test('a running, background, waiting or unread session keeps its Harness icon on top with its status icon below on the meta midline', async ({ page, request }, testInfo) => {
  const now = Date.now();
  const sessions = [
    { id: 's-idle', harness: 'claude', name: '平常会话', cwd: '/fixture/work' },
    { id: 's-run', harness: 'claude', name: '在跑会话', cwd: '/fixture/work', running: true },
    { id: 's-bg', harness: 'codex', name: '后台会话', cwd: '/fixture/work' },
    { id: 's-bg-child', harness: 'pi', name: '后台子任务', cwd: '/fixture/work', startedBy: 's-bg', running: true },
    { id: 's-wait', harness: 'antigravity', name: '等答复会话', cwd: '/fixture/work', awaiting: true },
    { id: 's-unread', harness: 'pi', name: '有新消息会话', cwd: '/fixture/work', seenAt: 1 },
    { id: 's-parent', harness: 'codex', name: '自己跑子会话等答复', cwd: '/fixture/work', running: true },
    { id: 's-parent-child', harness: 'claude', name: '子会话等待中', cwd: '/fixture/work', startedBy: 's-parent', awaiting: true },
    { id: 's-unknown', harness: 'other', name: '未知引擎会话', cwd: '/fixture/work' },
  ];
  const lastMessageAt = {
    's-idle': now - 2 * minute,
    's-run': now - 3 * minute,
    's-bg': now - 4 * minute,
    's-wait': now - 5 * minute,
    's-unread': now - 6 * minute,
    's-parent': now - 7 * minute,
    's-unknown': now - 8 * minute,
  };
  const messageCounts = {
    's-idle': 8,
    's-run': 14,
    's-bg': 22,
    's-wait': 9,
    's-unread': 31,
    's-parent': 19,
    's-unknown': 4,
  };

  const states = [
    { title: '在跑会话', harness: 'claude', label: 'Claude Code', activity: 'running', text: '运行中' },
    { title: '后台会话', harness: 'codex', label: 'Codex', activity: 'background', text: '后台运行中' },
    { title: '等答复会话', harness: 'antigravity', label: 'Antigravity', activity: 'awaiting', text: '等待答复' },
    { title: '有新消息会话', harness: 'pi', label: 'Pi', activity: 'unread', text: '有新消息' },
    { title: '自己跑子会话等答复', harness: 'codex', label: 'Codex', activity: 'awaiting', text: '等待答复' },
  ] as const;

  for (const theme of ['light', 'dark'] as const) {
    await start(page, request, {
      sessions,
      lastMessageAt,
      messageCounts,
      clientState: { theme },
    });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);

    const nav = rail(page);
    const idleItem = rowItem(page, nav, '平常会话 Claude Code');
    await expect(idleItem.locator('[data-activity]')).toHaveCount(0);
    await expect(idleItem.locator('.shell-session-state .shell-session-idle svg.shell-icon')).toBeVisible();
    await expect(nav.locator('.shell-session-corner')).toHaveCount(0);
    const idleTitleX = (await idleItem.locator('.shell-session-title').boundingBox())!.x;
    const idleMetaX = (await idleItem.locator('.shell-session-meta').boundingBox())!.x;

    for (const entry of states) {
      const accessibleName = `${entry.title} ${entry.label}`;
      const item = rowItem(page, nav, accessibleName);
      const mark = item.locator('.shell-session-mark');
      const icon = mark.locator(`svg[data-harness="${entry.harness}"]`);
      const status = item.locator('.shell-session-state [data-activity]');

      await expect(icon).toBeVisible();
      await expect(status).toHaveCount(1);
      await expect(status).toHaveAttribute('data-activity', entry.activity);
      await expect(status).toBeVisible();
      await expect(mark).toHaveAttribute('title', `${entry.label} · ${entry.text}`);
      await expect(rowButton(nav, accessibleName)).toHaveAccessibleDescription(new RegExp(` · ${entry.text}$`));

      const iconBox = (await icon.boundingBox())!;
      const statusBox = (await status.boundingBox())!;
      const titleBox = (await item.locator('.shell-session-title').boundingBox())!;
      const metaBox = (await item.locator('.shell-session-meta').boundingBox())!;

      expect(Math.abs(iconBox.width - 12)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(iconBox.height - 12)).toBeLessThanOrEqual(0.5);
      expect(statusBox.y).toBeGreaterThanOrEqual(iconBox.y + iconBox.height);
      expect(Math.abs((iconBox.x + iconBox.width / 2) - (statusBox.x + statusBox.width / 2))).toBeLessThanOrEqual(1);
      expect(Math.abs((statusBox.y + statusBox.height / 2) - (metaBox.y + metaBox.height / 2))).toBeLessThanOrEqual(1.5);
      expect(statusBox.x + statusBox.width).toBeLessThanOrEqual(metaBox.x);
      expect(Math.abs(titleBox.x - idleTitleX)).toBeLessThanOrEqual(0.5);
      expect(Math.abs(metaBox.x - idleMetaX)).toBeLessThanOrEqual(0.5);
    }

    await nav.screenshot({ path: testInfo.outputPath(`harness-marks-${theme}.png`) });
  }
});

test('an agent\'s session, an archived one, one being renamed and the list of a folded rail show the same icons', async ({ page, request }) => {
  const now = Date.now();
  await start(page, request, {
    sessions: [
      { id: 's-agent', harness: 'codex', name: '审查登录改动', cwd: '/fixture/work', agent: { id: 'review', name: '代码审查' } },
      { id: 's-work', harness: 'claude', name: '准备改名', cwd: '/fixture/work' },
      { id: 's-chat', harness: 'antigravity', name: '随便聊聊', cwd: '/fixture' },
      { id: 's-arch', harness: 'pi', name: '归档的历史', cwd: '/fixture/work' },
    ],
    archived: ['s-arch'],
    lastMessageAt: {
      's-agent': now - 5 * minute,
      's-work': now - 10 * minute,
      's-chat': now - 15 * minute,
      's-arch': now - 20 * minute,
    },
    messageCounts: {
      's-agent': 6,
      's-work': 12,
      's-chat': 3,
      's-arch': 9,
    },
  });

  const nav = rail(page);

  const reviewBtn = nav.locator('[data-rail-agent="review"]');
  await reviewBtn.click();
  const agentPop = page.getByRole('dialog', { name: '代码审查的会话' });
  const agentItem = rowItem(page, agentPop, '审查登录改动 Codex');
  await expect(agentItem.locator('.shell-session-mark svg[data-harness="codex"]')).toBeVisible();
  await expect(agentItem.locator('.shell-session-mark')).toHaveAttribute('title', 'Codex');
  await expect(agentItem.locator('.shell-session-meta')).toHaveText('work · 5分钟前');
  await page.keyboard.press('Escape');
  await expect(agentPop).toHaveCount(0);

  const chatItem = rowItem(page, nav, '随便聊聊 Antigravity');
  await expect(chatItem.locator('.shell-session-mark svg[data-harness="antigravity"]')).toBeVisible();
  await expect(chatItem.locator('.shell-session-meta')).toHaveText('15分钟前 · 3 条');

  const workItem = rowItem(page, nav, '准备改名 Claude Code');
  await workItem.hover();
  await nav.locator('summary[aria-label="准备改名 会话菜单"]').click();
  await nav.getByRole('menu', { name: '准备改名 会话菜单' }).getByRole('menuitem', { name: '重命名', exact: true }).click();
  await expect(nav.getByRole('textbox', { name: '会话名称' })).toBeVisible();
  await expect(nav.locator('.shell-session-rename .shell-session-mark svg[data-harness="claude"]')).toBeVisible();
  await expect(nav.locator('.shell-session-rename .shell-session-state')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(nav.getByRole('textbox', { name: '会话名称' })).toHaveCount(0);

  await nav.getByRole('button', { name: '已归档 1', exact: true }).click();
  const archive = nav.getByRole('region', { name: '已归档的会话' });
  const archivedItem = rowItem(page, archive, '归档的历史 Pi · 已归档');
  await expect(archivedItem.locator('.shell-session-mark svg[data-harness="pi"]')).toBeVisible();
  await expect(archivedItem.locator('.shell-session-meta')).toHaveText('20分钟前 · 9 条');
  await nav.getByRole('button', { name: '返回', exact: true }).click();

  await nav.getByRole('button', { name: '收起侧栏', exact: true }).click();
  await nav.locator('.shell-fold-strip').getByRole('button', { name: '工作空间', exact: true }).hover();
  const spacesFlyout = nav.locator('.shell-flyout');
  await expect(spacesFlyout.locator('.shell-session-mark svg[data-harness="claude"]')).toBeVisible();
  await spacesFlyout.locator('[data-rail-agent="review"]').click();
  await expect(page.getByRole('dialog', { name: '代码审查的会话' }).locator('.shell-session-mark svg[data-harness="codex"]')).toBeVisible();
  await page.keyboard.press('Escape');

  await nav.locator('.shell-fold-strip').getByRole('button', { name: '对话', exact: true }).hover();
  const chatsFlyout = nav.locator('.shell-flyout');
  await expect(chatsFlyout.locator('.shell-session-mark svg[data-harness="antigravity"]')).toBeVisible();
});

test('a timed session row shows a 定时 tag beside its title and a manual session does not', async ({ page, request }) => {
  await start(page, request, {
    sessions: [
      { id: 's-timed', harness: 'claude', name: '定时巡检依赖', cwd: '/fixture/work', agent: { id: 'review', name: '代码审查' }, timed: true },
      { id: 's-manual', harness: 'claude', name: '手动巡检依赖', cwd: '/fixture/work', agent: { id: 'review', name: '代码审查' } },
    ],
  });
  const nav = rail(page);
  await nav.locator('[data-rail-agent="review"]').click();
  const agentPop = page.getByRole('dialog', { name: '代码审查的会话' });
  const timed = rowItem(page, agentPop, '定时巡检依赖 Claude Code');
  await expect(timed.locator('.pf-tag')).toHaveText('定时');
  await expect(rowButton(agentPop, '定时巡检依赖 Claude Code')).toHaveAccessibleDescription(/定时/);
  const manual = rowItem(page, agentPop, '手动巡检依赖 Claude Code');
  await expect(manual.locator('.pf-tag')).toHaveCount(0);
  await expect(rowButton(agentPop, '手动巡检依赖 Claude Code')).not.toHaveAccessibleDescription(/定时/);
});

test('switching a session\'s Harness updates its row icon to the new Harness', async ({ page, request }) => {
  await start(page, request, {
    harnesses: { pi: 'ready', claude: 'ready' },
    sessions: [
      { id: 's-switch', harness: 'pi', name: '换引擎会话', cwd: '/fixture/work' },
    ],
  });

  const nav = rail(page);
  const before = rowItem(page, nav, '换引擎会话 Pi');
  await expect(before.locator('.shell-session-mark svg[data-harness="pi"]')).toBeVisible();
  await before.locator('.shell-session-row').click();

  const pane = page.locator('.conversation-pane[data-selected="true"]');
  await pane.getByRole('button', { name: '选择 Harness', exact: true }).click();
  await page.getByRole('option', { name: 'Claude Code', exact: true }).click();
  const input = pane.getByRole('textbox', { name: '消息', exact: true });
  await input.fill('换个引擎继续');
  await input.press('Enter');

  const after = rowItem(page, nav, '换引擎会话 Claude Code');
  await expect(after.locator('.shell-session-mark svg[data-harness="claude"]')).toBeVisible();
  await expect(nav.locator('.shell-session-mark svg[data-harness="pi"]')).toHaveCount(0);
});
