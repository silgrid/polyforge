// carries: apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css, apps/desktop/src/renderer/RailFlyout.tsx, packages/ui/src/kit/client-state.ts
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const topPages = ['大盘', '工单入口', '记忆'] as const;
const abilities = { name: '能力', pages: ['技能', '智能体', '工作流', '自动化'], folded: 'abilitiesFolded' } as const;

test.use({ viewport: { width: 1280, height: 800 } });
test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: {
    automations: { rows: [] },
    sessions: [{ id: 'general-1', name: '根目录闲聊', cwd: '/fixture' }],
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }, { path: '/fixture/alpha', name: 'alpha', bindings: [] }] },
  } })).ok()).toBe(true);
});

async function savedState(page: Page) {
  const response = await page.request.get('/api/client-state');
  expect(response.ok()).toBe(true);
  return (await response.json() as { state: Record<string, unknown> }).state;
}

const left = async (locator: Locator) => (await locator.boundingBox())!.x;

test('the rail lists 大盘, 工单, 记忆 at top without a polyforge group, followed by 能力, 工作空间, 对话 and the footer', async ({ page }) => {
  await signIn(page);
  const top = async (locator: Locator) => (await locator.boundingBox())!.y;
  await expect(rail(page).getByRole('button', { name: 'polyforge', exact: true })).toHaveCount(0);
  await expect(rail(page).getByRole('region', { name: 'polyforge', exact: true })).toHaveCount(0);

  const topLinks = topPages.map(name => rail(page).getByRole('button', { name, exact: true }));
  const abilitiesToggle = rail(page).getByRole('button', { name: abilities.name, exact: true });
  const spaces = rail(page).getByRole('button', { name: '工作空间', exact: true });
  const talks = rail(page).getByRole('button', { name: '对话', exact: true });
  const footer = rail(page).locator('.shell-rail-footer');
  const tops = await Promise.all([...topLinks, abilitiesToggle, spaces, talks, footer].map(top));
  expect(tops).toEqual(tops.toSorted((a, b) => a - b));

  const card = rail(page).getByRole('region', { name: abilities.name, exact: true });
  await expect(abilitiesToggle).toHaveAttribute('aria-expanded', 'true');
  const links = abilities.pages.map(name => card.getByRole('button', { name, exact: true }));
  await expect(card.locator('.shell-rail-links').getByRole('button')).toHaveCount(abilities.pages.length);
  const rows = await Promise.all(links.map(top));
  expect(rows).toEqual(rows.toSorted((a, b) => a - b));
  expect(Math.abs(await left(abilitiesToggle) - await left(spaces))).toBeLessThanOrEqual(1);

  await abilitiesToggle.click();
  await expect(abilitiesToggle).toHaveAttribute('aria-expanded', 'false');
  for (const link of links) await expect(link).toHaveCount(0);
  for (const link of topLinks) await expect(link).toBeVisible();
  await expect.poll(async () => (await savedState(page))[abilities.folded]).toBe(true);
  await page.reload();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await expect(abilitiesToggle).toHaveAttribute('aria-expanded', 'false');
  await abilitiesToggle.click();
  await expect(links[0]!).toBeVisible();
  await expect.poll(async () => (await savedState(page))[abilities.folded]).toBe(false);
});

test('top links align with section headers; a card\'s items start one 9px indent in from the card\'s arrow; 普通对话 is 对话 everywhere', async ({ page }) => {
  await signIn(page);
  const spacesArrow = rail(page).getByRole('button', { name: '工作空间', exact: true }).locator('svg');
  for (const name of topPages) {
    const item = rail(page).getByRole('button', { name, exact: true });
    await expect(item.locator('svg')).toHaveCount(1);
    expect(Math.abs(await left(item.locator('svg')) - await left(spacesArrow)), name).toBeLessThanOrEqual(1);
  }
  const card = rail(page).getByRole('region', { name: abilities.name, exact: true });
  const cardArrow = card.getByRole('button', { name: abilities.name, exact: true }).locator('svg');
  for (const name of abilities.pages) {
    const item = card.getByRole('button', { name, exact: true });
    await expect(item.locator('svg')).toHaveCount(1);
    expect(Math.abs(await left(item.locator('svg')) - await left(cardArrow) - 9), name).toBeLessThanOrEqual(1);
  }
  for (const path of ['/fixture/work', '/fixture/alpha']) {
    const row = rail(page).getByTitle(path, { exact: true });
    await expect(row.locator('svg')).toHaveCount(1);
    expect(Math.abs(await left(row.locator('svg')) - await left(spacesArrow) - 9), path).toBeLessThanOrEqual(1);
  }
  const alpha = rail(page).getByTitle('/fixture/alpha', { exact: true });
  await alpha.click();
  await expect(alpha).toHaveAttribute('aria-expanded', 'true');
  await expect(rail(page).getByText('暂无会话', { exact: true })).toBeVisible();
  await expect(rail(page).getByRole('button', { name: '新建对话', exact: true })).toBeVisible();
  await expect(rail(page).locator('.shell-general-rows').getByRole('button', { name: '根目录闲聊 Pi', exact: true })).toBeVisible();
  await expect(page.getByText(/普通对话/)).toHaveCount(0);
});

test('folded, the strip shows 大盘, 工单, 记忆 as direct links followed by 能力, 工作空间, 对话 flyouts', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await rail(page).getByRole('button', { name: '收起侧栏', exact: true }).click();
  const strip = rail(page).locator('.shell-fold-strip');
  const stripButton = (name: string) => strip.getByRole('button', { name, exact: true });
  const flyout = (name: string) => rail(page).getByRole('group', { name, exact: true });
  const expected = ['大盘', '工单入口', '记忆', '能力', '工作空间', '文件', '对话'];
  await expect(strip.getByRole('button')).toHaveCount(expected.length);
  for (const [at, name] of expected.entries()) await expect(strip.getByRole('button').nth(at)).toHaveAccessibleName(name);

  await stripButton('记忆').click();
  await expect(page.getByRole('main', { name: '记忆', exact: true })).toBeVisible({ timeout: 15_000 });
  await stripButton('大盘').click();
  await expect(page.getByRole('main', { name: '大盘', exact: true })).toBeVisible({ timeout: 15_000 });

  await stripButton('能力').hover();
  await expect(stripButton('能力')).toHaveAttribute('aria-expanded', 'true');
  await expect(flyout('能力').getByRole('button')).toHaveCount(abilities.pages.length);
  for (const [at, link] of abilities.pages.entries()) await expect(flyout('能力').getByRole('button').nth(at)).toHaveAccessibleName(link);
  await flyout('能力').getByRole('button', { name: '技能', exact: true }).click();
  await expect(flyout('能力')).toHaveCount(0);

  await stripButton('工作空间').hover();
  const spaces = flyout('工作空间');
  await expect(spaces).toBeVisible();
  await spaces.getByTitle('/fixture/work', { exact: true }).hover();
  await page.waitForTimeout(500);
  await expect(spaces).toBeVisible();
  const alpha = spaces.getByTitle('/fixture/alpha', { exact: true });
  await alpha.click();
  await expect(alpha).toHaveAttribute('aria-expanded', 'true');
  const work = spaces.getByTitle('/fixture/work', { exact: true });
  await work.click();
  await spaces.getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  await expect(page.locator('.conversation-pane[data-selected="true"]')).toHaveAttribute('data-session', 'seed-pi');
  await expect(spaces.getByRole('button', { name: '筛选会话', exact: true })).toBeVisible();
  await expect(spaces.getByRole('button', { name: '添加工作空间', exact: true })).toBeVisible();
  await page.mouse.move(900, 700);
  await expect(spaces).toHaveCount(0);

  await stripButton('对话').focus();
  const talks = flyout('对话');
  await expect(talks.getByRole('button', { name: '根目录闲聊 Pi', exact: true })).toBeVisible();
  await expect(talks.locator('.shell-general-rows')).toHaveCSS('margin-inline-start', '12px');
  await expect(talks.getByRole('button', { name: '新建对话', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(talks).toHaveCount(0);
  await expect(stripButton('对话')).toBeFocused();
  await stripButton('对话').click();
  await expect(talks).toBeVisible();
  await talks.getByRole('button', { name: '根目录闲聊 Pi', exact: true }).click();
  await expect(page.locator('.conversation-pane[data-selected="true"]')).toHaveAttribute('data-session', 'general-1');
  await expect(page.getByText(/普通对话/)).toHaveCount(0);
});

test('智能体 folds and remembers across reload, showing running count and awaiting dot while folded', async ({ page, request }) => {
  const now = Date.now();
  expect((await request.post('/__fixture/reset', {
    data: {
      empty: true,
      backgrounds: [],
      agents: [{ id: 'review', name: '代码审查', builtin: true }],
      sessions: [
        { id: 'a-run', harness: 'claude', name: '在跑任务', cwd: '/fixture/work', agent: { id: 'review', name: '代码审查' }, running: true },
        { id: 'a-wait', harness: 'pi', name: '等答复任务', cwd: '/fixture/work', agent: { id: 'review', name: '代码审查' }, awaiting: true },
      ],
      lastMessageAt: { 'a-run': now - 60_000, 'a-wait': now - 120_000 },
    },
  })).ok()).toBe(true);

  await signIn(page);
  const toggle = rail(page).getByRole('button', { name: /智能体的会话都在这里/ });
  const agentRow = rail(page).locator('[data-rail-agent="review"]');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(agentRow).toBeVisible();

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(agentRow).toHaveCount(0);
  await expect(toggle.locator('.rail-agent-running')).toHaveText('2 运行中');
  await expect(toggle.locator('.rail-agent-dot')).toBeVisible();
  await expect.poll(async () => (await savedState(page)).agentsFolded).toBe(true);

  await page.reload();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle.locator('.rail-agent-running')).toHaveText('2 运行中');
  await expect(toggle.locator('.rail-agent-dot')).toBeVisible();

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(agentRow).toBeVisible();
  await expect.poll(async () => (await savedState(page)).agentsFolded).toBe(false);
});

test('desktop rail keeps the 能力 collapsible header, 智能体 subtitle, and unchanged row heights', async ({ page, request }, info) => {
  expect((await request.post('/__fixture/reset', {
    data: {
      empty: true,
      backgrounds: [],
      agents: [
        { id: 'watch', name: '代审', onDuty: true },
        { id: 'review', name: '代码审查', builtin: true },
      ],
      sessions: [
        { id: 'a-duty', name: '审登录页', cwd: '/fixture/work', agent: { id: 'watch', name: '代审' } },
        { id: 'a-rev', name: '审接口', cwd: '/fixture/work', agent: { id: 'review', name: '代码审查' } },
        { id: 'w-plain', name: '普通会话', cwd: '/fixture/work' },
      ],
      workspaces: {
        list: [{ path: '/fixture/work', name: 'work', bindings: [] }, { path: '/fixture/alpha', name: 'alpha', bindings: [] }],
      },
    },
  })).ok()).toBe(true);

  await signIn(page);
  const height = async (locator: Locator) => Math.round((await locator.boundingBox())!.height);
  const abilitiesToggle = rail(page).getByRole('button', { name: '能力', exact: true });
  await expect(abilitiesToggle).toBeVisible();
  await expect(abilitiesToggle).toHaveAttribute('aria-expanded', 'true');
  const agentsToggle = rail(page).getByRole('button', { name: /智能体的会话都在这里/ });
  await expect(agentsToggle).toBeVisible();
  await expect(agentsToggle.locator('.shell-workspace-tags')).toHaveText('智能体的会话都在这里');
  expect(await height(rail(page).getByRole('button', { name: '大盘', exact: true }))).toBe(28);
  expect(await height(rail(page).getByRole('button', { name: '技能', exact: true }))).toBe(28);
  expect(await height(agentsToggle)).toBe(36);
  expect(await height(rail(page).locator('[data-rail-agent="watch"]'))).toBe(35);
  expect(await height(rail(page).locator('[data-rail-agent="review"]'))).toBe(35);
  expect(await height(rail(page).getByTitle('/fixture/work', { exact: true }))).toBe(36);
  await rail(page).screenshot({ path: info.outputPath('desktop-rail.png'), animations: 'disabled' });
});
