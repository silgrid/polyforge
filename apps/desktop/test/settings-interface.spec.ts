// carries: packages/ui/src/settings/SettingsInterface.tsx, apps/desktop/src/renderer/settings/nav.tsx, packages/ui/src/kit/settings/types.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { expectSettingsPage, goToSettings } from './settings-nav.ts';

// 设置 › 界面 (dev.30 SETPAGE-UI): 外观 holds the theme, the font sizes and the layout (S3); a choice of a few short options
// is segments and every font size a slider (C10); 使用偏好 draws 入门's three steps in place, with no guide dialog (S2);
// 终端 is one section, the Shell panel's. Each section says once that it writes on this host; a help line is one line
// of at most 40 字, and no page says a banned word.

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const nav = (page: Page) => settings(page).getByRole('navigation', { name: '设置分类', exact: true });
const go = goToSettings;
const shown = (page: Page) => settings(page).locator('.pf-settings-page:not([hidden])');
const section = (page: Page, name: string) => shown(page).getByRole('region', { name, exact: true });
const banned = ['工作站', '客户端', '宿主机', 'Cell'];

async function signIn(page: Page) {
  expect((await page.request.post('/__fixture/reset', { data: {} })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function open(page: Page) {
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(settings(page)).toBeVisible();
}

const saved = async (page: Page) => (await (await page.request.get('/api/client-state')).json()).state as Record<string, unknown>;

/** The shown page's sections, card rows aligned at one right edge, its help behind 「?」, and no banned word. */
async function expectTidy(page: Page, sections: readonly (readonly [string, string])[]) {
  // The page says where it writes once, beside its title; a section only where it writes elsewhere (UI-COPY A22).
  await expect(shown(page).locator('.pf-settings-page-scope')).toHaveText('此主机');
  await expect(shown(page).locator('.pf-set-group-title')).toHaveText(sections.map(([title]) => title));
  for (const [title, scope] of sections) {
    const tag = section(page, title).locator('.pf-settings-scope-tag');
    if (scope) await expect(tag, title).toHaveText(scope);
    else await expect(tag, title).toHaveCount(0);
  }
  await expect(shown(page).locator('.pf-set-tip-button').first()).toBeVisible();
  const help = await shown(page).locator('.pf-set-tip-button').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).ariaLabel ?? ''));
  expect(help.length).toBeGreaterThan(0);
  for (const name of help) expect(name.startsWith('说明：'), name).toBe(true);
  const text = await shown(page).innerText();
  expect(banned.filter(word => text.includes(word))).toEqual([]);
  // Every control of the page ends on one line: the rows' right edge.
  const ends = await shown(page).locator('.pf-set-row-control').evaluateAll(cells =>
    [...new Set(cells.map(cell => Math.round(cell.getBoundingClientRect().right)))]);
  expect(ends).toHaveLength(1);
  const fit = await settings(page).locator('.pf-settings-content').evaluate(content => content.scrollWidth - content.clientWidth);
  expect(fit).toBeLessThanOrEqual(0);
}

test.use({ viewport: { width: 1280, height: 980 } });

test('外观 has 主题, 字号 and 布局: the layout choices sit together, the sizes are sliders and their ↺ line up', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await expectSettingsPage(page, '外观');
  await expectTidy(page, [['主题', ''], ['字号', ''], ['布局', '']]);
  await expect(section(page, '字号').getByRole('slider')).toHaveCount(2);
  const layout = section(page, '布局');
  const width = layout.getByRole('group', { name: /^会话宽度/ });
  await expect(width.getByRole('radio')).toHaveCount(3);
  await expect(width.locator('label')).toHaveText(['窄', '适度', '平铺']);
  await expect(layout.getByRole('slider', { name: '窗格最小宽度' })).toBeVisible();
  await expect(layout.getByRole('switch', { name: '紧凑列表' })).toBeVisible();
  // No drop-down is left on the page.
  await expect(shown(page).getByRole('combobox')).toHaveCount(0);
  // The three sliders' ↺ stand on one line.
  const resets = await shown(page).locator('.pf-inline-range-reset').evaluateAll(buttons =>
    buttons.map(button => Math.round(button.getBoundingClientRect().left)));
  expect(resets).toHaveLength(3);
  expect(new Set(resets).size).toBe(1);
  // A segment applies at once and is saved on the host.
  await width.getByRole('radio', { name: '窄', exact: true }).check();
  await expect(width.getByRole('status', { name: '已保存' })).toBeVisible();
  await expect.poll(async () => (await saved(page)).chatContentWidth).toBe('narrow');
  await layout.getByRole('switch', { name: '紧凑列表' }).check();
  await expect.poll(async () => (await saved(page)).compact).toBe(true);
});

test('Mac 应用更新频道 shows why 开发版 is fixed without opening ?', async ({ page }) => {
  await signIn(page);
  await page.evaluate(() => {
    (window as unknown as { polyforgeClient: unknown }).polyforgeClient = { updateChannel: {
      get: () => Promise.resolve({ channel: 'dev', choices: ['dev'] }),
      set: () => Promise.resolve({ ok: true }),
    } };
  });
  await open(page);
  await go(page, '使用偏好');
  const app = section(page, 'Mac 应用');
  await expect(app.getByRole('radio', { name: '开发', exact: true })).toBeDisabled();
  await expect(app.getByText('开发版固定用开发频道。')).toBeVisible();
});

test('使用偏好 draws 入门\'s steps in place: they go to 此主机 and Harness, and the last closes 设置 and starts a session', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await go(page, '使用偏好');
  await expectTidy(page, [['对话', ''], ['侧栏', ''], ['入门', '']]);
  const send = section(page, '对话').getByRole('group', { name: /^发送快捷键/ });
  await expect(send.locator('label')).toHaveText(['Enter', 'Ctrl / ⌘ + Enter']);
  await send.getByRole('radio', { name: 'Ctrl / ⌘ + Enter', exact: true }).check();
  await expect.poll(async () => (await saved(page)).chatSendKey).toBe('modifier');
  // 窗格最小宽度 and 紧凑列表 moved to 外观 › 布局.
  await expect(shown(page).getByRole('slider')).toHaveCount(0);
  await expect(shown(page).getByRole('switch', { name: '紧凑列表' })).toHaveCount(0);

  const steps = section(page, '入门');
  // Three steps: a host installs its own lanes from its release, so there is no lane step.
  await expect(steps.locator('.pf-set-row-label')).toHaveText([/^1\. 连接主机/, /^2\. 连接账号或 API/, /^3\. 打开第一个会话/]);
  await expect(steps.getByRole('button', { name: '初始化车道', exact: true })).toHaveCount(0);
  // The host is connected: its step says so.
  await expect(steps.locator('.pf-set-row-label').first()).toContainText('已完成');
  await expect(settings(page).getByRole('button', { name: '打开引导', exact: true })).toHaveCount(0);
  await steps.getByRole('button', { name: '添加或切换主机', exact: true }).click();
  await expectSettingsPage(page, '此主机');
  await go(page, '使用偏好');
  await section(page, '入门').getByRole('button', { name: '管理连接', exact: true }).click();
  await expect(nav(page).locator('[aria-current="page"]')).toHaveAttribute('data-settings-page', 'models');
  // It lands on the connections' own section, as the composer's 「管理连接」 does.
  await expect(settings(page).locator('[data-settings-section="auth"]')).toBeInViewport();
  await go(page, '使用偏好');
  await section(page, '入门').getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(settings(page)).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.conversation-pane[data-selected="true"]')).toHaveAttribute('data-session', 'fixture-1');
});

test('at 390 wide 只显示最近 N 天 keeps its unit and input on one line', async ({ page }) => {
  await signIn(page);
  await open(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await go(page, '使用偏好');
  const row = settings(page).locator('.pf-recent-days');
  const [field, unit] = await Promise.all([(row.getByRole('textbox', { name: '只显示最近 N 天', exact: true }).boundingBox()),
    row.locator('.pf-set-value').boundingBox()]);
  expect(field!.y).toBeLessThanOrEqual(unit!.y);
  expect(field!.y + field!.height).toBeGreaterThanOrEqual(unit!.y + unit!.height);
  expect(unit!.x).toBeGreaterThanOrEqual(field!.x + field!.width);
  expect(await row.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
});

test('终端 is the Shell panel\'s one section; its 字号 is a slider with ↺ that saves on the host', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await go(page, '终端');
  await expectTidy(page, [['终端面板', '']]);
  const size = shown(page).getByRole('slider', { name: '字号' });
  await expect(size).toHaveValue('13');
  await expect(size).toHaveAttribute('min', '11');
  await expect(size).toHaveAttribute('max', '20');
  await expect(shown(page).getByRole('combobox')).toHaveCount(1);
  await size.fill('16');
  await expect.poll(async () => (await saved(page)).terminalFontSize).toBe(16);
  await shown(page).getByRole('button', { name: '重置字号', exact: true }).click();
  await expect(size).toHaveValue('13');
  await expect.poll(async () => (await saved(page)).terminalFontSize).toBe(13);
});

test('只显示最近 N 天 keeps its unit and input on one line at 390 wide', async ({ page }) => {
  await signIn(page);
  await open(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await go(page, '使用偏好');
  const row = shown(page).locator('.pf-recent-days');
  const days = row.getByRole('textbox', { name: '只显示最近 N 天', exact: true });
  const field = await days.boundingBox();
  const unit = await row.locator('.pf-set-value').boundingBox();
  const helpId = await row.locator('[role="tooltip"]').getAttribute('id');
  expect((await days.getAttribute('aria-describedby'))?.split(' ')).toContain(helpId!);
  expect(field!.y).toBeLessThanOrEqual(unit!.y);
  expect(field!.y + field!.height).toBeGreaterThanOrEqual(unit!.y + unit!.height);
  expect(unit!.x).toBeGreaterThanOrEqual(field!.x + field!.width);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
});

test('at 390 wide every S5a page fits and its switches and onboarding help do not overlap', async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  await open(page);
  await page.setViewportSize({ width: 390, height: 844 });
  for (const name of ['外观', '使用偏好', '终端', '此主机', '健康检查', 'Git 与 GitHub', '对外访问', '帮助与反馈']) {
    await go(page, name);
    await expect(shown(page).locator('.pf-settings-page-head h2')).toContainText(name);
    const fit = await page.evaluate(() => {
      const dialog = document.querySelector('dialog.pf-settings')!;
      const content = dialog.querySelector('.pf-settings-content')!;
      const bounds = content.getBoundingClientRect();
      const sticking = [...content.querySelectorAll('*')].filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width > 1 && (rect.right > bounds.right + 1 || rect.left < bounds.left - 1);
      }).map(element => `${element.tagName.toLowerCase()}.${element.getAttribute('class') ?? ''}`);
      const overlaps: string[] = [];
      for (const row of content.querySelectorAll('.pf-set-row, .pf-settings-row')) {
        if (!row.checkVisibility()) continue;
        const label = row.querySelector('.pf-set-row-label, .pf-settings-row-label');
        const control = row.querySelector('.pf-set-row-control, .pf-settings-row-control');
        if (label && control) {
          const a = label.getBoundingClientRect(), b = control.getBoundingClientRect();
          if (a.width && b.width && a.right > b.left + 1 && b.right > a.left + 1 && a.bottom > b.top + 1 && b.bottom > a.top + 1)
            overlaps.push(`${(label.textContent ?? '').trim().slice(0, 16)}|${(control.textContent ?? '').trim().slice(0, 16)}`);
        }
        const toggle = row.querySelector('input[role="switch"]');
        if (toggle) {
          const sw = toggle.getBoundingClientRect(), box = row.getBoundingClientRect();
          if (sw.right > box.right - 1 || sw.left < box.left) overlaps.push(`switch:${(row.textContent ?? '').trim().slice(0, 16)}`);
        }
      }
      return { scroll: content.scrollWidth - content.clientWidth, dialog: dialog.scrollWidth - dialog.clientWidth, sticking, overlaps };
    });
    expect(fit.scroll, name).toBeLessThanOrEqual(0);
    expect(fit.dialog, name).toBeLessThanOrEqual(0);
    expect(fit.sticking, name).toEqual([]);
    expect(fit.overlaps, name).toEqual([]);
  }
  await go(page, '使用偏好');
  const dialog = settings(page);
  const onboarding = dialog.getByRole('region', { name: '入门', exact: true });
  const rows = onboarding.locator('.pf-set-row');
  await expect(rows).toHaveCount(3);
  for (let index = 0; index < 3; index += 1) {
    const row = rows.nth(index);
    const tip = await row.locator('.pf-set-tip-button').boundingBox();
    const action = await row.locator('.pf-set-row-control button, .pf-set-row-control a').boundingBox();
    expect(tip!.x + tip!.width <= action!.x + 1 || tip!.x >= action!.x + action!.width + 1
      || tip!.y + tip!.height <= action!.y + 1 || tip!.y >= action!.y + action!.height + 1, `row ${index + 1}`).toBe(true);
  }
  await rows.first().locator('.pf-set-tip-button').click();
  const tooltip = dialog.locator('[role="tooltip"]:visible');
  await expect(tooltip).toBeVisible();
  const [tipBox, actionBox] = await Promise.all([tooltip.boundingBox(), rows.first().locator('.pf-set-row-control button').boundingBox()]);
  expect(tipBox!.x + tipBox!.width <= actionBox!.x + 1 || tipBox!.x >= actionBox!.x + actionBox!.width + 1
    || tipBox!.y + tipBox!.height <= actionBox!.y + 1 || tipBox!.y >= actionBox!.y + actionBox!.height + 1).toBe(true);
});
