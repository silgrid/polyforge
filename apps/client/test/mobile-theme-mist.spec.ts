// carries: apps/client/src/renderer/style.css, apps/client/src/renderer/ui/theme.ts, apps/client/src/renderer/SettingsView.tsx, apps/client/src/renderer/settings-view.css, apps/client/src/renderer/pwa.ts
// 设置 → 主题 → 雾青 on a phone: the four swatches share one row, and the page takes pi-web mist's colours.
import { expect, test } from '@playwright/test';
import { colour, mist, mistTokens, pickTheme, savedTheme, settingsDialog, signIn, themeColours, tokens } from './theme-mist-fixture.ts';

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
});

test('on a phone 雾青 sits beside the other swatches and repaints the page; a reload keeps it', async ({ page }) => {
  test.setTimeout(60_000);
  await page.emulateMedia({ colorScheme: 'dark' });
  await signIn(page);
  const theme = await pickTheme(page, '雾青');
  const settings = settingsDialog(page);
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', 'mist');
  expect(await tokens(page)).toEqual(mistTokens);
  expect(await colour(settings)).toBe(mist('--surface'));
  // One row of four swatches, each inside its label and the row inside 设置's content.
  const layout = await theme.evaluate(group => ({
    row: group.getBoundingClientRect().toJSON(),
    content: group.closest('.pf-settings-content')!.getBoundingClientRect().toJSON(),
    labels: [...group.querySelectorAll('label')].map(label => ({
      label: label.getBoundingClientRect().toJSON(), swatch: label.querySelector('.pf-settings-theme-swatch')!.getBoundingClientRect().toJSON(),
    })),
  }));
  expect(layout.labels).toHaveLength(4);
  expect(new Set(layout.labels.map(({ label }) => Math.round(label.top))).size).toBe(1);
  for (const { label, swatch } of layout.labels) {
    expect(swatch.left).toBeGreaterThanOrEqual(label.left - 0.5);
    expect(swatch.right).toBeLessThanOrEqual(label.right + 0.5);
    expect(label.right).toBeLessThanOrEqual(layout.row.right + 0.5);
  }
  expect(layout.row.right).toBeLessThanOrEqual(layout.content.right);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
  // A phone's page goes back to the list of pages, which closes 设置.
  await settings.getByRole('button', { name: '返回设置列表', exact: true }).click();
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();

  expect(await colour(page.locator('.shell-topbar'))).toBe(mist('--sub'));
  expect(await colour(page.locator('.shell-main'))).toBe(mist('--surface'));
  expect(await themeColours(page)).toEqual(['#f4f8f7', '#f4f8f7']);
  await expect.poll(() => savedTheme(page)).toBe('mist');

  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'mist');
  expect(await tokens(page)).toEqual(mistTokens);
  await pickTheme(page, '浅色');
  await expect(html).toHaveAttribute('data-theme', 'light');
  expect(await tokens(page)).toMatchObject({ '--surface': '#fff', '--blue': '#245bce' });
});
