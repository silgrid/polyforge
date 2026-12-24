// carries: packages/ui/src/settings/SettingsInterface.tsx, apps/desktop/src/renderer/settings/nav.tsx, packages/ui/src/kit/settings/types.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { expectSettingsPage, goToSettings } from './settings-nav.ts';

// 设置 › 界面: 外观 holds the theme, the font sizes and the layout; a choice of a few short options is segments, the
// interface's font sizes sliders; 使用偏好 draws 入门's steps left in place, with no guide dialog; 终端 is one card with
// a preview under it. No page needs a word of help, and none says a banned word.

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

/** The shown page's sections (a title that only repeats the page's is read out, not shown), its rows aligned at one right edge, no help and no banned word. */
async function expectTidy(page: Page, sections: readonly (readonly [string, string])[]) {
  // A section says where it writes only where that is not the host.
  await expect(shown(page).locator('.pf-set-group-title')).toHaveText(sections.map(([title]) => title));
  for (const [title, scope] of sections) {
    const tag = section(page, title).locator('.pf-settings-scope-tag');
    if (scope) await expect(tag, title).toHaveText(scope);
    else await expect(tag, title).toHaveCount(0);
  }
  await expect(shown(page).locator('.pf-set-tip-button')).toHaveCount(0);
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

test('外观 is two cards: the theme and the sizes, then the layout; the sizes are sliders and their ↺ line up', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await expectSettingsPage(page, '外观');
  await expectTidy(page, [['主题与字号', ''], ['布局', '']]);
  // Neither title is shown.
  for (const title of await shown(page).locator('.pf-set-group-head').all()) expect((await title.boundingBox())!.width).toBeLessThanOrEqual(1);
  const look = section(page, '主题与字号');
  await expect(look.getByRole('group', { name: '主题' }).locator('label')).toHaveText(['跟随系统', '浅色', '雾青', '深色']);
  await expect(look.getByRole('slider')).toHaveCount(2);
  const layout = section(page, '布局');
  const width = layout.getByRole('group', { name: /^会话宽度/ });
  await expect(width.getByRole('radio')).toHaveCount(3);
  await expect(width.locator('label')).toHaveText(['窄', '适度', '平铺']);
  await expect(layout.getByRole('textbox', { name: '窗格最小宽度' })).toHaveValue('640');
  await expect(layout.getByRole('switch', { name: '紧凑列表' })).toBeVisible();
  // No drop-down is left on the page.
  await expect(shown(page).getByRole('combobox')).toHaveCount(0);
  // The two sliders' ↺ stand on one line.
  const resets = await shown(page).locator('.pf-inline-range-reset').evaluateAll(buttons =>
    buttons.map(button => Math.round(button.getBoundingClientRect().left)));
  expect(resets).toHaveLength(2);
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

test('使用偏好 draws 入门\'s steps left in place: the last closes 设置 and starts a session; none left, no 入门', async ({ page }) => {
  test.setTimeout(60_000);
  // No session yet: the host's and the connection's steps are done, the last is left.
  await page.route('**/api/sessions', async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), sessions: [] } });
  });
  await signIn(page);
  await open(page);
  await go(page, '使用偏好');
  await expectTidy(page, [['对话', ''], ['侧栏', ''], ['入门', '']]);
  const send = section(page, '对话').getByRole('group', { name: '发送', exact: true });
  await expect(send.locator('label')).toHaveText(['Enter', 'Ctrl / ⌘ + Enter']);
  await send.getByRole('radio', { name: 'Ctrl / ⌘ + Enter', exact: true }).check();
  await expect.poll(async () => (await saved(page)).chatSendKey).toBe('modifier');
  const steps = section(page, '入门');
  await expect(steps.locator('.pf-set-row-label')).toHaveText(['打开第一个会话']);
  await steps.getByRole('button', { name: '新建会话', exact: true }).click();
  await expect(settings(page)).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('a hide rule typed is kept while the focus is elsewhere; one the host does not take away stays listed and says why', async ({ page }) => {
  await signIn(page);
  await open(page);
  await go(page, '使用偏好');
  const rules = section(page, '侧栏');
  await rules.getByRole('button', { name: '添加隐藏规则', exact: true }).click();
  await rules.getByLabel('关键词').fill('内部');
  await shown(page).getByRole('heading', { name: '使用偏好', level: 2 }).click();
  // Long enough for a form that closes when the focus leaves it.
  await page.waitForTimeout(200);
  await expect(rules.getByLabel('关键词')).toHaveValue('内部');
  await rules.getByRole('button', { name: '添加', exact: true }).click();
  const remove = rules.getByRole('button', { name: '删除规则 内部', exact: true });
  await expect(remove).toBeVisible();
  // The host answers once told to: the rule is listed all the while it has not.
  let answer = () => {};
  const asked = new Promise<void>(resolve => { answer = resolve; });
  await page.route('**/api/client-state', async route => {
    if (route.request().method() === 'GET') return route.fallback();
    await asked;
    await route.fulfill({ status: 500, json: { error: '磁盘满了。' } });
  });
  const sent = page.waitForRequest(request => request.method() === 'PATCH' && request.url().endsWith('/api/client-state'));
  await remove.click();
  await sent;
  await expect(remove).toBeVisible();
  answer();
  await expect(rules.getByRole('alert')).toHaveText('没有保存：主机答复 HTTP 500，请再试一次。');
  await expect(remove).toBeVisible();
  await page.unroute('**/api/client-state');
  // Another change does not take the rule away behind the page's back.
  await rules.getByRole('switch', { name: '显示已隐藏的会话' }).check();
  await expect.poll(() => saved(page)).toMatchObject({ sessionHideRules: ['内部'], showFilteredSessions: true });
  await remove.click();
  await expect(remove).toHaveCount(0);
  await expect(rules.getByRole('alert')).toHaveCount(0);
  await expect.poll(async () => (await saved(page)).sessionHideRules).toEqual([]);
});

test('终端 is one card, its 字号 a number that saves on the host, and a preview that follows it', async ({ page }) => {
  test.setTimeout(60_000);
  await signIn(page);
  await open(page);
  await go(page, '终端');
  await expectTidy(page, [['终端面板', '']]);
  await expect(shown(page).locator('.pf-set-row-label')).toHaveText(['字体', '字号', '光标', '光标闪烁', '历史行数', '主题']);
  const size = shown(page).getByRole('textbox', { name: '字号' });
  const preview = shown(page).locator('.pf-terminal-preview');
  await expect(size).toHaveValue('13');
  for (const value of ['10', '21', '12.5']) {
    await size.fill(value);
    await size.press('Enter');
    await expect(shown(page).getByRole('alert')).toHaveText('请填写 11–20 的整数。');
  }
  await size.fill('16');
  await size.press('Enter');
  await expect.poll(async () => (await saved(page)).terminalFontSize).toBe(16);
  await expect(preview).toHaveCSS('font-size', '16px');
  const before = await preview.evaluate(node => getComputedStyle(node).backgroundColor);
  await shown(page).getByRole('combobox', { name: '主题', exact: true }).selectOption('solarized-light');
  await expect.poll(async () => (await saved(page)).terminalTheme).toBe('solarized-light');
  await expect.poll(() => preview.evaluate(node => getComputedStyle(node).backgroundColor)).not.toBe(before);
});

test('at 390 wide every page fits and no row\'s label and control overlap', async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  await open(page);
  await page.setViewportSize({ width: 390, height: 844 });
  for (const name of ['外观', '使用偏好', '终端', '此主机', '健康检查', 'Git 与 GitHub', '对外访问', '帮助与反馈']) {
    await go(page, name);
    await expect(shown(page).locator('.pf-settings-page-head h2')).toContainText(name === '此主机' ? '已连接' : name);
    const fit = await page.evaluate(() => {
      const dialog = document.querySelector('dialog.pf-settings')!;
      const content = dialog.querySelector('.pf-settings-content')!;
      const bounds = content.getBoundingClientRect();
      const sticking = [...content.querySelectorAll('*')].filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width > 1 && (rect.right > bounds.right + 1 || rect.left < bounds.left - 1);
      }).map(element => `${element.tagName.toLowerCase()}.${element.getAttribute('class') ?? ''}`);
      const overlaps: string[] = [];
      for (const row of content.querySelectorAll('.pf-set-row')) {
        if (!row.checkVisibility()) continue;
        const label = row.querySelector('.pf-set-row-label');
        const control = row.querySelector('.pf-set-row-control');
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
});
