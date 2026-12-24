// carries: apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/* apps/desktop/src/renderer/SettingsView.tsx packages/ui/src/settings/SettingsInterface.tsx packages/ui/src/files/WorkspaceShell.tsx packages/ui/src/kit/shell-preferences.ts apps/desktop/src/renderer/index.html
import { expect, test } from '@playwright/test';
import { goToSettings } from './settings-nav.ts';

// The built page as a host serves it, under index.html's CSP: the Shell panel's terminal (the fixture's fake one) and
// 设置 → 界面 → 终端, wired through App and saved in the host's client state.

test('the built page draws the terminal\'s cursor under its CSP, and 设置 → 界面 → 终端 applies to it and saves on the host', async ({ page, request }, info) => {
  // A font size saved earlier on this host.
  expect((await request.post('/__fixture/reset', { data: { clientState: { terminalFontSize: 15 } } })).ok()).toBe(true);
  const patches: Record<string, unknown>[] = [];
  const columns: number[] = [];
  page.on('request', sent => {
    const path = new URL(sent.url()).pathname;
    if (sent.method() === 'PATCH' && path === '/api/client-state') patches.push(sent.postDataJSON());
    const body = /^\/api\/stream\/[\w-]+\/shell$/.test(path) ? sent.postDataJSON() : undefined;
    if (body?.type === 'open' || body?.type === 'resize') columns.push(body.cols);
  });
  const saved = () => Object.assign({}, ...patches);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/');
  const login = page.getByRole('button', { name: '设置主机', exact: true });
  await expect.poll(() => login.evaluate(button => {
    const { x, y, width, height } = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  })).toBe(true);
  await login.click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();

  await page.getByRole('button', { name: '终端', exact: true }).click();
  const shell = page.getByRole('complementary', { name: '终端', exact: true });
  await expect(shell.getByRole('status')).toHaveText('已连接');
  const rows = shell.locator('.xterm-rows');
  const fontSize = () => rows.evaluate(element => getComputedStyle(element).fontSize);
  await expect(rows).toContainText('~ $');
  await expect.poll(fontSize).toBe('15px');
  const cursor = rows.locator('.xterm-cursor');
  await expect(cursor).toHaveClass(/xterm-cursor-blink/);
  expect(await cursor.evaluate(cell => cell.getBoundingClientRect().width)).toBeGreaterThan(4);
  await expect.poll(() => cursor.evaluate(cell => getComputedStyle(cell).backgroundColor)).toBe('rgb(139, 186, 255)');

  // Changed while the terminal shows, a setting applies at once.
  await page.getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await goToSettings(page, '终端');
  const size = settings.getByRole('textbox', { name: '字号', exact: true });
  const preview = settings.locator('.pf-terminal-preview');
  await expect(preview).toHaveCSS('font-size', '15px');
  await expect(size).toHaveValue('15');
  await size.fill('17');
  await size.press('Enter');
  await settings.getByRole('radio', { name: '下划线' }).check();
  await expect.poll(fontSize).toBe('17px');
  await expect.poll(saved).toMatchObject({ terminalFontSize: 17, terminalCursorStyle: 'underline' });
  // The preview under them shows the same.
  await expect(preview).toHaveCSS('font-size', '17px');
  await expect(preview.locator('i')).toHaveAttribute('data-cursor', 'underline');
  await expect(preview).toHaveCSS('background-color', await page.locator('.xterm-viewport, .xterm-scrollable-element').first().evaluate(node => getComputedStyle(node).backgroundColor));
  const at17 = columns.at(-1)!;
  await page.keyboard.press('Escape');
  await shell.locator('.xterm-screen').click();
  await expect(cursor).toHaveClass(/xterm-cursor-underline/);

  // Changed while Shell is closed, it applies when Shell shows again, and the terminal is fitted to its panel then.
  await shell.getByRole('button', { name: '关闭终端栏', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '终端');
  await size.fill('12');
  await size.press('Enter');
  await expect.poll(saved).toMatchObject({ terminalFontSize: 12 });
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '终端', exact: true }).click();
  await expect.poll(fontSize).toBe('12px');
  await expect.poll(() => columns.at(-1)).toBeGreaterThan(at17);
  await expect(cursor).toHaveClass(/xterm-cursor-underline/);

  // The page fits the dialog at 1280x800, its custom font field included (as settings.spec.ts checks every page).
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await goToSettings(page, '终端');
  await settings.getByRole('combobox', { name: '字体', exact: true }).selectOption('custom');
  await expect(settings.getByRole('textbox', { name: '自定义字体' })).toBeVisible();
  await page.screenshot({ path: info.outputPath('shell-settings.png') });
  expect(await settings.evaluate(dialog => {
    const content = dialog.querySelector('.pf-settings-content')!;
    const bounds = content.getBoundingClientRect();
    return [dialog.scrollWidth - dialog.clientWidth, content.scrollWidth - content.clientWidth, content.scrollHeight - content.clientHeight, [...content.querySelectorAll('*')].filter(element => {
      const rect = element.getBoundingClientRect();
      return rect.width > 1 && (rect.right > bounds.right + 1 || rect.left < bounds.left - 1);
    }).length];
  })).toEqual([0, 0, 0, 0]);
});
