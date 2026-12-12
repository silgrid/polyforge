// carries: apps/desktop/src/renderer/settings/inline.tsx apps/desktop/src/renderer/settings/inline.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { join } from 'node:path';
import { viteHarness } from './vite-harness.ts';

let vite: Awaited<ReturnType<typeof viteHarness>>;
let base: string;
test.beforeAll(async ({}, testInfo) => {
  vite = await viteHarness('test/inline-fixture.tsx', join(testInfo.project.outputDir, 'inline-vite-cache'));
  base = `${vite.origin}/test/inline-fixture.html`;
});
test.afterAll(async () => { await vite?.close(); });

const dialog = (page: Page) => page.getByRole('dialog', { name: '原地编辑' });
const events = (page: Page) => page.evaluate(() => (window as Window & { inlineEvents?: string[] }).inlineEvents ?? []);
const failNext = (page: Page) => page.evaluate(() => { (window as Window & { inlineControl?: { fail: boolean } }).inlineControl!.fail = true; });
/** The next save fails with a refusal naming `field`, as a host names the field it refuses. */
const failField = (page: Page, field: string) => page.evaluate(name => {
  Object.assign((window as Window & { inlineControl?: object }).inlineControl!, { fail: true, field: name });
}, field);

async function load(page: Page, query = '') {
  await page.goto(`${base}${query}`);
  await expect(dialog(page)).toBeVisible();
}

test('a single value: a click edits it, Enter saves with a spinner then a check, × and Esc revert, leaving cancels', async ({ page }) => {
  await load(page);
  const name = dialog(page).getByRole('textbox', { name: '显示名称' });
  const revert = dialog(page).getByRole('button', { name: '撤销「显示名称」的修改' });
  await expect(name).toHaveValue('团队网关');
  await expect(revert).toHaveCount(0);

  // A change shows ×; Esc reverts it and does not close the dialog.
  await name.click();
  await name.fill('研发网关');
  await expect(revert).toBeVisible();
  await name.press('Escape');
  await expect(name).toHaveValue('团队网关');
  await expect(revert).toHaveCount(0);
  await expect(dialog(page)).toBeVisible();
  expect(await events(page)).toEqual([]);

  // × reverts too, and the caret stays in the field.
  await name.fill('研发网关');
  await revert.click();
  await expect(name).toHaveValue('团队网关');
  await expect(name).toBeFocused();

  // A window switch blurs the field but keeps it the document's active element: the draft stays.
  await name.fill('研发网关');
  await name.evaluate(input => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null })));
  await page.waitForTimeout(50);
  await expect(name).toHaveValue('研发网关');
  await expect(revert).toBeVisible();

  // Focus leaving the field cancels.
  await dialog(page).getByRole('button', { name: '外部按钮' }).click();
  await expect(name).toHaveValue('团队网关');

  // An invalid value is not saved; its reason shows in red under it.
  await name.click();
  await name.fill('  ');
  await name.press('Enter');
  await expect(dialog(page).getByRole('alert')).toHaveText('请输入显示名称。');
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  expect(await events(page)).toEqual([]);

  // Enter saves the trimmed value: a spinner, then a check that fades.
  await name.fill(' 研发网关 ');
  await name.press('Enter');
  await expect(dialog(page).getByRole('status', { name: '正在保存' })).toBeVisible();
  await expect(dialog(page).getByRole('status', { name: '已保存' })).toBeVisible();
  await expect(name).toHaveValue('研发网关');
  await expect(revert).toHaveCount(0);
  expect(await events(page)).toEqual(['name=研发网关']);
  await expect(dialog(page).getByRole('status', { name: '已保存' })).toHaveCount(0, { timeout: 4000 });

  // A refusal keeps the draft with the host's reason; Esc then reverts it and clears the reason.
  await failNext(page);
  await name.fill('别名');
  await name.press('Enter');
  await expect(dialog(page).getByRole('alert')).toHaveText('主机拒绝了这次修改。');
  await expect(name).toHaveValue('别名');
  await name.press('Escape');
  await expect(name).toHaveValue('研发网关');
  await expect(dialog(page).getByRole('alert')).toHaveCount(0);
  // Esc with nothing to revert is the dialog's own.
  await name.press('Escape');
  expect(await events(page)).toEqual(['name=研发网关', 'refused name=别名', 'dialog cancel']);
});

test('a group saves and reverts as one, moving within it keeps the draft, leaving it cancels', async ({ page }) => {
  await load(page);
  const group = dialog(page).getByRole('group', { name: '连接' });
  const address = group.getByLabel('接口地址');
  const protocol = group.getByLabel('接口协议');
  const key = group.getByLabel('API Key');
  await expect(key).toHaveAttribute('placeholder', '已配置');

  await address.fill('https://gw2.example.com/v1');
  await protocol.selectOption('anthropic-messages');
  await key.fill('sk-new');
  // Tabbing between the group's fields is no leaving.
  await key.press('Shift+Tab');
  await expect(address).toHaveValue('https://gw2.example.com/v1');
  await expect(group.getByText('Enter 保存 · Esc 撤销')).toBeVisible();

  // × reverts every field at once.
  await group.getByRole('button', { name: '撤销修改' }).click();
  await expect(address).toHaveValue('https://gw.example.com/v1');
  await expect(protocol).toHaveValue('openai-completions');
  await expect(key).toHaveValue('');

  // A field's rule and the group's rule stop the save.
  await address.fill('ftp://gw');
  await address.press('Enter');
  await expect(group.getByRole('alert')).toHaveText('请输入 HTTP(S) 地址。');
  await address.fill('http://gw3.example.com');
  await protocol.selectOption('anthropic-messages');
  await protocol.press('Enter');
  await expect(group.getByRole('alert')).toHaveText('Anthropic 网关须用 HTTPS。');
  expect(await events(page)).toEqual([]);

  // Leaving the group drops the draft.
  await dialog(page).getByRole('button', { name: '外部按钮' }).click();
  await expect(address).toHaveValue('https://gw.example.com/v1');
  await expect(group.getByRole('alert')).toHaveCount(0);

  // Enter in any field saves the whole group once, with the fields that changed; the key field empties.
  await address.fill('https://gw4.example.com/v1');
  await key.fill('sk-new');
  await key.press('Enter');
  await expect(group.getByRole('status', { name: '已保存' })).toBeVisible();
  await expect(address).toHaveValue('https://gw4.example.com/v1');
  await expect(key).toHaveValue('');
  expect(await events(page)).toEqual(['group address,apiKey https://gw4.example.com/v1 openai-completions key']);
});

test('switches, selects and checkboxes apply at once and go back with the reason when refused', async ({ page }) => {
  await load(page);
  const compact = dialog(page).getByRole('switch', { name: '紧凑列表' });
  await compact.check();
  await expect(dialog(page).getByRole('status', { name: '已保存' })).toBeVisible();
  await expect(compact).toBeChecked();
  // A refused change shows for a moment, so the click is no uncheck() (which wants the new state to stay).
  await failNext(page);
  await compact.click();
  await expect(dialog(page).getByRole('alert')).toHaveText('主机拒绝了这次修改。');
  await expect(compact).toBeChecked();

  const size = dialog(page).getByRole('combobox', { name: '对话字号' });
  await size.selectOption('18');
  await expect(size).toHaveValue('18');
  await expect.poll(() => events(page)).toContain('size=18');
  await failNext(page);
  await size.selectOption('16');
  await expect(dialog(page).getByRole('alert').nth(1)).toHaveText('主机拒绝了这次修改。');
  await expect(size).toHaveValue('18');

  // Quick clicks while one change saves are all kept, in turn.
  const levels = dialog(page).getByRole('group', { name: '思考档位' });
  await levels.getByRole('checkbox', { name: 'medium' }).click();
  await levels.getByRole('checkbox', { name: 'high' }).click();
  await expect(levels.getByRole('checkbox', { name: 'high' })).toBeChecked();
  await expect.poll(() => events(page)).toContain('levels=low,medium,high');
  await failNext(page);
  await levels.getByRole('checkbox', { name: 'low' }).click();
  await expect(levels.getByRole('alert')).toHaveText('主机拒绝了这次修改。');
  await expect(levels.getByRole('checkbox', { name: 'low' })).toBeChecked();
  expect(await events(page)).toEqual(['compact=true', 'refused compact=false', 'size=18', 'refused size=16',
    'levels=low,medium', 'levels=low,medium,high', 'refused levels=medium,high']);
});

test('a secret shows 「已配置」 and a new value with Enter replaces it', async ({ page }) => {
  await load(page);
  // exact: × is named 「撤销「AIHub Token」的修改」.
  const token = dialog(page).getByLabel('AIHub Token', { exact: true });
  await expect(token).toHaveAttribute('placeholder', '未配置');
  await expect(token).toHaveAttribute('type', 'password');
  await token.click();
  await token.press('Enter');
  expect(await events(page)).toEqual([]);
  await token.fill('hub-secret');
  await token.press('Enter');
  await expect(dialog(page).getByRole('status', { name: '已保存' })).toBeVisible();
  await expect(token).toHaveValue('');
  await expect(token).toHaveAttribute('placeholder', '已配置');
  expect(await events(page)).toEqual(['token=hub-secret']);
});

test('「＋ 添加…」 opens a blank group in place; Enter adds it, Esc and leaving drop it', async ({ page }) => {
  await load(page);
  const add = dialog(page).getByRole('button', { name: '添加条目' });
  await add.click();
  const group = dialog(page).getByRole('group', { name: '添加条目' });
  const item = group.getByLabel('条目名称');
  await expect(item).toBeFocused();
  await expect(add).toHaveCount(0);

  await item.press('Enter');
  await expect(group.getByRole('alert')).toHaveText('请输入条目名称。');
  await item.fill('alpha');
  await item.press('Enter');
  await expect(group.getByRole('alert')).toHaveText('此条目已存在。');

  await item.press('Escape');
  await expect(group).toHaveCount(0);
  await expect(add).toBeFocused();
  await expect(dialog(page)).toBeVisible();

  await add.click();
  await item.fill('beta');
  await dialog(page).getByRole('button', { name: '外部按钮' }).click();
  await expect(group).toHaveCount(0);

  await add.click();
  await item.fill('beta');
  await item.press('Enter');
  await expect(group).toHaveCount(0);
  await expect(dialog(page).getByRole('list', { name: '条目' }).getByRole('listitem')).toHaveText(['alpha', 'beta']);
  await expect(add).toBeFocused();
  expect(await events(page)).toEqual(['add=beta']);
});

test('a refusal naming a group field shows under that field, and a name the group lacks at the group end', async ({ page }) => {
  await load(page);
  const link = dialog(page).getByRole('region', { name: '主机' }).getByRole('group', { name: '主机连接' });
  const origin = link.getByLabel('主机地址');
  const key = link.getByLabel('主机密钥', { exact: true });
  // `has` is matched inside each row, so it starts from the page.
  const rowOf = (label: string) => link.locator('.pf-inline-row').filter({ has: page.getByLabel(label, { exact: true }) });
  const foot = link.locator('.pf-inline-group-foot');

  // The host names the key: its reason shows under the key, the caret goes there, the group's end shows none.
  await origin.fill('https://lab2.example.com');
  await key.fill('wrong-key');
  await failField(page, 'key');
  await origin.press('Enter');
  await expect(rowOf('主机密钥').getByRole('alert')).toHaveText('主机拒绝了「key」。');
  await expect(link.getByRole('alert')).toHaveCount(1);
  await expect(key).toHaveAttribute('aria-invalid', 'true');
  await expect(origin).not.toHaveAttribute('aria-invalid', 'true');
  await expect(key).toBeFocused();
  await expect(foot.getByRole('alert')).toHaveCount(0);
  await expect(key).toHaveValue('wrong-key');

  // The next save clears it; a refusal naming the address shows under the address.
  await failField(page, 'origin');
  await key.press('Enter');
  await expect(rowOf('主机地址').getByRole('alert')).toHaveText('主机拒绝了「origin」。');
  await expect(rowOf('主机密钥').getByRole('alert')).toHaveCount(0);
  await expect(origin).toBeFocused();

  // A field the group does not have: the reason shows at the group's end and marks no field.
  await failField(page, 'install');
  await origin.press('Enter');
  await expect(foot.getByRole('alert')).toHaveText('主机拒绝了「install」。');
  await expect(link.getByRole('alert')).toHaveCount(1);
  await expect(link.locator('[aria-invalid="true"]')).toHaveCount(0);

  // Esc reverts the group and clears the reason; a save that goes through shows no reason.
  await origin.press('Escape');
  await expect(link.getByRole('alert')).toHaveCount(0);
  await expect(origin).toHaveValue('https://lab.example.com');
  await origin.fill('https://lab3.example.com');
  await origin.press('Enter');
  await expect(link.getByRole('status', { name: '已保存' })).toBeVisible();
  expect(await events(page)).toEqual(['refused host origin,key', 'refused host origin,key', 'refused host origin,key', 'host origin']);
});

test('a slider writes once it comes to rest: quick steps send only the last value, and only that write shows the check', async ({ page }) => {
  test.setTimeout(30_000);
  await load(page);
  const slider = dialog(page).getByRole('slider', { name: '界面字号', exact: true });
  // `has` is matched inside the row, so it starts from the page.
  const row = dialog(page).locator('.pf-settings-row', { has: page.getByRole('slider', { name: '界面字号', exact: true }) });
  const checks: number[] = [];
  await page.exposeFunction('sawCheck', () => checks.push(Date.now()));
  // Counts each check that appears in the row (a new one per write that shows one).
  await row.evaluate(node => new MutationObserver(records => {
    for (const record of records) for (const added of record.addedNodes) {
      if (added instanceof Element && added.matches('[aria-label="已保存"]')) (window as Window & { sawCheck?: () => void }).sawCheck?.();
    }
  }).observe(node, { childList: true, subtree: true }));
  await slider.focus();
  for (let step = 0; step < 4; step++) await slider.press('ArrowRight');
  // The slider and its value follow every step at once.
  await expect(slider).toHaveValue('18');
  await expect(row.locator('output')).toHaveText('18 px');
  await expect(row.getByRole('status', { name: '已保存' })).toBeVisible();
  await page.waitForTimeout(700);
  expect((await events(page)).filter(event => event.startsWith('scale='))).toEqual(['scale=18']);
  expect(checks).toHaveLength(1);

  // ↺ writes its default at once.
  await row.getByRole('button', { name: '重置界面字号', exact: true }).click();
  await expect(slider).toHaveValue('13');
  await expect.poll(async () => (await events(page)).filter(event => event.startsWith('scale='))).toEqual(['scale=18', 'scale=13']);
});

test('a group of row fields lines up with the single-field rows around it', async ({ page }) => {
  await load(page);
  const host = dialog(page).getByRole('region', { name: '主机' });
  // The name row, the group's address and key rows, the switch row: one run of rows, as single-field rows alone make.
  const rows = await host.locator('.pf-settings-row').evaluateAll(list => list.map(row => {
    const box = row.getBoundingClientRect();
    const style = getComputedStyle(row);
    const input = row.querySelector('input:not([type=checkbox])')?.getBoundingClientRect();
    return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, line: style.borderTopWidth,
      inner: box.height - parseFloat(style.borderTopWidth), inputLeft: input?.left, inputRight: input?.right };
  }));
  expect(rows).toHaveLength(4);
  // No gap or padding between them, and a line between two rows, a group's rows too (dev.29's rows again, dev.31).
  for (let index = 1; index < rows.length; index++) expect(Math.abs(rows[index].top - rows[index - 1].bottom)).toBeLessThan(0.5);
  expect(rows.map(row => row.line)).toEqual(['0px', '1px', '1px', '1px']);
  expect(new Set(rows.map(row => `${row.left}:${row.right}`)).size).toBe(1);
  // The name row and the group's key row (the same control; the address is monospace) are as tall as each other, and
  // the three inputs stand in one column.
  const [name, address, key] = rows;
  expect(Math.round(key.inner)).toBe(Math.round(name.inner));
  const columns = [name, address, key].map(row => `${Math.round(row.inputLeft!)}:${Math.round(row.inputRight!)}`);
  expect(columns).toEqual([columns[0], columns[0], columns[0]]);
});

test('a group field refusal and mixed rows in light and dark', async ({ page }, info) => {
  for (const theme of ['light', 'dark']) {
    await load(page, `?theme=${theme}`);
    const host = dialog(page).getByRole('region', { name: '主机' });
    await host.scrollIntoViewIfNeeded();
    // animations disabled: the fields' colour transitions are shown finished.
    await host.screenshot({ path: info.outputPath(`inline-host-rows-${theme}.png`), animations: 'disabled' });
    const key = host.getByLabel('主机密钥', { exact: true });
    await key.fill('wrong-key');
    await failField(page, 'key');
    await key.press('Enter');
    await expect(host.getByRole('alert')).toHaveText('主机拒绝了「key」。');
    await host.screenshot({ path: info.outputPath(`inline-host-field-error-${theme}.png`), animations: 'disabled' });
  }
});

test('the primitives in light and dark', async ({ page }, info) => {
  for (const theme of ['light', 'dark']) {
    await load(page, `?theme=${theme}`);
    const group = dialog(page).getByRole('group', { name: '连接' });
    await group.getByLabel('接口地址').fill('https://gw2.example.com/v1');
    await dialog(page).getByRole('switch', { name: '紧凑列表' }).focus();
    await dialog(page).getByRole('button', { name: '添加条目' }).click();
    await dialog(page).getByRole('group', { name: '添加条目' }).getByLabel('条目名称').press('Enter');
    await page.screenshot({ path: info.outputPath(`inline-primitives-${theme}.png`) });
  }
});
