// carries: apps/desktop/src/renderer/style.css, packages/ui/src/kit/ui/theme.ts, packages/ui/src/kit/ui/window-chrome.ts, apps/desktop/src/renderer/SettingsView.tsx, apps/desktop/src/renderer/settings-view.css, apps/desktop/src/renderer/pwa.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, packages/ui/src/kit/session-markdown.css, packages/ui/src/kit/MarkdownDiagram.tsx, packages/ui/src/kit/client-state.ts, packages/ui/src/kit/ThemeMenu.tsx
// 设置 → 主题 → 雾青: pi-web's mist (pi-web app/globals.css [data-theme="mist"]) in this page's tokens. It is a light
// palette, so whatever branches on light or dark (color-scheme, diagrams, code colours, the client apps) takes it as light.
import { expect, test } from '@playwright/test';
import { appBridge, checkThemeMenu, chooseTheme, colour, line, mist, mistLine, mistTokens, pickTheme, rail, savedTheme, settingsDialog, signIn, themeButton, themeColours, themeSources, tokens } from './theme-mist-fixture.ts';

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
  expect(await line(page)).toBe(mistLine.desktop);
  // 设置 itself: its pane, its category list, the current category (its blue over the list's), the picked segment.
  expect(await colour(settings)).toBe(mist('--surface'));
  expect(await colour(settings.locator('.pf-settings-categories'))).toBe(mist('--sub'));
  const current = settings.locator('.pf-settings-categories [aria-current]');
  expect([await colour(current), await colour(current, 'color')]).toEqual(['color(srgb 0.802275 0.864863 0.851529)', mist('--blue')]);
  expect(await colour(theme.locator('label[data-checked]'))).toBe(mist('--surface'));
  await settings.getByRole('button', { name: '关闭设置', exact: true }).click();

  // The shell: canvas, the sidebar, the toolbar, the main area, the text, a divider.
  expect(await colour(page.locator('.app-shell'))).toBe(mist('--canvas'));
  expect(await colour(rail(page))).toBe(mist('--sub'));
  expect(await colour(page.locator('.shell-topbar'))).toBe(mist('--sub'));
  expect(await colour(page.locator('.shell-main'))).toBe(mist('--surface'));
  expect(await colour(page.locator('.app-shell'), 'color')).toBe(mist('--text'));
  expect(await colour(page.locator('.shell-topbar'), 'border-bottom-color')).toBe('rgba(24, 70, 54, 0.14)');
  // The toolbar's theme button names the choice; the browser's bars take mist's surface.
  await expect(themeButton(page)).toHaveAccessibleName('主题：雾青');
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
  await settings.getByRole('radio', { name: '浅色', exact: true }).check();
  await expect(html).toHaveAttribute('data-theme', 'light');
  expect(await tokens(page)).toMatchObject({ '--canvas': '#f7f7f8', '--surface': '#fff', '--blue': '#245bce', '--line-solid': '#dddddf' });
  expect(await line(page)).toBe('rgb(20 22 30 / .09)');
  expect(await colour(settings)).toBe('rgb(255, 255, 255)');
  await settings.getByRole('radio', { name: '深色', exact: true }).check();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  expect(await html.evaluate(root => getComputedStyle(root).colorScheme)).toBe('dark');
  expect(await tokens(page)).toMatchObject({ '--canvas': '#1e1e20', '--surface': '#1a1a1c', '--blue': '#a4c2f4', '--line-solid': '#3b3b40' });
  expect(await line(page)).toBe('rgb(255 255 255 / .09)');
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
  // The toolbar's menu goes to dark from 雾青, and mermaid redraws in its dark colours.
  await chooseTheme(page, '深色');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect.poll(node).not.toBe('rgb(236, 236, 255)');
});

test('the top bar\'s theme menu lists 设置\'s four choices; 雾青 is saved and kept after a reload; 跟随系统 follows the system', async ({ page }) => {
  test.setTimeout(60_000);
  await checkThemeMenu(page);
});
