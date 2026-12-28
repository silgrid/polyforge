// carries: apps/desktop/src/renderer/tokens.css, apps/desktop/src/renderer/style.css, apps/desktop/src/renderer/app-shell.css, packages/ui/src/models/model-controls.css, packages/ui/src/kit/list-filters.css, packages/ui/src/session/composer-menu.css
// Every text keeps WCAG's 4.5 in the three themes. The see-through menus (tokens.css --glass) are measured over black
// and over white, the extremes of what can lie behind them.
import { expect, test } from '@playwright/test';
import type { Locator } from '@playwright/test';
import { openComposerSession } from './composer-layout.ts';
import { contrasts } from './contrast.ts';
import { chooseTheme, rail } from './theme-mist-fixture.ts';

const readable = async (surface: Locator, name: string, least: number) => {
  const found = await contrasts(surface);
  expect(found.length, name).toBeGreaterThanOrEqual(least);
  expect(found.filter(({ ratio }) => ratio < 4.5), name).toEqual([]);
};
const checkMenu = async (menu: Locator, name: string, least: number) => {
  await expect(menu).toBeVisible();
  await menu.locator('[role="option"]:not([aria-selected="true"]), .checkbox-select-option').last().hover();
  for (const behind of ['#000', '#fff']) {
    await menu.evaluate((element, background) => {
      const sheet = Object.assign(document.createElement('div'), { id: 'behind' });
      sheet.style.cssText = `position: fixed; inset: -3000px; z-index: 19; pointer-events: none; background: ${background}`;
      element.before(sheet);
    }, behind);
    await readable(menu, `${name} over ${behind}`, least);
    await menu.evaluate(() => document.getElementById('behind')!.remove());
  }
};

test.use({ viewport: { width: 1280, height: 800 } });

for (const [theme, label] of [['light', '浅色'], ['dark', '深色'], ['mist', '雾青']] as const) {
  test(`in ${theme} the see-through menus and a hovered sidebar row stay readable`, async ({ page, request }) => {
    test.setTimeout(60_000);
    await openComposerSession(page, request);
    await chooseTheme(page, label);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);

    await page.getByRole('button', { name: '选择模型', exact: true }).click();
    await checkMenu(page.locator('.session-option-menu'), 'the model menu', 2);
    await page.keyboard.press('Escape');
    const message = page.getByRole('textbox', { name: '消息', exact: true });
    await message.fill('/');
    await checkMenu(page.locator('.composer-menu[data-menu="slash"]'), 'the command menu', 10);
    await message.fill('');

    for (const row of [rail(page).locator('.shell-session-item:not([data-current])').first(), rail(page).locator('.shell-workspace > .shell-directory-head').first()]) {
      await row.hover();
      await readable(row, 'a hovered sidebar row', 2);
    }

    expect((await request.post('/__fixture/reset', { data: { clientState: { theme },
      workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'default', projects: ['polyforge'] }] }] } } })).ok()).toBe(true);
    await page.route('**/api/polyforge/work-items?*', route => route.fulfill({ json: { pairs: [{ profile: 'default', project: 'polyforge' }], items: [
      { id: 'wi_1', slug: 'polyforge#1', project: 'polyforge', profile: 'default', goal: '订单导出超过一万行会超时', status: 'running', bundle_name: 'develop' },
    ] } }));
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await rail(page).getByRole('button', { name: '工单入口', exact: true }).click();
    await page.locator('.work-status-filter .checkbox-select-button').click();
    await checkMenu(page.locator('.work-status-filter .checkbox-select-popup'), 'the filter menu', 8);
  });
}
