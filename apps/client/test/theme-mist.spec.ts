// carries: apps/client/src/renderer/style.css, apps/client/src/renderer/ui/theme.ts, apps/client/src/renderer/ui/window-chrome.ts, apps/client/src/renderer/SettingsView.tsx, apps/client/src/renderer/settings-view.css, apps/client/src/renderer/pwa.ts, apps/client/src/renderer/App.tsx, apps/client/src/renderer/session-markdown.css, apps/client/src/renderer/MarkdownDiagram.tsx, apps/client/src/renderer/client-state.ts
// 设置 → 主题 → 雾青: pi-web's mist (pi-web app/globals.css [data-theme="mist"]) in this page's tokens. It is a light
// palette, so whatever branches on light or dark (color-scheme, diagrams, code colours, the client apps) takes it as light.
import { expect, test } from '@playwright/test';
import { appBridge, colour, mist, mistTokens, pickTheme, rail, savedTheme, settingsDialog, signIn, themeColours, themeSources, tokens } from './theme-mist-fixture.ts';

test.use({ viewport: { width: 1280, height: 800 } });

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
});

test('设置 → 主题 offers 雾青 after 浅色; it repaints the page in pi-web mist\'s colours and stays after a reload', async ({ page }) => {
  test.setTimeout(60_000);
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await appBridge(page);
  // The system is dark: 雾青 does not follow it.
  await page.emulateMedia({ colorScheme: 'dark' });
  await signIn(page);
  await expect.poll(() => themeSources(page)).toEqual(['system']);
  const theme = await pickTheme(page, '雾青');
  await expect(theme.locator('label')).toHaveText(['跟随系统', '浅色', '雾青', '深色']);
  const html = page.locator('html');
  const settings = settingsDialog(page);
  await expect(html).toHaveAttribute('data-theme', 'mist');
  await expect(settings).toHaveAttribute('data-theme', 'mist');
  expect(await html.evaluate(root => [root.style.colorScheme, getComputedStyle(root).colorScheme])).toEqual(['light', 'light']);
  expect(await tokens(page)).toEqual(mistTokens);
  // 设置 itself: its pane, its category list, the current category, the picked swatch.
  expect(await colour(settings)).toBe(mist('--surface'));
  expect(await colour(settings.locator('.pf-settings-categories'))).toBe(mist('--sub'));
  const current = settings.locator('.pf-settings-categories [aria-current]');
  expect([await colour(current), await colour(current, 'color')]).toEqual([mist('--blue-bg'), mist('--blue')]);
  expect(await colour(theme.locator('input:checked + .pf-settings-theme-swatch'), 'border-top-color')).toBe(mist('--blue'));
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();

  // The shell: canvas, the sidebar, the toolbar, the main area, the text, a divider.
  expect(await colour(page.locator('.app-shell'))).toBe(mist('--canvas'));
  expect(await colour(rail(page))).toBe(mist('--sub'));
  expect(await colour(page.locator('.shell-topbar'))).toBe(mist('--sub'));
  expect(await colour(page.locator('.shell-main'))).toBe(mist('--surface'));
  expect(await colour(page.locator('.app-shell'), 'color')).toBe(mist('--text'));
  expect(await colour(page.locator('.shell-topbar'), 'border-bottom-color')).toBe(mist('--line'));
  // A light theme: the toolbar's switch offers dark; the browser's bars take mist's surface.
  await expect(page.getByRole('button', { name: '切换深色主题', exact: true })).toBeVisible();
  expect(await themeColours(page)).toEqual(['#f4f8f7', '#f4f8f7']);
  // Saved on the workstation; the app hears light, the one it knows of 雾青's scheme, with 雾青's canvas for its window,
  // and nothing threw.
  await expect.poll(() => savedTheme(page)).toBe('mist');
  expect(await themeSources(page)).toEqual(['system', 'light #ecf3f0']);
  expect(errors).toEqual([]);

  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'mist');
  expect(await tokens(page)).toEqual(mistTokens);
  await expect.poll(() => themeSources(page)).toEqual(['light #ecf3f0']);
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  await expect(settings.getByRole('radio', { name: '雾青' })).toBeChecked();

  // Back to 浅色 and 深色: their own tokens again.
  await settings.getByText('浅色', { exact: true }).click();
  await expect(html).toHaveAttribute('data-theme', 'light');
  expect(await tokens(page)).toMatchObject({ '--canvas': '#f7f7f8', '--surface': '#fff', '--blue': '#245bce', '--line': '#dddddf' });
  expect(await colour(settings)).toBe('rgb(255, 255, 255)');
  await settings.getByText('深色', { exact: true }).click();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  expect(await html.evaluate(root => getComputedStyle(root).colorScheme)).toBe('dark');
  expect(await tokens(page)).toMatchObject({ '--canvas': '#1e1e20', '--surface': '#1a1a1c', '--blue': '#a4c2f4', '--line': '#3b3b40' });
  expect(await themeColours(page)).toEqual(['#1a1a1c', '#1a1a1c']);
  await expect.poll(() => themeSources(page)).toEqual(['light #ecf3f0', 'light #f7f7f8', 'dark #1e1e20']);
  await expect.poll(() => savedTheme(page)).toBe('dark');
  expect(errors).toEqual([]);
});

test('under 雾青 on a dark system, code, SVG and mermaid in a reply draw as light', async ({ page }) => {
  test.setTimeout(90_000);
  const fence = (language: string, code: string) => ['```' + language, code, '```'].join('\n');
  const svg = '<svg viewBox="0 0 160 40"><text x="12" y="25">雾青</text></svg>';
  const flow = 'graph TD\n  A[开始] --> B[发布]';
  const text = [fence('javascript', 'const answer = "ok";'), '', fence('svg', svg), '', fence('mermaid', flow)].join('\n');
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '画图' }, { role: 'assistant', content: text }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await page.emulateMedia({ colorScheme: 'dark' });
  await signIn(page);
  await pickTheme(page, '雾青');
  await settingsDialog(page).getByRole('button', { name: '关闭设置', exact: true }).click();
  await rail(page).getByRole('button', { name: 'Pi 历史 Pi', exact: true }).click();
  const markdown = page.getByRole('region', { name: '会话历史' }).locator('.session-markdown');

  // Code colours are the tokens: mist's accent for a keyword, the light green for a string.
  const code = markdown.locator('.code-highlight');
  await expect(code.locator('.token.keyword').first()).toHaveText('const');
  expect(await colour(code.locator('.token.keyword'), 'color')).toBe(mist('--blue'));
  expect(await colour(code.locator('.token.string'), 'color')).toBe('rgb(22, 100, 75)');
  // An SVG without colours of its own draws in mist's text colour.
  const picture = markdown.getByRole('img', { name: 'SVG 图' });
  await expect(picture.locator('text')).toHaveText('雾青');
  expect(await picture.evaluate(host => getComputedStyle(host.shadowRoot!.querySelector('text')!).fill)).toBe(mist('--text'));
  // mermaid draws with its light theme ('default', node fill #ececff), not its dark one.
  const diagram = markdown.locator('.session-diagram').last().getByRole('img');
  await expect(diagram.locator('svg')).toBeVisible({ timeout: 15_000 });
  const node = () => diagram.locator('.node rect, .node path, .node polygon').first().evaluate(element => getComputedStyle(element).fill);
  expect(await node()).toBe('rgb(236, 236, 255)');
  // The toolbar's switch goes to dark from 雾青, and mermaid redraws in its dark colours.
  await page.getByRole('button', { name: '切换深色主题', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect.poll(node).not.toBe('rgb(236, 236, 255)');
});

test('the top bar\'s switch from 雾青 to 深色 and back returns to 雾青, after a reload too; 浅色 returns to 浅色', async ({ page }) => {
  const html = page.locator('html');
  const settings = settingsDialog(page);
  const toDark = page.getByRole('button', { name: '切换深色主题', exact: true });
  const toLight = page.getByRole('button', { name: '切换浅色主题', exact: true });
  await signIn(page);
  await pickTheme(page, '雾青');
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await toDark.click();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect.poll(() => savedTheme(page)).toBe('dark');
  await toLight.click();
  await expect(html).toHaveAttribute('data-theme', 'mist');
  await expect.poll(() => savedTheme(page)).toBe('mist');
  // The memory is the host's client state: a reload keeps it.
  await toDark.click();
  await expect.poll(() => savedTheme(page)).toBe('dark');
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await toLight.click();
  await expect(html).toHaveAttribute('data-theme', 'mist');
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  await expect(settings.getByRole('radio', { name: '雾青' })).toBeChecked();
  // 浅色 chosen in 设置 is the one the switch returns to from then on.
  await settings.getByText('浅色', { exact: true }).click();
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();
  await toDark.click();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await toLight.click();
  await expect(html).toHaveAttribute('data-theme', 'light');
});
