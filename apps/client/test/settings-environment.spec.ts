// carries: apps/client/src/renderer/settings/SettingsEnvironment.tsx, apps/client/src/renderer/settings/settings-environment.css, apps/client/src/renderer/SettingsView.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { goToSettings } from './settings-nav.ts';

// 设置 › 主机 › 开发环境: the host installs no language toolchain; the 开发工具 card gives the prompt an AI agent needs to
// install one into ~/.local, copied whole, then the host's own sections (系统软件包, 容器引擎) follow.

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const region = (page: Page) => settings(page).getByRole('region', { name: '开发环境', exact: true });
const card = (page: Page) => region(page).getByRole('region', { name: '开发工具', exact: true });

async function open(page: Page) {
  expect((await page.request.post('/__fixture/reset', { data: { settings: { cells: [], canAddCells: false } } })).ok()).toBe(true);
  await page.context().clearCookies();
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '开发环境');
  await expect(region(page)).toBeVisible();
}

test.use({ viewport: { width: 1280, height: 800 } });

test('开发工具: no toolchain installer, a prompt for AI that says where and how to install, copied whole @host30', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.route('**/api/host/system-packages', route => route.fulfill({ json: { support: 'ok', auto: true, mirror: 'china', packages: [], missing: [] } }));
  await open(page);
  // Nothing on the page installs a language: no version picker, no 工具链 section.
  await expect(region(page).getByRole('combobox')).toHaveCount(0);
  await expect(region(page).getByRole('heading', { name: '工具链', exact: true })).toHaveCount(0);
  await expect(card(page)).toHaveAttribute('data-settings-section', 'dev-tools');
  const prompt = card(page).getByLabel('装开发工具的提示');
  const text = await prompt.textContent() ?? '';
  // The three rules: into ~/.local, no old toolchains from apt, no npm prefix (nvm refuses it).
  expect(text).toContain('装到 ~/.local 下');
  expect(text).toContain('~/.local/bin');
  expect(text).toMatch(/不要用 apt 装语言工具链/);
  expect(text).toMatch(/不要在 ~\/\.npmrc 里写 prefix.*nvm 会因此拒绝工作/);
  await card(page).getByRole('button', { name: '复制提示', exact: true }).click();
  await expect(card(page)).toContainText('已复制');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);
  // The host's own sections follow the card.
  await expect(region(page).getByRole('region', { name: '系统软件包', exact: true })).toBeVisible();
  // Nothing sticks out sideways at the smallest window the settings spec checks.
  const fit = await settings(page).evaluate(dialog => {
    const content = dialog.querySelector('.pf-settings-content')!;
    const bounds = content.getBoundingClientRect();
    return { content: content.scrollWidth - content.clientWidth, sticking: [...content.querySelectorAll('*')].filter(element => {
      const rect = element.getBoundingClientRect();
      return rect.width > 1 && (rect.right > bounds.right + 1 || rect.left < bounds.left - 1);
    }).map(element => `${element.tagName.toLowerCase()}.${element.getAttribute('class') ?? ''}`) };
  });
  expect(fit).toEqual({ content: 0, sticking: [] });
});
