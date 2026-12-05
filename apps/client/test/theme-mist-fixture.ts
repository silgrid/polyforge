// carries: apps/client/src/renderer/style.css, apps/client/src/renderer/ui/theme.ts, apps/client/src/renderer/SettingsView.tsx
// What the 雾青 specs share (theme-mist.spec.ts desktop, mobile-theme-mist.spec.ts phone): the mapped tokens and the steps.
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

/** pi-web's mist variables as this page's tokens (the mapping table in lanes/D29/THEME/handoff.md). */
export const mistTokens = {
  '--canvas': '#ecf3f0', '--surface': '#f4f8f7', '--sub': '#e9f0ee', '--hover': '#e0eae7', '--nav-active': '#d7e4df',
  '--line': '#afc4ba', '--text': '#202e2b', '--dim': '#455f56', '--muted': '#52685f', '--blue': '#1e6559',
  '--blue-hover': '#174f46', '--blue-bg': '#e0efeb', '--session-subtle': 'rgb(24 65 50 / .04)',
};
export type Token = keyof typeof mistTokens;
export const rgb = (hex: string) => `rgb(${[1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)).join(', ')})`;
export const mist = (token: Token) => rgb(mistTokens[token]);

export const tokens = (page: Page) => page.locator('html').evaluate((root, names) =>
  Object.fromEntries(names.map(name => [name, getComputedStyle(root).getPropertyValue(name).trim()])), Object.keys(mistTokens));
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
  await page.getByLabel('主机密码').fill('fixture-secret');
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
  await theme.getByText(label, { exact: true }).click();
  await expect(theme.getByRole('radio', { name: label })).toBeChecked();
  return theme;
}
