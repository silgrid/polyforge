// carries: apps/desktop/src/renderer/style.css, packages/ui/src/kit/ui/theme.ts, apps/desktop/src/renderer/SettingsView.tsx, packages/ui/src/kit/ThemeMenu.tsx
// What the 雾青 specs share (theme-mist.spec.ts desktop, mobile-theme-mist.spec.ts phone): the mapped tokens and the steps.
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

/** pi-web's mist variables as this page's tokens. */
export const mistTokens = {
  '--canvas': '#ecf3f0', '--surface': '#f4f8f7', '--sub': '#e9f0ee', '--hover': '#e0eae7', '--nav-active': '#d7e4df',
  '--line-solid': '#afc4ba', '--text': '#202e2b', '--dim': '#455f56', '--muted': '#52685f', '--blue': '#1e6559',
  '--blue-hover': '#174f46', '--blue-bg': '#e0efeb', '--session-subtle': 'rgb(24 65 50 / .04)',
};
/** Its divider on a 高清屏 (a phone) and, lighter, on a 普通屏 (this desktop). */
export const mistLine = { phone: 'rgb(24 70 54 / .2)', desktop: 'rgb(24 70 54 / .14)' };
export type Token = keyof typeof mistTokens;
export const rgb = (hex: string) => `rgb(${[1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)).join(', ')})`;
export const mist = (token: Token) => rgb(mistTokens[token]);

export const tokens = (page: Page) => page.locator('html').evaluate((root, names) =>
  Object.fromEntries(names.map(name => [name, getComputedStyle(root).getPropertyValue(name).trim()])), Object.keys(mistTokens));
export const line = (page: Page) => page.locator('html').evaluate(root => getComputedStyle(root).getPropertyValue('--line').trim());
export const colour = (locator: Locator, property = 'background-color') =>
  locator.first().evaluate((element, name) => getComputedStyle(element).getPropertyValue(name), property);
export const themeColours = (page: Page) =>
  page.evaluate(() => [...document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')].map(meta => meta.content));
export const savedTheme = async (page: Page) => (await (await page.request.get('/api/client-state')).json()).state.theme;
export const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
export const settingsDialog = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });

/**
 * The client app's bridge as its preload exposes it: setThemeSource takes only system, light or dark and throws on
 * anything else (main/window-chrome.ts themeSourceSetter; the Android and iOS shells alike). `window.themeSources`
 * records each call: its theme, and the canvas after a space when the page gave one.
 */
export async function appBridge(page: Page) {
  await page.addInitScript(() => {
    const themeSources: string[] = [];
    const state = { version: '0.3.0', available: false, phase: 'idle' };
    Object.assign(window, {
      themeSources,
      polyforgeClient: {
        setThemeSource: (theme: string, canvas?: string) => {
          if (theme !== 'system' && theme !== 'light' && theme !== 'dark') throw new TypeError('Invalid theme source.');
          themeSources.push(canvas === undefined ? theme : `${theme} ${canvas}`);
        },
        state: async () => state, check: async () => state, install: async () => state, onChange: () => () => undefined,
      },
    });
  });
}
export const themeSources = (page: Page) => page.evaluate(() => (window as unknown as { themeSources: string[] }).themeSources);

export async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

/**
 * Opens 设置 (on a phone through the session navigation, then 外观 from its list of pages) and picks `label` among the
 * 主题 swatches.
 */
export async function pickTheme(page: Page, label: string) {
  const phone = !(await rail(page).getByRole('button', { name: '设置', exact: true }).isVisible());
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  if (phone) await settingsDialog(page).getByRole('navigation', { name: '设置分类' }).getByRole('button', { name: '外观', exact: true }).click();
  const theme = settingsDialog(page).getByRole('group', { name: /^主题/ });
  // A phone's swatches cover their radios; a desktop's segments are the radios.
  await (phone ? theme.getByText(label, { exact: true }).click() : theme.getByRole('radio', { name: label, exact: true }).check());
  await expect(theme.getByRole('radio', { name: label })).toBeChecked();
  return theme;
}

/** The top bar's theme button (ThemeMenu.tsx): its name says the choice, 「主题：雾青」. */
export const themeButton = (page: Page) => page.getByRole('button', { name: /^主题：/ });
/** The top bar's theme menu, open. */
export const themeMenu = (page: Page) => page.getByRole('menu', { name: '主题', exact: true });

/** Picks `label` in the top bar's theme menu; the menu closes and the button names the choice. */
export async function chooseTheme(page: Page, label: '跟随系统' | '浅色' | '雾青' | '深色') {
  await themeButton(page).click();
  await themeMenu(page).getByRole('menuitemradio', { name: label, exact: true }).click();
  await expect(themeMenu(page)).toBeHidden();
  await expect(themeButton(page)).toHaveAccessibleName(`主题：${label}`);
}

/** The open theme menu draws one check, on `label`: an icon of its own after the choice's, and none of the shared popover's. */
export async function expectOneCheck(page: Page, label: string) {
  const checks = await themeMenu(page).getByRole('menuitemradio').evaluateAll(items => items.map(item =>
    [item.textContent, item.querySelectorAll('.shell-icon').length, getComputedStyle(item, '::after').content]));
  expect(checks).toEqual(['跟随系统', '浅色', '雾青', '深色'].map(name => [name, name === label ? 2 : 1, 'none']));
}

/**
 * The top bar's theme menu, on a desktop or a phone: the same four choices as 设置 › 外观, the current one with one check; a pick
 * applies and is saved (a reload keeps it); 跟随系统 follows the system's changes; Esc and a click outside close it.
 */
export async function checkThemeMenu(page: Page) {
  const html = page.locator('html');
  await page.emulateMedia({ colorScheme: 'light' });
  await signIn(page);
  const button = themeButton(page);
  await expect(button).toHaveAccessibleName('主题：跟随系统');
  await expect(button).toHaveAttribute('aria-haspopup', 'menu');
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await button.click();
  const menu = themeMenu(page);
  await expect(button).toHaveAttribute('aria-expanded', 'true');
  const items = menu.getByRole('menuitemradio');
  await expect(items).toHaveText(['跟随系统', '浅色', '雾青', '深色']);
  for (const [i, checked] of ['true', 'false', 'false', 'false'].entries()) await expect(items.nth(i)).toHaveAttribute('aria-checked', checked);
  await expectOneCheck(page, '跟随系统');
  // Below the button, its right edge at the button's, inside the window.
  const [box, list] = [await button.boundingBox(), await menu.boundingBox()];
  expect(list!.y).toBeGreaterThanOrEqual(box!.y + box!.height - 1);
  expect(Math.abs(list!.x + list!.width - (box!.x + box!.width))).toBeLessThanOrEqual(1);
  expect(list!.x).toBeGreaterThanOrEqual(0);
  // Esc closes it and gives the button the focus back; so does a click outside, without choosing.
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(button).toBeFocused();
  await button.click();
  await expect(menu).toBeVisible();
  await page.locator('.shell-main').click({ position: { x: 5, y: 5 } });
  await expect(menu).toBeHidden();
  await expect(html).toHaveAttribute('data-theme', 'light');

  await chooseTheme(page, '雾青');
  await expect(html).toHaveAttribute('data-theme', 'mist');
  await expect.poll(() => savedTheme(page)).toBe('mist');
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'mist');
  await expect(themeButton(page)).toHaveAccessibleName('主题：雾青');
  await themeButton(page).click();
  await expect(themeMenu(page).getByRole('menuitemradio', { name: '雾青', exact: true })).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');

  // 跟随系统: the system's dark, then its light.
  await chooseTheme(page, '跟随系统');
  await expect.poll(() => savedTheme(page)).toBe('system');
  await expect(html).toHaveAttribute('data-theme', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(html).toHaveAttribute('data-theme', 'light');
}
