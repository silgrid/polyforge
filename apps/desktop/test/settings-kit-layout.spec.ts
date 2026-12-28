// carries: packages/ui/src/kit/settings/layout.tsx, apps/desktop/src/renderer/settings-view.css
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildSync } from 'esbuild';

const read = (path: string) => readFileSync(resolve(path), 'utf8');
const style = read('src/renderer/tokens.css') + read('src/renderer/style.css');
const settingsStyle = read('src/renderer/settings-view.css');

const bundle = (code: string) => buildSync({
  write: false, bundle: true, jsx: 'automatic', loader: { '.css': 'empty' },
  stdin: { loader: 'tsx', resolveDir: resolve('test'), contents: `
    import { createRoot } from 'react-dom/client';
    import { useState } from 'react';
    import { Advanced, HelpTip, PageBody, SettingBlock, SettingRow, SettingsCard, SettingsSection } from '../../../packages/ui/src/kit/settings/layout.tsx';
    import { InlineField, InlineSwitch } from '../../../packages/ui/src/kit/settings/inline.tsx';
    const root = createRoot(document.querySelector('#app'));
    ${code}` },
}).outputFiles[0].text;

async function mount(
  page: import('@playwright/test').Page,
  code: string,
  options: { theme?: 'light' | 'dark' | 'mist'; phone?: boolean; width?: number; prelude?: string } = {},
) {
  const { theme = 'light', phone = false, width = 1280, prelude = '' } = options;
  await page.setViewportSize({ width, height: 800 });
  await page.setContent('<div id="app"></div>');
  await page.addStyleTag({ content: style });
  await page.addStyleTag({ content: settingsStyle });
  await page.addScriptTag({ content: bundle(`
    const shell = children => <dialog open className="pf-settings" data-theme="${theme}"
      ${phone ? 'data-phone="true"' : ''} aria-label="设置">
      <div className="pf-settings-content">{children}</div>
    </dialog>;
    ${prelude}
    root.render(${code});
  `) });
}

const box = async (locator: import('@playwright/test').Locator) => {
  const found = await locator.boundingBox();
  expect(found, String(locator)).not.toBeNull();
  return found!;
};

test('cards keep labels and control edges aligned, without horizontal scroll at 1280 and 390', async ({ page }) => {
  const content = `
    <PageBody>
      <SettingsSection title="同时运行的上限" help="灰色数字是按本机核数与内存算出的默认值">
        <SettingRow label="工单" htmlFor="jobs"><input id="jobs" className="pf-set-input pf-set-number" placeholder="23" /></SettingRow>
        <SettingRow label="任务" htmlFor="tasks"><input id="tasks" className="pf-set-input pf-set-number" placeholder="2" /></SettingRow>
        <SettingRow label="重任务" htmlFor="heavy" help="全量测试、浏览器测试、镜像构建">
          <input id="heavy" className="pf-set-input pf-set-number" placeholder="2" />
        </SettingRow>
        <SettingBlock><span className="pf-set-value">本机 32 核、58.8 GiB</span></SettingBlock>
      </SettingsSection>
      <SettingsSection title="名称">
        <SettingRow label="名称" htmlFor="name"><input id="name" className="pf-set-input" placeholder="默认" /></SettingRow>
        <SettingRow label="模式" htmlFor="mode">
          <select id="mode" className="pf-set-select"><option>默认</option><option>高</option></select>
        </SettingRow>
        <SettingRow label="类型"><span className="pf-set-value pf-set-mono">display</span></SettingRow>
      </SettingsSection>
    </PageBody>`;
  for (const width of [1280, 390]) {
    await mount(page, `shell(${content})`, { width, phone: width === 390 });
    const card = page.locator('.pf-set-card').first();
    const labels = await card.locator('.pf-set-row-label > label').evaluateAll(els => els.map(el => el.getBoundingClientRect().left));
    expect(labels.length).toBe(3);
    expect(Math.max(...labels) - Math.min(...labels)).toBeLessThanOrEqual(1);
    const inputs = await card.locator('.pf-set-row-control input').evaluateAll(els => els.map(el => el.getBoundingClientRect().right));
    expect(inputs.length).toBe(3);
    expect(Math.max(...inputs) - Math.min(...inputs)).toBeLessThanOrEqual(1);
    const scroll = await page.locator('.pf-settings-content').evaluate(el => el.scrollWidth - el.clientWidth);
    expect(scroll).toBeLessThanOrEqual(1);
    const docScroll = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(docScroll).toBeLessThanOrEqual(1);
  }
});

test('a section heading keeps its own name while its ? sits beside it', async ({ page }) => {
  await mount(page, `shell(<PageBody>
    <SettingsSection title="同时运行的上限" help="这是节标题的说明。">
      <SettingRow label="工单" htmlFor="jobs"><input id="jobs" className="pf-set-input" /></SettingRow>
    </SettingsSection>
  </PageBody>)`);
  await expect(page.getByRole('heading', { name: '同时运行的上限', exact: true, level: 3 })).toBeVisible();
  await expect(page.locator('h3 .pf-set-tip-button')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '说明：这是节标题的说明。', exact: true })).toBeVisible();
});

test('long help in a section title and the first row stays inside the visible content box at 1280 and 390', async ({ page }) => {
  const long = '这是一段比较长的说明，用来确认设置页卡片标题和第一行的说明浮层不会被滚动区域裁掉，也不会从屏幕左右伸出去。';
  const titleHelp = `${long}（标题）`;
  const rowHelp = `${long}（第一行）`;
  const view = `
    <PageBody>
      <SettingsSection title="同时运行的上限" help="${titleHelp}">
        <SettingRow label="这是一个十个字左右的名称" htmlFor="first-row" help="${rowHelp}">
          <input id="first-row" className="pf-set-input" />
        </SettingRow>
        <SettingRow label="任务" htmlFor="second-row"><input id="second-row" className="pf-set-input pf-set-number" /></SettingRow>
      </SettingsSection>
    </PageBody>`;
  for (const width of [1280, 390]) {
    await mount(page, `shell(${view})`, { width, phone: width === 390 });
    for (const name of [`说明：${titleHelp}`, `说明：${rowHelp}`]) {
      const trigger = page.getByRole('button', { name, exact: true });
      await trigger.click();
      const tip = page.locator('[role="tooltip"]:visible');
      await expect(tip).toBeVisible();
      const visible = await page.evaluate(() => {
        const content = document.querySelector('.pf-settings-content')!.getBoundingClientRect();
        return {
          left: Math.max(0, content.left), top: Math.max(0, content.top),
          right: Math.min(window.innerWidth, content.right), bottom: Math.min(window.innerHeight, content.bottom),
        };
      });
      const at = await box(tip);
      expect(at.x, `${width} ${name} left`).toBeGreaterThanOrEqual(visible.left - 1);
      expect(at.y, `${width} ${name} top`).toBeGreaterThanOrEqual(visible.top - 1);
      expect(at.x + at.width, `${width} ${name} right`).toBeLessThanOrEqual(visible.right + 1);
      expect(at.y + at.height, `${width} ${name} bottom`).toBeLessThanOrEqual(visible.bottom + 1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
      await trigger.click();
      await expect(tip).toBeHidden();
    }
  }
});

test('? opens on hover and toggles by state, without changing the control name; Esc closes only the help', async ({ page }) => {
  await mount(page, `shell(<PageBody>
    <SettingsSection title="连接">
      <SettingRow label="主机名称" htmlFor="host-name" help="这是主机名称的说明。">
        <input id="host-name" className="pf-set-input" />
      </SettingRow>
    </SettingsSection>
  </PageBody>)`);
  await page.evaluate(() => {
    (window as Window & { __escaped?: boolean }).__escaped = false;
    document.querySelector('.pf-settings')!.addEventListener('keydown', event => {
      if (event instanceof KeyboardEvent && event.key === 'Escape') (window as Window & { __escaped?: boolean }).__escaped = true;
    });
  });
  const input = page.getByLabel('主机名称', { exact: true });
  await expect(input).toBeVisible();
  const trigger = page.getByRole('button', { name: '说明：这是主机名称的说明。', exact: true });
  const tooltip = page.locator('[role="tooltip"]');
  await expect(tooltip).toBeHidden();
  const describedBy = await input.getAttribute('aria-describedby');
  expect(describedBy).toBeTruthy();
  expect(await tooltip.getAttribute('id')).toBeTruthy();

  await trigger.focus();
  await expect(tooltip).toBeHidden();
  await trigger.press('Enter');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toHaveText('这是主机名称的说明。');
  expect(await trigger.getAttribute('aria-expanded')).toBe('true');
  expect(await page.evaluate(() => Boolean((window as Window & { __escaped?: boolean }).__escaped))).toBe(false);
  await page.keyboard.press('Escape');
  await expect(tooltip).toBeHidden();
  expect(await page.evaluate(() => Boolean((window as Window & { __escaped?: boolean }).__escaped))).toBe(false);
  await expect(page.getByRole('dialog', { name: '设置' })).toBeVisible();
  await trigger.press('Escape');
  expect(await page.evaluate(() => Boolean((window as Window & { __escaped?: boolean }).__escaped))).toBe(true);
  await page.evaluate(() => { (window as Window & { __escaped?: boolean }).__escaped = false; });

  await trigger.hover();
  await expect(tooltip).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(tooltip).toBeHidden();
  await trigger.click();
  await expect(tooltip).toBeVisible();
  await trigger.click();
  await expect(tooltip).toBeHidden();
  await page.mouse.move(0, 0);
  await trigger.click();
  await expect(tooltip).toBeVisible();
  await trigger.click();
  await expect(tooltip).toBeHidden();
});

const draftComponent = `const Draft = () => {
  const [value, setValue] = useState('原值');
  return <PageBody>
    <SettingsSection title="密钥">
      <SettingRow label="密钥" help="这是一段说明。">
        <InlineField label="密钥" layout="bare" value={value} onSave={async next => { setValue(next); }} />
      </SettingRow>
    </SettingsSection>
  </PageBody>;
};`;

test('clicking ? keeps the focused field draft instead of blurring and reverting it', async ({ page }) => {
  await mount(page, `shell(<Draft />)`, { prelude: draftComponent });
  const field = page.getByRole('textbox', { name: '密钥', exact: true });
  await field.fill('新草稿');
  await field.focus();
  await page.getByRole('button', { name: '说明：这是一段说明。', exact: true }).click();
  await page.waitForTimeout(100);
  await expect(field).toHaveValue('新草稿');
  await expect(field).toBeFocused();
  await expect(page.locator('[role="tooltip"]')).toBeVisible();
});

test('clicking the row label keeps the focused field draft instead of blurring and reverting it', async ({ page }) => {
  await mount(page, `shell(<Draft />)`, { prelude: draftComponent });
  const field = page.getByRole('textbox', { name: '密钥', exact: true });
  await field.fill('新草稿');
  await field.focus();
  await page.locator('.pf-set-row-label > label').click();
  await page.waitForTimeout(100);
  await expect(field).toHaveValue('新草稿');
  await expect(field).toBeFocused();
});

test('a row names its control with one htmlFor: clicking the label toggles the switch and ? is aria-describedby', async ({ page }) => {
  await mount(page, `shell(<AutoRun />)`, { prelude: `const AutoRun = () => {
    const [on, setOn] = useState(false);
    return <PageBody>
      <SettingsSection title="管家">
        <SettingRow label="就绪工单自动开跑" help="有就绪工单时，管家自动启动它们。">
          <InlineSwitch label="就绪工单自动开跑" layout="bare" checked={on} onChange={async value => { setOn(value); }} />
        </SettingRow>
      </SettingsSection>
    </PageBody>;
  };` });
  const tooltipId = await page.locator('[role="tooltip"]').getAttribute('id');
  expect(tooltipId).toBeTruthy();
  const toggle = page.getByRole('switch', { name: '就绪工单自动开跑', exact: true });
  expect(((await toggle.getAttribute('aria-describedby')) ?? '').split(' ')).toContain(tooltipId!);
  await expect(toggle).not.toBeChecked();
  await page.getByText('就绪工单自动开跑', { exact: true }).click();
  await expect(toggle).toBeChecked();
});

test('a field error and a row error keep the row help in aria-describedby', async ({ page }) => {
  await mount(page, `shell(<ErrorRows />)`, { prelude: `const ErrorRows = () => {
    const [value, setValue] = useState('旧');
    return <PageBody>
      <SettingsSection title="名称">
        <SettingRow label="名称" help="字段出错的说明。">
          <InlineField label="名称" layout="bare" value={value} validate={v => v ? undefined : '请填写名称。'}
            onSave={async next => { setValue(next); }} />
        </SettingRow>
        <SettingRow label="其它" help="行错误的说明。" error="行上报错">
          <input type="text" aria-label="其它" />
        </SettingRow>
      </SettingsSection>
    </PageBody>;
  };` });
  const tooltips = page.locator('[role="tooltip"]');
  const firstTip = await tooltips.nth(0).getAttribute('id');
  const secondTip = await tooltips.nth(1).getAttribute('id');
  const field = page.getByRole('textbox', { name: '名称', exact: true });
  expect(((await field.getAttribute('aria-describedby')) ?? '').split(' ')).toContain(firstTip!);
  await field.fill('');
  await field.press('Enter');
  await expect(page.getByRole('alert').filter({ hasText: '请填写名称。' })).toBeVisible();
  const described = (await field.getAttribute('aria-describedby')) ?? '';
  expect(described.split(' ')).toContain(firstTip!);
  expect(described.split(' ').some(id => id.endsWith('-error'))).toBe(true);
  await field.press('Escape');
  await expect(page.getByRole('alert').filter({ hasText: '请填写名称。' })).toHaveCount(0);
  const afterUndo = (await field.getAttribute('aria-describedby')) ?? '';
  expect(afterUndo.split(' ')).toContain(firstTip!);
  expect(afterUndo.split(' ').some(id => id.endsWith('-error'))).toBe(false);
  const other = page.getByRole('textbox', { name: '其它', exact: true });
  await expect(other).toHaveAttribute('aria-describedby', new RegExp(secondTip!));
  await expect(page.getByRole('alert').filter({ hasText: '行上报错' })).toBeVisible();
  expect(((await other.getAttribute('aria-describedby')) ?? '').split(' ')).toContain(secondTip!);
});

test('a row help links to the controls inside the row without htmlFor or controlId', async ({ page }) => {
  await mount(page, `shell(<PageBody>
    <SettingsSection title="管家">
      <SettingRow label="自动启动" help="有就绪工单时自动启动。">
        <input type="checkbox" aria-label="自动启动" />
        <button type="button">执行</button>
      </SettingRow>
    </SettingsSection>
  </PageBody>)`);
  const tooltipId = await page.locator('[role="tooltip"]').getAttribute('id');
  expect(tooltipId).toBeTruthy();
  for (const control of [page.getByRole('checkbox', { name: '自动启动', exact: true }),
    page.getByRole('button', { name: '执行', exact: true })]) {
    await expect(control).toHaveAttribute('aria-describedby', new RegExp(tooltipId!));
  }
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
  test('? has a 44px tap target and opens and closes on tap', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    await mount(page, `shell(<PageBody>
      <SettingsSection title="侧栏">
        <SettingRow label="只显示最近" htmlFor="recent" help="填 0 不限">
          <input id="recent" className="pf-set-input pf-set-number" />
        </SettingRow>
      </SettingsSection>
    </PageBody>)`, { width: 390, phone: true });
    const trigger = page.getByRole('button', { name: '说明：填 0 不限', exact: true });
    const target = await box(trigger);
    expect(target.width).toBeGreaterThanOrEqual(44);
    expect(target.height).toBeGreaterThanOrEqual(44);
    const tooltip = page.locator('[role="tooltip"]');
    await expect(tooltip).toBeHidden();
    await trigger.tap();
    await expect(tooltip).toBeVisible();
    await trigger.tap();
    await expect(tooltip).toBeHidden();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  });

  test('a pf-set-link button keeps a 44px tap target', async ({ page }) => {
    await mount(page, `shell(<PageBody>
      <SettingsSection title="管家">
        <SettingRow label="模型"><button type="button" className="pf-set-link">单独设置</button></SettingRow>
      </SettingsSection>
    </PageBody>)`, { width: 390, phone: true });
    const target = await box(page.getByRole('button', { name: '单独设置', exact: true }));
    expect(target.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
  });
});

test('advanced folds by default, opens and closes, and states how many settings changed', async ({ page }) => {
  await mount(page, `shell(<PageBody>
    <Advanced changed={2}>
      <SettingRow label="套接字" htmlFor="socket"><input id="socket" className="pf-set-input" /></SettingRow>
      <SettingRow label="命令路径" htmlFor="command"><input id="command" className="pf-set-input" /></SettingRow>
    </Advanced>
    <Advanced defaultOpen>
      <SettingRow label="慢模型 P90" htmlFor="p90"><input id="p90" className="pf-set-input" /></SettingRow>
    </Advanced>
  </PageBody>)`);
  const first = page.locator('details.pf-set-advanced').first();
  const summary = first.locator('summary');
  await expect(summary).toContainText('高级');
  await expect(summary).toContainText('已改 2 项');
  await expect(first).not.toHaveAttribute('open', '');
  await expect(page.getByLabel('套接字')).toBeHidden();
  await summary.click();
  await expect(first).toHaveAttribute('open', '');
  await expect(page.getByLabel('套接字')).toBeVisible();
  await expect(first.locator('summary')).toHaveAttribute('aria-expanded', 'true');
  await summary.press('Enter');
  await expect(first).not.toHaveAttribute('open', '');
  await expect(page.getByLabel('套接字')).toBeHidden();
  const second = page.locator('details.pf-set-advanced').nth(1);
  await expect(second).toHaveAttribute('open', '');
  await expect(page.getByLabel('慢模型 P90')).toBeVisible();
});

test('cards and help bubbles follow the light, dark and mist theme tokens', async ({ page }) => {
  const expected = {
    light: { card: 'rgb(255, 255, 255)', surface: 'rgb(255, 255, 255)', text: 'rgb(36, 36, 40)', line: 'rgba(20, 22, 30, 0.13)' },
    dark: { card: 'rgb(38, 38, 41)', surface: 'rgb(26, 26, 28)', text: 'rgb(232, 232, 235)', line: 'rgba(255, 255, 255, 0.09)' },
    mist: { card: 'rgb(244, 248, 247)', surface: 'rgb(244, 248, 247)', text: 'rgb(32, 46, 43)', line: 'rgba(24, 70, 54, 0.22)' },
  } as const;
  for (const theme of ['light', 'dark', 'mist'] as const) {
    await mount(page, `shell(<PageBody>
      <SettingsSection title="外观">
        <SettingRow label="主题" htmlFor="theme" help="跟随系统时随系统切换">
          <input id="theme" className="pf-set-input" />
        </SettingRow>
      </SettingsSection>
    </PageBody>)`, { theme });
    const card = page.locator('.pf-set-card');
    await expect(card).toHaveCSS('background-color', expected[theme].card);
    await expect(card).toHaveCSS('border-color', expected[theme].line);
    const [onPage, onCard, inField] = await page.locator('.pf-settings, .pf-set-card, #theme').evaluateAll(parts => parts.map(part =>
      Number(/rgba?\((\d+)/.exec(getComputedStyle(part).backgroundColor)![1])));
    if (theme === 'dark') { expect(onCard).toBeGreaterThan(onPage); expect(inField).toBeLessThan(onCard); }
    const trigger = page.locator('.pf-set-tip-button');
    await trigger.click();
    const bubble = page.locator('[role="tooltip"]');
    await expect(bubble).toBeVisible();
    await expect(bubble).toHaveCSS('background-color', expected[theme].text);
    await expect(bubble).toHaveCSS('color', expected[theme].surface);
  }
});
