// carries: apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css, apps/desktop/src/renderer/RailFlyout.tsx, packages/ui/src/kit/client-state.ts
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { signIn } from './page-fixture.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const cards = [
  { name: 'polyforge', pages: ['工单入口', '记忆', 'AIHub'], folded: 'polyforgeFolded' },
  { name: '能力', pages: ['技能', '智能体', '工作流'], folded: 'abilitiesFolded' },
];

test.use({ viewport: { width: 1280, height: 800 } });
test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: {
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

test('the two cards hold their pages in order, open at first; each folds alone and stays folded over a reload, kept in the host\'s state', async ({ page }) => {
  await signIn(page);
  const top = async (locator: Locator) => (await locator.boundingBox())!.y;
  const spaces = rail(page).getByRole('button', { name: '工作空间', exact: true });
  const talks = rail(page).getByRole('button', { name: '对话', exact: true });
  const toggles = cards.map(({ name }) => rail(page).getByRole('button', { name, exact: true }));
  const tops = await Promise.all([...toggles, spaces, talks].map(top));
  expect(tops).toEqual(tops.toSorted((a, b) => a - b));

  for (const [at, { name, pages, folded }] of cards.entries()) {
    const card = rail(page).getByRole('region', { name, exact: true });
    const toggle = toggles[at]!, other = toggles[1 - at]!;
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const links = pages.map(name => card.getByRole('button', { name, exact: true }));
    await expect(card.locator('.shell-rail-links').getByRole('button')).toHaveCount(pages.length);
    const rows = await Promise.all(links.map(top));
    expect(rows).toEqual(rows.toSorted((a, b) => a - b));
    expect(Math.abs(await left(toggle) - await left(spaces))).toBeLessThanOrEqual(1);

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(other).toHaveAttribute('aria-expanded', 'true');
    for (const link of links) await expect(link).toHaveCount(0);
    await expect.poll(async () => (await savedState(page))[folded]).toBe(true);
    await page.reload();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(other).toHaveAttribute('aria-expanded', 'true');
    await toggle.click();
    await expect(links[0]!).toBeVisible();
    await expect.poll(async () => (await savedState(page))[folded]).toBe(false);
  }
});

test('a card\'s items carry no arrow and start one 9px indent in from the card\'s arrow; 普通对话 is 对话 everywhere', async ({ page }) => {
  await signIn(page);
  const spacesArrow = rail(page).getByRole('button', { name: '工作空间', exact: true }).locator('svg');
  for (const { name: label, pages } of cards) {
    const card = rail(page).getByRole('region', { name: label, exact: true });
    const cardArrow = card.getByRole('button', { name: label, exact: true }).locator('svg');
    for (const name of pages) {
      const item = card.getByRole('button', { name, exact: true });
      await expect(item.locator('svg')).toHaveCount(1);
      expect(Math.abs(await left(item.locator('svg')) - await left(cardArrow) - 9), name).toBeLessThanOrEqual(1);
    }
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

test('folded, the strip\'s four cards open their flyouts on hover, focus or a press; a flyout\'s items work as the rail\'s', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await rail(page).getByRole('button', { name: '收起侧栏', exact: true }).click();
  const card = (name: string) => rail(page).locator('.shell-fold-strip').getByRole('button', { name, exact: true });
  const flyout = (name: string) => rail(page).getByRole('group', { name, exact: true });
  await expect(rail(page).locator('.shell-fold-strip').getByRole('button')).toHaveCount(4);

  for (const { name, pages } of cards.toReversed()) {
    await card(name).hover();
    await expect(card(name)).toHaveAttribute('aria-expanded', 'true');
    await expect(flyout(name).getByRole('button')).toHaveCount(pages.length);
    for (const [at, link] of pages.entries()) await expect(flyout(name).getByRole('button').nth(at)).toHaveAccessibleName(link);
  }
  await flyout('polyforge').getByRole('button', { name: '记忆', exact: true }).click();
  await expect(flyout('polyforge')).toHaveCount(0);
  await expect(page.getByRole('main', { name: '记忆', exact: true })).toBeVisible({ timeout: 15_000 });

  await card('工作空间').hover();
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

  await card('对话').focus();
  const talks = flyout('对话');
  await expect(talks.getByRole('button', { name: '根目录闲聊 Pi', exact: true })).toBeVisible();
  await expect(talks.locator('.shell-general-rows')).toHaveCSS('margin-inline-start', '12px');
  await expect(talks.getByRole('button', { name: '新建对话', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(talks).toHaveCount(0);
  await expect(card('对话')).toBeFocused();
  await card('对话').click();
  await expect(talks).toBeVisible();
  await talks.getByRole('button', { name: '根目录闲聊 Pi', exact: true }).click();
  await expect(page.locator('.conversation-pane[data-selected="true"]')).toHaveAttribute('data-session', 'general-1');
  await expect(page.getByText(/普通对话/)).toHaveCount(0);
});
