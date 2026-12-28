// carries: packages/ui/src/kit/menu.ts, packages/ui/src/kit/ContextMenu.tsx, packages/ui/src/kit/CheckboxSelect.tsx, apps/desktop/src/renderer/ThemeMenu.tsx, packages/ui/src/kit/RailMenu.tsx, packages/ui/src/kit/details-menu.ts, packages/ui/src/models/model-controls.tsx
import { expect, test } from '@playwright/test';
import { resolve } from 'node:path';
import { buildSync } from 'esbuild';

const script = buildSync({
  write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' },
  stdin: { loader: 'tsx', resolveDir: resolve('test'), contents: `
    import { createRoot } from 'react-dom/client';
    import { useState } from 'react';
    import { CheckboxSelect, ChoiceSelect, ContextMenu, RailMenu } from '../../../packages/ui/src/kit/components/index.ts';
    import { ThemeMenu } from '../src/renderer/ThemeMenu.tsx';
    import { ModelControls } from '../../../packages/ui/src/models/index.ts';
    const icon = () => <i />;
    const items = ['甲', '乙', '丙'];
    const models = items.map(name => ({ id: name, name, provider: 'p' }));
    const options = { value: { requested: {}, runtime: {}, catalog: { models } }, saving: false, catalogLoading: false, loadCatalog() {}, change() {} };
    function Right({ keepFocus }) {
      const [at, setAt] = useState();
      const [ran, setRan] = useState('');
      return <><button onClick={() => setAt({ x: 300, y: 300 })}>右键</button><output>{ran}</output><textarea aria-label="终端" />
        {at && <ContextMenu className="menu" label="右键菜单" at={at} keepFocus={keepFocus} items={items.map(label => ({ label, run: () => setRan(label) }))}
          onClose={back => { setAt(undefined); if (back) document.querySelector('textarea').focus(); }} />}</>;
    }
    createRoot(document.querySelector('main')).render(<>
      <CheckboxSelect label="多选" options={items} selected={items} onChange={() => {}} summary="全部" />
      <ChoiceSelect label="单选" groups={[{ key: '', choices: items.map(value => ({ value, label: value })) }]} value="甲" onChange={() => {}} summary="甲" />
      <ThemeMenu value="system" onChange={() => {}} icon={icon} />
      <RailMenu label="更多" icon={icon} items={items.map(label => ({ label, run() {} }))} />
      <ModelControls options={options} harness="Pi" harnessId="pi" disabled={false} />
      <Right keepFocus={location.hash === '#phone'} />
    </>);
  ` },
}).outputFiles[0].text;

async function open(page: import('@playwright/test').Page, hash = '') {
  await page.route('https://station.invalid/**', route => route.fulfill({ contentType: 'text/html', body: '<main></main>' }));
  await page.goto(`https://station.invalid/${hash}`);
  await page.addScriptTag({ content: script });
}

for (const [name, trigger, item] of [
  ['CheckboxSelect', '多选：全部', 'input[type="checkbox"]'], ['ChoiceSelect', '单选：甲', 'input[type="radio"]'],
  ['ThemeMenu', '主题：跟随系统', '[role="menuitemradio"]'], ['RailMenu', '更多', 'details [role="menuitem"]'], ['ModelControls', '选择模型', '[role="option"]'],
]) {
  test(`${name}: arrow keys, Home and End go round its items, Esc gives the focus back, a press outside closes it`, async ({ page }) => {
    await open(page);
    const button = page.locator(`:is(button, summary)[aria-label="${trigger}"]`), items = page.locator(item);
    await button.focus();
    await page.keyboard.press(name === 'RailMenu' ? 'Enter' : 'ArrowDown');
    await expect(items.first()).toBeVisible();
    for (const [key, at] of [['End', 'last'], ['ArrowDown', 'first'], ['ArrowUp', 'last'], ['Home', 'first']] as const) {
      await page.keyboard.press(key);
      await expect(items[at]()).toBeFocused();
    }
    await page.keyboard.press('Escape');
    await expect(items.first()).toBeHidden();
    await expect(button).toBeFocused();
    await button.click();
    await expect(items.first()).toBeVisible();
    await page.mouse.click(1200, 10);
    await expect(items.first()).toBeHidden();
  });
}

test('a context menu takes the focus, and its keys; an item runs once the menu is closed', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: '右键' }).click();
  const menu = page.getByRole('menu', { name: '右键菜单' }), items = menu.getByRole('menuitem');
  await expect(items.first()).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(items.last()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: '终端' })).toBeFocused();
  await page.getByRole('button', { name: '右键' }).click();
  await items.nth(1).click();
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('status')).toHaveText('乙');
});

test('on a phone the context menu leaves the focus, and so the soft keyboard, where it is', async ({ page }) => {
  await open(page, '#phone');
  const terminal = page.getByRole('textbox', { name: '终端' }), menu = page.getByRole('menu', { name: '右键菜单' });
  const show = () => page.getByRole('button', { name: '右键' }).evaluate((button: HTMLElement) => button.click());
  await terminal.focus();
  await show();
  await expect(menu).toBeVisible();
  await expect(terminal).toBeFocused();
  await menu.getByRole('menuitem', { name: '丙' }).click();
  await expect(page.getByRole('status')).toHaveText('丙');
  await expect(terminal).toBeFocused();
  await show();
  await page.mouse.click(1200, 10);
  await expect(menu).toHaveCount(0);
});
