// carries: packages/ui/src/kit/settings/inline.tsx packages/ui/src/kit/settings/inline.css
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
  const edges = () => name.evaluate(input => { const { left, right } = input.getBoundingClientRect(); return [left, right]; });
  const resting = await edges();

  await name.click();
  await name.fill('研发网关');
  await expect(revert).toBeVisible();
  expect(await edges()).toEqual(resting);
  await name.press('Escape');
  await expect(name).toHaveValue('团队网关');
  await expect(revert).toHaveCount(0);
  await expect(dialog(page)).toBeVisible();
  expect(await events(page)).toEqual([]);

  await name.fill('研发网关');
  await revert.click();
  await expect(name).toHaveValue('团队网关');
  await expect(name).toBeFocused();

  await name.fill('研发网关');
  await name.evaluate(input => input.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: null })));
  await page.waitForTimeout(50);
  await expect(name).toHaveValue('研发网关');
  await expect(revert).toBeVisible();

  await dialog(page).getByRole('button', { name: '外部按钮' }).click();
  await expect(name).toHaveValue('团队网关');

  await name.click();
  await name.fill('  ');
  await name.press('Enter');
  await expect(dialog(page).getByRole('alert')).toHaveText('请输入显示名称。');
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  expect(await events(page)).toEqual([]);

  await name.fill(' 研发网关 ');
  await name.press('Enter');
  await expect(dialog(page).getByRole('status', { name: '正在保存' })).toBeVisible();
  expect(await edges()).toEqual(resting);
  await expect(dialog(page).getByRole('status', { name: '已保存' })).toBeVisible();
  expect(await edges()).toEqual(resting);
  await expect(name).toHaveValue('研发网关');
  await expect(revert).toHaveCount(0);
  expect(await events(page)).toEqual(['name=研发网关']);
  await expect(dialog(page).getByRole('status', { name: '已保存' })).toHaveCount(0, { timeout: 4000 });

  await failNext(page);
  await name.fill('别名');
  await name.press('Enter');
  await expect(dialog(page).getByRole('alert')).toHaveText('主机拒绝了这次修改。');
  await expect(name).toHaveValue('别名');
  await name.press('Escape');
  await expect(name).toHaveValue('研发网关');
  await expect(dialog(page).getByRole('alert')).toHaveCount(0);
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
  await key.press('Shift+Tab');
  await expect(address).toHaveValue('https://gw2.example.com/v1');
  await expect(group.getByText('Enter 保存 · Esc 撤销')).toBeVisible();

  await group.getByRole('button', { name: '撤销修改' }).click();
  await expect(address).toHaveValue('https://gw.example.com/v1');
  await expect(protocol).toHaveValue('openai-completions');
  await expect(key).toHaveValue('');

  await address.fill('ftp://gw');
  await address.press('Enter');
  await expect(group.getByRole('alert')).toHaveText('请输入 HTTP(S) 地址。');
  await address.fill('http://gw3.example.com');
  await protocol.selectOption('anthropic-messages');
  await protocol.press('Enter');
  await expect(group.getByRole('alert')).toHaveText('Anthropic 网关须用 HTTPS。');
  expect(await events(page)).toEqual([]);

  await dialog(page).getByRole('button', { name: '外部按钮' }).click();
  await expect(address).toHaveValue('https://gw.example.com/v1');
  await expect(group.getByRole('alert')).toHaveCount(0);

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
  const rowOf = (label: string) => link.locator('.pf-inline-row').filter({ has: page.getByLabel(label, { exact: true }) });
  const foot = link.locator('.pf-inline-group-foot');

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

  await failField(page, 'origin');
  await key.press('Enter');
  await expect(rowOf('主机地址').getByRole('alert')).toHaveText('主机拒绝了「origin」。');
  await expect(rowOf('主机密钥').getByRole('alert')).toHaveCount(0);
  await expect(origin).toBeFocused();

  await failField(page, 'install');
  await origin.press('Enter');
  await expect(foot.getByRole('alert')).toHaveText('主机拒绝了「install」。');
  await expect(link.getByRole('alert')).toHaveCount(1);
  await expect(link.locator('[aria-invalid="true"]')).toHaveCount(0);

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
  const row = dialog(page).locator('.pf-settings-row', { has: page.getByRole('slider', { name: '界面字号', exact: true }) });
  const checks: number[] = [];
  await page.exposeFunction('sawCheck', () => checks.push(Date.now()));
  await row.evaluate(node => new MutationObserver(records => {
    for (const record of records) for (const added of record.addedNodes) {
      if (added instanceof Element && added.matches('[aria-label="已保存"]')) (window as Window & { sawCheck?: () => void }).sawCheck?.();
    }
  }).observe(node, { childList: true, subtree: true }));
  await slider.focus();
  for (let step = 0; step < 4; step++) await slider.press('ArrowRight');
  await expect(slider).toHaveValue('18');
  await expect(row.locator('output')).toHaveText('18 px');
  await expect(row.getByRole('status', { name: '已保存' })).toBeVisible();
  await page.waitForTimeout(700);
  expect((await events(page)).filter(event => event.startsWith('scale='))).toEqual(['scale=18']);
  expect(checks).toHaveLength(1);

  await row.getByRole('button', { name: '重置界面字号', exact: true }).click();
  await expect(slider).toHaveValue('13');
  await expect.poll(async () => (await events(page)).filter(event => event.startsWith('scale='))).toEqual(['scale=18', 'scale=13']);
});

test('a group of row fields lines up with the single-field rows around it', async ({ page }) => {
  await load(page);
  const host = dialog(page).getByRole('region', { name: '主机' });
  const rows = await host.locator('.pf-settings-row').evaluateAll(list => list.map(row => {
    const box = row.getBoundingClientRect();
    const style = getComputedStyle(row);
    const input = row.querySelector('input:not([type=checkbox])')?.getBoundingClientRect();
    return { top: box.top, bottom: box.bottom, left: box.left, right: box.right, line: style.borderTopWidth,
      inner: box.height - parseFloat(style.borderTopWidth), inputLeft: input?.left, inputRight: input?.right };
  }));
  expect(rows).toHaveLength(4);
  for (let index = 1; index < rows.length; index++) expect(Math.abs(rows[index].top - rows[index - 1].bottom)).toBeLessThan(0.5);
  expect(rows.map(row => row.line)).toEqual(['0px', '1px', '1px', '1px']);
  expect(new Set(rows.map(row => `${row.left}:${row.right}`)).size).toBe(1);
  const [name, address, key] = rows;
  expect(Math.round(key.inner)).toBe(Math.round(name.inner));
  const columns = [name, address, key].map(row => `${Math.round(row.inputLeft!)}:${Math.round(row.inputRight!)}`);
  expect(columns).toEqual([columns[0], columns[0], columns[0]]);
});

test('a single text field shows its Enter/Esc hint while edited without overlapping or overflowing at 390px; secret, group and add stay unchanged', async ({ page }) => {
  await load(page);
  const nameRow = dialog(page).locator('.pf-inline-single').filter({ has: page.getByRole('textbox', { name: '显示名称' }) });
  const name = nameRow.getByRole('textbox', { name: '显示名称' });
  const hint = nameRow.getByText('Enter 保存 · Esc 撤销');
  await expect(hint).toHaveCount(0);

  await name.fill('研发网关');
  await expect(hint).toBeVisible();
  await name.press('Escape');
  await expect(hint).toHaveCount(0);

  await name.fill('研发网关');
  await expect(hint).toBeVisible();
  await nameRow.getByRole('button', { name: '撤销「显示名称」的修改' }).click();
  await expect(hint).toHaveCount(0);

  await name.fill('研发网关');
  await expect(hint).toBeVisible();
  await name.press('Enter');
  await expect(hint).toHaveCount(0);
  await expect(dialog(page).getByRole('status', { name: '已保存' })).toBeVisible();
  await expect(hint).toHaveCount(0);

  const secretRow = dialog(page).locator('.pf-inline-single').filter({ has: page.getByLabel('AIHub Token', { exact: true }) });
  const token = secretRow.getByLabel('AIHub Token', { exact: true });
  await token.fill('hub-secret');
  await expect(secretRow.getByText('Enter 保存 · Esc 撤销')).toHaveCount(0);
  await token.press('Escape');

  const group = dialog(page).getByRole('group', { name: '连接' });
  await group.getByLabel('接口地址').fill('https://gw2.example.com/v1');
  await expect(group.getByText('Enter 保存 · Esc 撤销')).toHaveCount(1);
  await expect(group.getByText('Enter 保存 · Esc 撤销')).toBeVisible();
  await group.getByLabel('接口地址').press('Escape');
  await expect(group.getByText('Enter 保存 · Esc 撤销')).toHaveCount(0);

  await dialog(page).getByRole('button', { name: '添加条目' }).click();
  const addGroup = dialog(page).getByRole('group', { name: '添加条目' });
  await addGroup.getByLabel('条目名称').fill('gamma');
  await expect(addGroup.getByText('Enter 添加 · Esc 取消')).toHaveCount(1);
  await expect(addGroup.getByText('Enter 添加 · Esc 取消')).toBeVisible();
  await expect(addGroup.getByText('Enter 保存 · Esc 撤销')).toHaveCount(0);
  await addGroup.getByLabel('条目名称').press('Escape');

  await page.setViewportSize({ width: 390, height: 844 });
  const disjoint = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) =>
    a.x + a.width <= b.x + 0.5 || b.x + b.width <= a.x + 0.5 || a.y + a.height <= b.y + 0.5 || b.y + b.height <= a.y + 0.5;
  const idleRow = (await nameRow.boundingBox())!;
  const idleSecret = (await secretRow.boundingBox())!;
  const idleNameInput = (await name.boundingBox())!;
  await name.fill('窄屏测试名称');
  await expect(hint).toBeVisible();
  const [dirtyRow, dirtySecret, inputBox, secretInputBox, hintBox] = await Promise.all([
    nameRow.boundingBox(), secretRow.boundingBox(), name.boundingBox(), token.boundingBox(), hint.boundingBox(),
  ]);
  expect(dirtyRow).not.toBeNull();
  expect(dirtySecret).not.toBeNull();
  expect(inputBox).not.toBeNull();
  expect(secretInputBox).not.toBeNull();
  expect(hintBox).not.toBeNull();
  expect(dirtyRow!.height).toBeGreaterThanOrEqual(idleRow.height - 0.5);
  expect(Math.abs(inputBox!.x - idleNameInput.x)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(inputBox!.width - idleNameInput.width)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(inputBox!.height - idleNameInput.height)).toBeLessThanOrEqual(0.5);
  expect(hintBox!.y).toBeGreaterThanOrEqual(inputBox!.y + inputBox!.height - 0.5);
  expect(disjoint(hintBox!, inputBox!)).toBe(true);
  expect(disjoint(hintBox!, secretInputBox!)).toBe(true);
  expect(hintBox!.x).toBeGreaterThanOrEqual(dirtyRow!.x - 0.5);
  expect(hintBox!.x + hintBox!.width).toBeLessThanOrEqual(dirtyRow!.x + dirtyRow!.width + 0.5);
  expect(hintBox!.x).toBeGreaterThanOrEqual(0);
  expect(hintBox!.x + hintBox!.width).toBeLessThanOrEqual(390);
  const overflow = await page.evaluate(() => {
    const content = document.querySelector('.pf-settings-content')!;
    return { doc: document.documentElement.scrollWidth, content: content.scrollWidth - content.clientWidth };
  });
  expect(overflow.doc).toBeLessThanOrEqual(390);
  expect(overflow.content).toBeLessThanOrEqual(1);
  await name.fill('  ');
  await name.press('Enter');
  await expect(nameRow.getByRole('alert')).toHaveText('请输入显示名称。');
  await expect(hint).toHaveCount(0);
  await name.press('Escape');
  await expect(hint).toHaveCount(0);
  const revertedRow = (await nameRow.boundingBox())!;
  const revertedSecret = (await secretRow.boundingBox())!;
  expect(Math.abs(revertedRow.height - idleRow.height)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(revertedSecret.y - idleSecret.y)).toBeLessThanOrEqual(0.5);

  await name.fill('已存窄屏名称');
  await expect(hint).toBeVisible();
  await name.press('Enter');
  await expect(hint).toHaveCount(0);
  await expect(dialog(page).getByRole('status', { name: '已保存' })).toBeVisible();
  const savedRow = (await nameRow.boundingBox())!;
  const savedSecret = (await secretRow.boundingBox())!;
  expect(Math.abs(savedRow.height - idleRow.height)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(savedSecret.y - idleSecret.y)).toBeLessThanOrEqual(0.5);

  const host = dialog(page).getByRole('region', { name: '主机' });
  const hostNameRow = host.locator('.pf-inline-single').filter({ has: page.getByRole('textbox', { name: '主机名称' }) });
  const hostNameInput = hostNameRow.getByRole('textbox', { name: '主机名称' });
  const hostAddrInput = host.getByLabel('主机地址');
  const hostHint = hostNameRow.getByText('Enter 保存 · Esc 撤销');
  const idleHostRow = (await hostNameRow.boundingBox())!;
  await hostNameInput.fill('新主机');
  await expect(hostHint).toBeVisible();
  const [dirtyHostRow, hostInputBox, hostAddrBox, hostHintBox] = await Promise.all([
    hostNameRow.boundingBox(), hostNameInput.boundingBox(), hostAddrInput.boundingBox(), hostHint.boundingBox(),
  ]);
  expect(dirtyHostRow!.height).toBeGreaterThanOrEqual(idleHostRow.height - 0.5);
  expect(hostHintBox!.y).toBeGreaterThanOrEqual(hostInputBox!.y + hostInputBox!.height - 0.5);
  expect(disjoint(hostHintBox!, hostInputBox!)).toBe(true);
  expect(disjoint(hostHintBox!, hostAddrBox!)).toBe(true);
  expect(hostHintBox!.x).toBeGreaterThanOrEqual(dirtyHostRow!.x - 0.5);
  expect(hostHintBox!.x + hostHintBox!.width).toBeLessThanOrEqual(dirtyHostRow!.x + dirtyHostRow!.width + 0.5);
  await hostNameInput.press('Escape');
  await expect(hostHint).toHaveCount(0);
  const revertedHostRow = (await hostNameRow.boundingBox())!;
  expect(Math.abs(revertedHostRow.height - idleHostRow.height)).toBeLessThanOrEqual(0.5);

  const limits = dialog(page).getByRole('region', { name: '上限' });
  const checkBare = async (index: number, label: string, nextLabel: string, sample: string) => {
    const bareRow = limits.locator('.pf-set-row').nth(index);
    const nextBareRow = limits.locator('.pf-set-row').nth(index + 1);
    const bareLabel = bareRow.locator('.pf-set-row-label');
    const bareInput = bareRow.getByRole('textbox', { name: label });
    const nextBareInput = nextBareRow.getByRole('textbox', { name: nextLabel });
    const bareHint = bareRow.getByText('Enter 保存 · Esc 撤销');
    await expect(bareHint).toHaveCount(0);
    await nextBareRow.scrollIntoViewIfNeeded();
    const [idleBareRow, idleNextBare, idleBareInput] = await Promise.all([
      bareRow.boundingBox(), nextBareRow.boundingBox(), bareInput.boundingBox(),
    ]);
    await bareInput.fill(sample);
    await expect(bareHint).toBeVisible();
    const [dirtyBareRow, dirtyBareInput, bareLabelBox, nextBareInputBox, bareHintBox] = await Promise.all([
      bareRow.boundingBox(), bareInput.boundingBox(), bareLabel.boundingBox(), nextBareInput.boundingBox(), bareHint.boundingBox(),
    ]);
    expect(dirtyBareRow!.height).toBeGreaterThanOrEqual(idleBareRow!.height - 0.5);
    expect(Math.abs(dirtyBareInput!.x - idleBareInput!.x)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(dirtyBareInput!.width - idleBareInput!.width)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(dirtyBareInput!.height - idleBareInput!.height)).toBeLessThanOrEqual(0.5);
    expect(bareHintBox!.y).toBeGreaterThanOrEqual(dirtyBareInput!.y + dirtyBareInput!.height - 0.5);
    expect(disjoint(bareHintBox!, dirtyBareInput!)).toBe(true);
    expect(disjoint(bareHintBox!, bareLabelBox!)).toBe(true);
    expect(disjoint(bareHintBox!, nextBareInputBox!)).toBe(true);
    expect(bareHintBox!.x).toBeGreaterThanOrEqual(dirtyBareRow!.x - 0.5);
    expect(bareHintBox!.x + bareHintBox!.width).toBeLessThanOrEqual(dirtyBareRow!.x + dirtyBareRow!.width + 0.5);
    expect(bareHintBox!.x).toBeGreaterThanOrEqual(0);
    expect(bareHintBox!.x + bareHintBox!.width).toBeLessThanOrEqual(390);
    const bareOverflow = await page.evaluate(() => {
      const content = document.querySelector('.pf-settings-content')!;
      return { doc: document.documentElement.scrollWidth, content: content.scrollWidth - content.clientWidth };
    });
    expect(bareOverflow.doc).toBeLessThanOrEqual(390);
    expect(bareOverflow.content).toBeLessThanOrEqual(1);
    await bareInput.press('Escape');
    await expect(bareHint).toHaveCount(0);
    const [revertedBareRow, revertedNextBare] = await Promise.all([bareRow.boundingBox(), nextBareRow.boundingBox()]);
    expect(Math.abs(revertedBareRow!.height - idleBareRow!.height)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(revertedNextBare!.y - idleNextBare!.y)).toBeLessThanOrEqual(0.5);
  };
  for (const phone of [false, true]) {
    await dialog(page).evaluate((el, isPhone) => {
      if (isPhone) el.setAttribute('data-phone', 'true');
      else el.removeAttribute('data-phone');
    }, phone);
    await checkBare(0, '并发上限', '任务上限', '15');
    await checkBare(2, '单步超时', '停滞超时', '20m');
  }
});
