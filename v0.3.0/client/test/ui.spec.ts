// carries: v0.3.0/client/src/renderer/ui/**, v0.3.0/client/src/renderer/desktop-surfaces.css, v0.3.0/client/src/renderer/style.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { viteHarness } from './vite-harness.ts';

let vite: Awaited<ReturnType<typeof viteHarness>>;
let base: string;
test.use({ viewport: { width: 1440, height: 900 } });
test.beforeAll(async ({}, testInfo) => {
  vite = await viteHarness('test/ui-fixture.tsx', join(testInfo.project.outputDir, 'ui-vite-cache'));
  base = `${vite.origin}/test/ui-fixture.html`;
});
test.afterAll(async () => { await vite?.close(); });

async function load(page: Page, query = '') {
  await page.goto(`${base}${query}`);
  await expect(page.getByRole('heading', { name: '桌面公共层' })).toBeVisible();
}
const events = (page: Page) => page.evaluate(() => (window as Window & { uiEvents?: string[] }).uiEvents ?? []);
const style = (page: Page, selector: string, property: string, pseudo?: string) =>
  page.locator(selector).first().evaluate((element, [name, kind]) => getComputedStyle(element, kind || null).getPropertyValue(name!), [property, pseudo]);
const box = async (page: Page, selector: string) => (await page.locator(selector).first().boundingBox())!;
/** The RGB of one screen pixel: a 1×1 PNG's only scanline is its raw pixel whatever the filter. */
async function pixel(page: Page, x: number, y: number) {
  const png = await page.screenshot({ clip: { x: Math.round(x), y: Math.round(y), width: 1, height: 1 } });
  const data: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString('ascii', at + 4, at + 8) === 'IDAT') data.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  return [...inflateSync(Buffer.concat(data)).subarray(1, 4)];
}

test('Dialog opens modal on the first field, closes on Esc or its close button, and returns focus to the trigger', async ({ page }) => {
  await load(page);
  const trigger = page.getByRole('button', { name: '新增项目' });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: '新增项目' });
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate(element => element.matches(':modal'))).toBe(true);
  await expect(dialog.getByLabel('项目名称')).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(await events(page)).toEqual(['add-project:close']);

  await trigger.click();
  await dialog.getByRole('button', { name: '关闭', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await trigger.click();
  await dialog.getByRole('button', { name: '取消' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  expect(await events(page)).toEqual(['add-project:close', 'add-project:close', 'add-project:cancel']);
});

test('Dialog submits its form on Enter, shows a field error, and the toast that follows disappears by itself', async ({ page }) => {
  await load(page);
  await page.getByRole('button', { name: '新增项目' }).click();
  const dialog = page.getByRole('dialog', { name: '新增项目' });
  const name = dialog.getByLabel('项目名称');
  await name.press('Enter');
  await expect(dialog.getByRole('alert')).toHaveText('请填写项目名称。');
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await expect(name).toHaveAccessibleDescription('请填写项目名称。');
  await name.fill('原型验证');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await name.press('Enter');
  await expect(dialog).toHaveCount(0);
  const status = page.getByRole('status');
  await expect(status).toHaveText('已添加项目 原型验证');
  const shown = Date.now();
  await expect(status).toHaveCount(0, { timeout: 6_000 });
  expect(Date.now() - shown).toBeGreaterThan(3_500);
  expect(await events(page)).toEqual(['add-project:submit']);
});

test('Field links its hint to the control', async ({ page }) => {
  await load(page);
  await expect(page.getByLabel('会话名称')).toHaveAccessibleDescription('最多 40 个字。');
});

test('ConfirmDialog starts on cancel, confirms, and ignores Esc while busy', async ({ page }) => {
  await load(page);
  await page.getByRole('button', { name: '重置原型' }).click();
  const confirm = page.getByRole('dialog', { name: '重置原型？' });
  await expect(confirm).toHaveAccessibleDescription('本次演示中的输入和选择将恢复到初始状态。');
  await expect(confirm.getByRole('button', { name: '取消' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(page.getByRole('button', { name: '重置原型' })).toBeFocused();

  await page.getByRole('button', { name: '重置原型' }).click();
  await confirm.getByRole('button', { name: '重置', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(page.getByRole('status')).toHaveText('已重置');
  expect(await events(page)).toEqual(['confirm:cancel', 'confirm:ok']);

  await page.getByRole('button', { name: '移除 AIHub' }).click();
  const remove = page.getByRole('dialog', { name: '移除 AIHub lab？' });
  const action = remove.getByRole('button', { name: '确认移除' });
  await expect(action).toHaveAttribute('data-kind', 'danger');
  expect(await action.evaluate(element => getComputedStyle(element).backgroundColor)).toBe('rgb(156, 51, 65)');
  await action.click();
  await expect(action).toBeDisabled();
  await expect(remove.getByRole('button', { name: '取消' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(remove).toBeVisible();
  await expect(remove).toHaveCount(0);
  await expect(page.getByRole('status')).toHaveText('已移除 AIHub lab');
  expect(await events(page)).toEqual(['confirm:cancel', 'confirm:ok', 'confirm:ok']);
});

test('a toast opens above an open dialog, and an error toast is an alert', async ({ page }) => {
  await load(page);
  await page.getByRole('button', { name: '关于' }).click();
  const about = page.getByRole('dialog', { name: '关于' });
  await about.getByRole('button', { name: '复制版本号' }).click();
  const message = page.locator('.desktop-toast');
  await expect(message).toHaveText('版本号已复制');
  // Its padding paints the plain surface, not the surface under the dialog's scrim.
  const rect = (await message.boundingBox())!;
  expect(await pixel(page, rect.x + 4, rect.y + rect.height / 2)).toEqual([255, 255, 255]);
  await about.getByRole('button', { name: '完成' }).click();
  await expect(about).toHaveCount(0);

  // A newer message replaces the shown one.
  await page.getByRole('button', { name: '触发错误' }).click();
  await expect(page.getByRole('alert')).toHaveText('主机拒绝了请求。');
  await expect(page.locator('.desktop-toast')).toHaveCount(1);
  await expect(page.getByRole('alert')).toHaveCount(0, { timeout: 3_000 });
});

test('useDocumentTheme puts the theme and color scheme on the root, and surfaces follow it', async ({ page }) => {
  await load(page);
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', 'light');
  expect(await html.evaluate(element => (element as HTMLElement).style.colorScheme)).toBe('light');
  expect(await style(page, 'html', 'background-color')).toBe('rgb(247, 247, 248)');
  await page.getByRole('button', { name: '切换主题' }).click();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  expect(await html.evaluate(element => (element as HTMLElement).style.colorScheme)).toBe('dark');
  expect(await style(page, 'html', 'background-color')).toBe('rgb(30, 30, 32)');
  expect(await style(page, 'html', '--blue')).toBe('#a4c2f4');
  await page.getByRole('button', { name: '重置原型' }).click();
  expect(await style(page, '.desktop-dialog', 'background-color', '::backdrop')).toBe('rgba(0, 0, 0, 0.48)');
  expect(await style(page, '.desktop-dialog-head', 'background-color')).toBe('rgb(36, 36, 38)');
});

test('surfaces measure as the design: dialog, fields, footer buttons, toast and select', async ({ page }) => {
  await load(page, '?open=add-project');
  const dialog = await box(page, '.desktop-dialog');
  expect(dialog.width).toBe(460);
  expect(await style(page, '.desktop-dialog', 'border-radius')).toBe('10px');
  expect(await style(page, '.desktop-dialog', 'box-shadow')).toBe('rgba(0, 0, 0, 0.15) 0px 3px 10px 0px, rgba(0, 0, 0, 0.2) 0px 16px 42px 0px');
  expect(await style(page, '.desktop-dialog', 'background-color', '::backdrop')).toBe('rgba(0, 0, 0, 0.28)');
  expect(await style(page, '.desktop-dialog-head', 'background-color')).toBe('rgb(245, 245, 246)');
  expect(await style(page, '.desktop-dialog-head', 'padding')).toBe('6px 12px');
  expect(await style(page, '.desktop-dialog-footer', 'padding')).toBe('6px 12px');
  expect(await style(page, '.desktop-dialog-head h2', 'font-size')).toBe('14px');
  expect(await style(page, '.desktop-dialog-body', 'padding')).toBe('12px 14px');
  expect((await box(page, '.desktop-dialog-footer .desktop-button')).height).toBe(28);
  expect(await style(page, '.desktop-dialog-footer .desktop-button', 'font-size')).toBe('12px');
  expect(await style(page, '.desktop-dialog-close', 'width')).toBe('28px');
  expect(await style(page, '.desktop-field-label', 'font-size')).toBe('12px');
  expect((await box(page, '.desktop-dialog input')).height).toBeGreaterThanOrEqual(30);
  expect(await style(page, '.desktop-dialog input', 'border-radius')).toBe('5px');
  // A refusal's reason keeps pf's line breaks, red on red as the design's .form-error.
  expect(await page.locator('.desktop-dialog-body').evaluate(body => {
    const error = body.appendChild(Object.assign(document.createElement('p'), { className: 'desktop-form-error', textContent: '第一行' }));
    const single = error.getBoundingClientRect().height;
    error.textContent = '第一行\n第二行';
    const double = error.getBoundingClientRect().height;
    const { whiteSpace, color, backgroundColor } = getComputedStyle(error);
    error.remove();
    return [whiteSpace, color, backgroundColor, double > single];
  })).toEqual(['pre-wrap', 'rgb(156, 51, 65)', 'rgb(255, 234, 236)', true]);
  await page.keyboard.press('Escape');

  expect(await style(page, 'select', 'min-height')).toBe('28px');
  expect(await style(page, 'select', 'border-radius')).toBe('5px');
  expect(await style(page, 'html', 'font-family')).toContain('"PingFang SC"');
  await page.getByRole('button', { name: '新增项目' }).focus();
  await page.keyboard.press('Tab');
  expect(await page.evaluate(() => getComputedStyle(document.activeElement!).outlineOffset)).toBe('3px');

  await page.getByRole('button', { name: '复制消息' }).click();
  const message = await box(page, '.desktop-toast');
  expect(1440 - (message.x + message.width)).toBeCloseTo(18, 0);
  expect(900 - (message.y + message.height)).toBeCloseTo(17, 0);
  expect(await style(page, '.desktop-toast', 'border-radius')).toBe('7px');
  expect(await style(page, '.desktop-toast', 'font-size')).toBe('12px');
  expect(await style(page, '.desktop-toast', 'box-shadow')).toBe('rgba(0, 0, 0, 0.1) 0px 2px 5px 0px, rgba(0, 0, 0, 0.14) 0px 6px 18px 0px');
});

test('a desktop menu has 28px items and marks the checked one', async ({ page }) => {
  await load(page);
  const menu = page.getByRole('menu', { name: 'Effort' });
  expect(await menu.evaluate(element => [getComputedStyle(element).padding, getComputedStyle(element).borderRadius])).toEqual(['4px', '7px']);
  const checked = menu.getByRole('menuitemradio', { name: '中' });
  expect((await checked.boundingBox())!.height).toBe(28);
  expect(await checked.evaluate(element => [getComputedStyle(element).backgroundColor, getComputedStyle(element).color]))
    .toEqual(['rgb(237, 242, 252)', 'rgb(36, 91, 206)']);
  const plain = menu.getByRole('menuitemradio', { name: '高' });
  expect(await plain.evaluate(element => getComputedStyle(element).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
  await plain.hover();
  expect(await plain.evaluate(element => getComputedStyle(element).backgroundColor)).toBe('rgb(236, 236, 239)');
  await plain.focus();
  expect(await plain.evaluate(element => getComputedStyle(element).outlineOffset)).toBe('-2px');
});

test('a focused button inside a dialog draws its ring inside', async ({ page }) => {
  await load(page, '?open=confirm');
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('button', { name: '关闭', exact: true })).toBeFocused();
  expect(await page.evaluate(() => getComputedStyle(document.activeElement!).outlineOffset)).toBe('-2px');
});
