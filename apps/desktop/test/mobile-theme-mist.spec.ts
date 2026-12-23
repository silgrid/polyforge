// carries: apps/desktop/src/renderer/style.css, packages/ui/src/kit/ui/theme.ts, packages/ui/src/kit/ui/window-chrome.ts, apps/desktop/src/renderer/SettingsView.tsx, apps/desktop/src/renderer/settings-view.css, apps/desktop/src/renderer/pwa.ts, apps/android/app/src/main/kotlin/dev/polyforge/android/ShellPolicy.kt, packages/ui/src/kit/ThemeMenu.tsx
// 设置 → 主题 → 雾青 on a phone: the four swatches share one row, and the page takes pi-web mist's colours; the Android
// app hears it as light with its canvas, for the colour behind its system bars. The top bar's theme menu, the desktop's,
// picks the same choice as 设置 › 外观.
import { expect, test } from '@playwright/test';
import { androidShim } from './android-shim.ts';
import { colour, mist, mistTokens, pickTheme, savedTheme, settingsDialog, signIn, themeButton, themeColours, tokens } from './theme-mist-fixture.ts';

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
    expect(swatch.width).toBeGreaterThanOrEqual(60);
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

test('in the Android app each palette reaches the app as its scheme with its canvas; 跟随系统 without one @phone-390-only', async ({ page }) => {
  test.setTimeout(60_000);
  // The app's side of polyforgeAndroid (WebShell's listener): records what the shim posts.
  await page.addInitScript(() => {
    const posted: unknown[] = [];
    Object.assign(window, { __posted: posted, polyforgeAndroid: { onmessage: null, postMessage: (m: unknown) => posted.push(m) } });
  });
  await page.addInitScript(androidShim('0.3.0-dev.30'));
  const themes = () => page.evaluate(() => (window as unknown as { __posted: unknown[] }).__posted
    .flatMap(m => typeof m === 'string' ? [JSON.parse(m) as { t: string }] : []).filter(m => m.t === 'theme'));
  await page.emulateMedia({ colorScheme: 'dark' });
  await signIn(page);
  await expect(page.locator('html')).toHaveAttribute('data-shell', 'android');
  const system = { t: 'theme', value: 'system' };
  await expect.poll(themes).toEqual([system]);
  await pickTheme(page, '雾青');
  const mistTheme = { t: 'theme', value: 'light', canvas: '#ecf3f0' };
  await expect.poll(themes).toEqual([system, mistTheme]);
  const settings = settingsDialog(page);
  const theme = settings.getByRole('group', { name: /^主题/ });
  for (const [label, value, canvas] of [['浅色', 'light', '#f7f7f8'], ['深色', 'dark', '#1e1e20']]) {
    await theme.getByText(label, { exact: true }).click();
    await expect.poll(async () => (await themes()).at(-1)).toEqual({ t: 'theme', value, canvas });
  }
  await theme.getByText('跟随系统', { exact: true }).click();
  await expect.poll(async () => (await themes()).at(-1)).toEqual(system);
  expect(await themes()).toHaveLength(5);
});

test('on a phone the top bar\'s theme menu sits after the tools and names the choice 设置 › 外观 shows', async ({ page }) => {
  await signIn(page);
  const tools = page.getByRole('group', { name: '工作区工具' }).getByRole('button');
  await expect(tools.last()).toHaveAccessibleName(/^主题：/);
  await expect(themeButton(page)).toHaveCount(1);
});
