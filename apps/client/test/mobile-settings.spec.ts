// carries: apps/client/src/renderer/SettingsView.tsx, apps/client/src/renderer/settings/ui.tsx, apps/client/src/renderer/settings/nav.tsx, apps/client/src/renderer/settings/types.ts, apps/client/src/renderer/settings-view.css, apps/client/src/renderer/settings/inline.tsx, apps/client/src/renderer/settings/inline.css, apps/client/src/renderer/settings/SettingsInterface.tsx, apps/client/src/renderer/mobile-shell.ts, apps/client/src/renderer/App.tsx, apps/client/test/settings-place-fixture.tsx, apps/client/src/renderer/settings/terms.ts, apps/client/src/renderer/settings/SettingsRemote.tsx, apps/client/src/renderer/settings/SettingsDevices.tsx, apps/client/src/renderer/settings/SettingsWorkstations.tsx, apps/client/src/renderer/settings/SettingsModels.tsx, apps/client/src/renderer/ui/Dialog.tsx
// 设置 on a phone (dev.30 M-SETTINGS), once per phone width (playwright.config.ts phone-*): two levels on the whole
// screen, from the desktop's one navigation table (settings/nav.tsx) — its groups listed, then one page under ← with its
// title and path. ←, Esc and the phone app's back go up one level and close 设置 from the list; opened at a page, it
// shows that page. A row keeps a narrow control on its label's line and puts a wide one under the label. An action that
// cuts this phone off says so first (owner Q1), in a sheet at the screen's foot; the app's pages have no 「退出此浏览器」.
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { createServer as createVite } from 'vite';
// @ts-expect-error The existing workstation fixture is JavaScript.
import { createFixture } from './fixture.mjs';

declare global {
  interface Window { __pfBack?: () => boolean }
}

const settings = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const nav = (page: Page) => settings(page).getByRole('navigation', { name: '设置分类', exact: true });
const go = (page: Page, name: string) => nav(page).getByRole('button', { name, exact: true }).click();
const head = (page: Page) => settings(page).locator('.pf-settings-head');
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
/** The navigation's groups as listed: each its title ('' for none), then its pages (a phone's row also says its value). */
const listed = (page: Page) => nav(page).getByRole('group').evaluateAll(groups => groups.map(group =>
  [group.querySelector('.pf-settings-nav-title')?.textContent ?? '', ...[...group.querySelectorAll('button')].map(row => row.ariaLabel ?? row.textContent)]));

async function box(locator: Locator) {
  const found = await locator.boundingBox();
  expect(found, String(locator)).not.toBeNull();
  return found!;
}

/** Nothing reaches past the window's right edge. */
async function fitsWidth(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
}

/** The level shown: its title in the head, the path under it (none on the list), and ←'s name. */
async function level(page: Page, title: string, path: string | undefined, backName: string) {
  await expect(head(page).getByRole('heading', { level: 2 })).toHaveText(title);
  if (path) await expect(head(page).locator('small')).toHaveText(path);
  else await expect(head(page).locator('small')).toHaveCount(0);
  await expect(head(page).getByRole('button', { name: backName, exact: true })).toBeVisible();
  if (path) await expect(nav(page)).toBeHidden();
  else await expect(nav(page)).toBeVisible();
}

test.describe('in the page, a phone browser', () => {
  /** Signs in to the fixture host, its state reset to `data` (test/fixture.mjs reset). */
  async function signIn(page: Page, data: Record<string, unknown> = {}) {
    expect((await page.request.post('/__fixture/reset', { data })).ok()).toBe(true);
    await page.goto('/');
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密码').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  }

  async function open(page: Page) {
    await page.getByRole('button', { name: '会话导航', exact: true }).click();
    await rail(page).getByRole('button', { name: '设置', exact: true }).click();
    await expect(settings(page)).toBeVisible();
  }

  test('设置 opens on the whole screen at its list of pages; a page shows under ← with its path; ← and Esc go back up', async ({ page }) => {
    test.setTimeout(90_000);
    await signIn(page);
    await open(page);
    const { width, height } = page.viewportSize()!;
    expect(await box(settings(page))).toEqual({ x: 0, y: 0, width, height });
    await level(page, '设置', undefined, '关闭设置');
    // 界面, 主机 and AIHub under their titles, Harness untitled; no desktop page (polyforge#318: 工作空间 is a computer's).
    await expect(nav(page).locator('.pf-settings-nav-title')).toHaveText(['界面', '主机', 'AIHub']);
    const phoneList = await listed(page);
    expect(phoneList.map(([title, first]) => [title, first])).toEqual([['界面', '外观'], ['主机', '此主机'], ['', 'Harness'], ['AIHub', '连接'], ['', '帮助与反馈']]);
    // The desktop's table: wider than a phone the same window shows the desktop's navigation, its first level made of
    // the same groups (dev.31 SETLAYOUT, dev.29's layout): 界面 and 主机 a row each, the pages standing alone, AIHub one row
    // (连接, 项目 and 用户 its tabs); 主机 › 调试 is a phone's entry to the 调试 panel (a desktop's is the top bar's icon).
    // Back at a phone's width the list again.
    expect(phoneList.find(([title]) => title === '主机')?.at(-1)).toBe('调试');
    await page.setViewportSize({ width: 1000, height });
    await expect(settings(page)).not.toHaveAttribute('data-phone');
    await expect(head(page).getByRole('button', { name: '关闭设置', exact: true })).toBeVisible();
    await expect(nav(page).getByRole('button')).toHaveText(['界面', '主机', 'Harness', 'AIHub', '工作空间', '帮助与反馈']);
    await page.setViewportSize({ width, height });
    await expect(settings(page)).toHaveAttribute('data-phone', 'true');
    await level(page, '设置', undefined, '关闭设置');
    for (const row of await nav(page).getByRole('button').all()) {
      const { x, width: rowWidth, height: rowHeight } = await box(row);
      expect(rowHeight).toBeGreaterThanOrEqual(48);
      expect(x + rowWidth).toBeLessThanOrEqual(width);
    }
    await fitsWidth(page);

    await go(page, '终端');
    await level(page, '终端', '设置 › 界面', '返回设置列表');
    // The page's own title is the head's: said once.
    await expect(settings(page).getByRole('heading', { name: '终端', level: 2 })).toHaveCount(1);
    await expect(settings(page).getByRole('heading', { name: '终端面板', level: 3 })).toBeVisible();
    expect(await box(settings(page))).toEqual({ x: 0, y: 0, width, height });
    await head(page).getByRole('button', { name: '返回设置列表', exact: true }).click();
    await level(page, '设置', undefined, '关闭设置');
    await expect(nav(page).getByRole('button', { name: '终端', exact: true })).toBeFocused();

    // A page of an untitled group: its path is 设置 alone. Esc goes up one level, then closes 设置.
    await go(page, 'Harness');
    await level(page, 'Harness', '设置', '返回设置列表');
    await page.keyboard.press('Escape');
    await level(page, '设置', undefined, '关闭设置');
    await page.keyboard.press('Escape');
    await expect(settings(page)).toHaveCount(0);

    // A phone opens on the list again, not on the page shown last; ← there closes 设置.
    await open(page);
    await level(page, '设置', undefined, '关闭设置');
    await head(page).getByRole('button', { name: '关闭设置', exact: true }).click();
    await expect(settings(page)).toHaveCount(0);
  });

  test('a row keeps a switch on its label\'s line; a field, a drop-down, a slider and segments sit under the label; every control is 44px', async ({ page }) => {
    test.setTimeout(90_000);
    await signIn(page);
    await open(page);
    await go(page, '终端');
    const content = settings(page).locator('.pf-settings-content');
    const row = (label: string) => content.locator('.pf-settings-row', { hasText: label });
    const under = (top: { y: number }, above: { y: number; height: number }) => expect(top.y).toBeGreaterThanOrEqual(above.y + above.height - 1);

    // 光标闪烁: the switch on the label's line, at the row's right.
    const blink = row('光标闪烁');
    const [blinkRow, blinkLabel, blinkSwitch] = await Promise.all([box(blink), box(blink.locator('.pf-inline-label')), box(blink.getByRole('switch'))]);
    expect(blinkSwitch.y).toBeLessThan(blinkLabel.y + blinkLabel.height);
    expect(blinkSwitch.y + blinkSwitch.height).toBeGreaterThan(blinkLabel.y);
    expect(blinkRow.x + blinkRow.width - (blinkSwitch.x + blinkSwitch.width)).toBeLessThanOrEqual(30);

    // 历史行数: label, its help under it across the row, then the field across the row.
    const lines = row('历史行数');
    const [linesRow, linesLabel, linesHelp, linesField] = await Promise.all([box(lines), box(lines.locator('.pf-inline-label')),
      box(lines.locator('.pf-settings-help')), box(lines.getByRole('textbox'))]);
    under(linesHelp, linesLabel);
    under(linesField, linesHelp);
    expect(linesHelp.x).toBeLessThanOrEqual(linesLabel.x + 1);
    expect(linesField.width).toBeGreaterThanOrEqual(linesRow.width * 0.8);

    // 光标样式: the segments under the label, across the row.
    const cursor = row('光标样式');
    const [cursorRow, cursorLabel, cursorSegments] = await Promise.all([box(cursor), box(cursor.locator('legend')), box(cursor.locator('.pf-inline-segments'))]);
    under(cursorSegments, cursorLabel);
    expect(cursorSegments.width).toBeGreaterThanOrEqual(cursorRow.width - 1);

    // 字体 (a drop-down) and 字号 (a slider): under the label, across most of the row.
    for (const [label, control] of [['字体', 'select'], ['字号', 'input[type="range"]']] as const) {
      const wide = row(label);
      const [wideRow, wideLabel, wideControl] = await Promise.all([box(wide), box(wide.locator('.pf-inline-label')), box(wide.locator(control))]);
      under(wideControl, wideLabel);
      expect(wideControl.width, label).toBeGreaterThanOrEqual(wideRow.width * 0.6);
    }

    // A finger's targets: every field, drop-down, button and segment on the page, and the head's ←.
    const targets = content.locator('input:not([type="checkbox"], [type="radio"], [type="range"]), select, button, .pf-inline-segments label');
    expect(await targets.count()).toBeGreaterThan(5);
    for (const target of [...await targets.all(), head(page).getByRole('button')]) {
      if (!(await target.isVisible())) continue;
      expect((await box(target)).height, String(target)).toBeGreaterThanOrEqual(44);
    }
    // A field's text is 16px: an iPhone does not zoom into it.
    expect(await lines.getByRole('textbox').evaluate(field => getComputedStyle(field).fontSize)).toBe('16px');
    await fitsWidth(page);
    expect(await content.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
  });

  test('此主机 shows a separate host channel selector on a phone, not inside the Bundle popover', async ({ page }) => {
    await page.route('**/api/settings/update-channel', route => route.fulfill({ json: {
      channel: 'rc', image: 'rc', choices: ['release', 'rc'],
    } }));
    await signIn(page);
    await open(page);
    await go(page, '此主机');
    const select = settings(page).getByRole('combobox', { name: '更新频道' });
    await expect(select).toHaveValue('rc');
    expect((await box(select)).height).toBeGreaterThanOrEqual(44);
    await settings(page).getByRole('button', { name: '检查 Bundle 更新' }).click();
    await expect(page.getByRole('dialog', { name: 'Bundle 版本' }).getByRole('combobox')).toHaveCount(0);
    await fitsWidth(page);
  });

  test('外观\'s 紧凑列表 says what it does on a phone: the drawer\'s workspace and session rows 36 px', async ({ page }) => {
    await signIn(page);
    await open(page);
    await go(page, '外观');
    const row = settings(page).locator('.pf-settings-row', { has: page.getByRole('switch', { name: '紧凑列表' }) });
    await expect(row).toContainText('抽屉里的工作空间行和会话行缩到 36 px，一屏显示更多。');
  });

  test('every page fits the phone\'s width, and every button, field, drop-down and fold on it is 44px', async ({ page }) => {
    test.setTimeout(120_000);
    // Pi and Claude Code installed, an AIHub whose admin this host is (a computer lists 用户, a phone not), the fixture's
    // projects otherwise.
    await signIn(page, { harnesses: { pi: { state: 'ready', version: '1.0.0' }, claude: { state: 'ready', version: '2.0.0' } },
      projects: { cells: [{ profile: 'team', state: 'serving', server: 'https://hub.example.test', me: 'usr_root', projects: [] }] } });
    await open(page);
    const names = await nav(page).getByRole('button').evaluateAll(rows => rows.map(row => row.ariaLabel ?? row.textContent ?? ''));
    expect(names).not.toContain('用户');
    const problems: string[] = [];
    for (const name of names) {
      await go(page, name);
      await expect(head(page).getByRole('heading', { level: 2 })).toHaveText(name);
      // The page as its reads leave it; a read the fixture never answers (a Claude account) is measured as it reads.
      await expect(settings(page).getByText(/^正在读取/)).toHaveCount(0, { timeout: 3000 }).catch(() => undefined);
      problems.push(...await settings(page).locator('.pf-settings-content').evaluate((content, page) => {
        const found: string[] = [];
        const bounds = content.getBoundingClientRect();
        if (content.scrollWidth > content.clientWidth) found.push(`${page}: scrolls sideways`);
        for (const element of content.querySelectorAll<HTMLElement>('*')) {
          const box = element.getBoundingClientRect();
          if (!box.width || !element.checkVisibility()) continue;
          const name = `${page}: ${element.tagName.toLowerCase()} "${(element.textContent ?? '').trim().slice(0, 20)}"`;
          if (box.right > bounds.right + 1 || box.left < bounds.left - 1) found.push(`${name} sticks out`);
          if (element.matches('button, select, summary, input:not([type="checkbox"], [type="radio"], [type="range"])') && box.height < 43.5) {
            found.push(`${name} is ${Math.round(box.height)}px`);
          }
        }
        return found;
      }, name));
      await head(page).getByRole('button', { name: '返回设置列表', exact: true }).click();
    }
    expect(problems).toEqual([]);
  });

  test('Harness › Pi on a phone: its 子代理 (启用、数量、模型) and the types it can use, read only; custom types are edited on a computer', async ({ page }) => {
    test.setTimeout(90_000);
    // The host's subagent settings with one custom type (shapes of settings-subagent-types.spec.ts).
    await page.route('**/api/settings/subagents', route => route.fulfill({ json: {
      harnesses: { pi: { enabled: true, limit: { value: 8, min: 1, max: 32, default: 8 },
        model: { value: 'parent', options: [{ value: 'parent', label: '跟随父会话' }], effective: { kind: 'parent' } } } },
      types: { dir: '/home/station/.pi/agent/polyforge/agents', truncated: false, items: [{ file: '/home/station/.pi/agent/polyforge/agents/critic.md',
        name: 'critic', valid: true, errors: [], fields: { name: 'critic', description: 'Critiques', piTools: ['read'], model: 'inherit' },
        harnesses: { pi: { label: 'Pi', model: '跟随「子代理模型」设置' } } }],
        builtins: [{ name: 'general-purpose', description: 'General-purpose agent' }],
        tools: { pi: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'], claude: ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob'] },
        thinking: ['off', 'low', 'high'] } } }));
    await signIn(page);
    await open(page);
    await go(page, 'Harness');
    await settings(page).getByRole('navigation', { name: 'Harness 列表' }).getByRole('button', { name: 'Pi', exact: true }).click();
    await level(page, 'Pi', '设置 › Harness', '返回 Harness');
    const subagents = settings(page).getByRole('region', { name: '子代理', exact: true });
    await expect(subagents.getByRole('switch', { name: /启用子代理/ })).toBeChecked();
    await expect(subagents.getByRole('textbox', { name: '子代理数量', exact: true })).toHaveValue('8');
    await expect(subagents.getByRole('combobox', { name: '子代理模型', exact: true })).toHaveValue('parent');
    const types = settings(page).getByRole('region', { name: '可用类型', exact: true });
    await expect(types.locator('[data-type="critic"]')).toBeVisible();
    await expect(types).toContainText('在电脑上编辑自定义类型。');
    await expect(types.getByRole('button', { name: '新建类型' })).toHaveCount(0);
    await expect(types.getByRole('button', { name: '编辑' })).toHaveCount(0);
    // No page of its own (owner 12-06): 子代理 is in each Harness.
    await head(page).getByRole('button', { name: '返回 Harness', exact: true }).click();
    await head(page).getByRole('button', { name: '返回设置列表', exact: true }).click();
    await expect(nav(page).getByRole('button', { name: '子代理', exact: true })).toHaveCount(0);
    await fitsWidth(page);
  });

  test('Harness › Pi on a phone: 环境变量 only says to edit them on a computer, and reads nothing (polyforge#326)', async ({ page }) => {
    test.setTimeout(90_000);
    const reads: string[] = [];
    await page.route('**/api/settings/harness-env', route => {
      reads.push(route.request().method());
      return route.fulfill({ json: { claude: { version: 'missing', rows: [] }, pi: { version: 'v1', rows: [{ name: 'HTTPS_PROXY' }] } } });
    });
    await signIn(page);
    await open(page);
    await go(page, 'Harness');
    await settings(page).getByRole('navigation', { name: 'Harness 列表' }).getByRole('button', { name: 'Pi', exact: true }).click();
    await level(page, 'Pi', '设置 › Harness', '返回 Harness');
    const env = settings(page).getByRole('region', { name: '环境变量', exact: true });
    await env.scrollIntoViewIfNeeded();
    await expect(env).toContainText('环境变量请在电脑上编辑。');
    await expect(env.getByRole('button')).toHaveCount(0);
    await expect(env.locator('[data-env]')).toHaveCount(0);
    expect(reads).toEqual([]);
    await fitsWidth(page);
  });

  test('Harness › Claude Code on a phone: AGENTS.md only says to edit it on a computer, and reads nothing (polyforge#334)', async ({ page }) => {
    test.setTimeout(90_000);
    const reads: string[] = [];
    await page.route('**/api/settings/harness-instructions', route => {
      reads.push(route.request().method());
      const side = { file: '~/.claude/CLAUDE.md', exists: true, content: 'synthetic rules', version: 'v1' };
      return route.fulfill({ json: { claude: side, pi: { ...side, file: '~/.pi/agent/AGENTS.md' } } });
    });
    await signIn(page);
    await open(page);
    await go(page, 'Harness');
    await settings(page).getByRole('navigation', { name: 'Harness 列表' }).getByRole('button', { name: 'Claude Code', exact: true }).click();
    await level(page, 'Claude Code', '设置 › Harness', '返回 Harness');
    const tab = settings(page).getByRole('region', { name: 'AGENTS.md', exact: true });
    await tab.scrollIntoViewIfNeeded();
    await expect(tab).toContainText('AGENTS.md 请在电脑上编辑。');
    await expect(tab.getByRole('button')).toHaveCount(0);
    await expect(tab.getByRole('textbox')).toHaveCount(0);
    await expect(tab).not.toContainText('synthetic rules');
    expect(reads).toEqual([]);
    await fitsWidth(page);
  });

  test('Git 与 GitHub on a phone: the default identity and the GitHub account; per-remote rules and hand-written includes are a desktop\'s', async ({ page }) => {
    test.setTimeout(90_000);
    // A host with a rule and a hand-written include (shapes of git-identity.spec.ts, the real route's).
    await page.route('**/api/settings/git-identity', route => route.fulfill({ json: {
      git: { state: 'ready', version: '2.43.0', hasconfig: true }, file: '~/.gitconfig', managedDir: '~/.config/polyforge/git-identity',
      default: { name: 'Owner Name', email: 'owner@example.com' },
      rules: [{ id: 'r1', remote: 'github.com/acme', email: 'owner@acme.example', patterns: ['https://github.com/acme/**'] }],
      manual: [{ path: '~/.gitconfig-work', conditions: ['gitdir:~/work/'], email: 'owner@work.example' }] } }));
    await signIn(page);
    await open(page);
    await go(page, 'Git 与 GitHub');
    await level(page, 'Git 与 GitHub', '设置 › 主机', '返回设置列表');
    const identity = settings(page).locator('[data-settings-section="identity"]');
    await expect(identity.getByRole('group', { name: '默认身份', exact: true }).getByLabel('邮箱')).toHaveValue('owner@example.com');
    await expect(identity).toContainText('按远程地址的身份和手工配置请在电脑上查看、修改。');
    await expect(identity.getByRole('list', { name: '按远程地址的规则' })).toHaveCount(0);
    await expect(identity.getByRole('list', { name: '手工配置' })).toHaveCount(0);
    await expect(identity.getByRole('button', { name: '添加规则', exact: true })).toHaveCount(0);
    await expect(settings(page).locator('[data-settings-section="account"]')).toBeVisible();
    await fitsWidth(page);
  });

  test('关闭对外访问 and 退出 Tailscale first say 「这台手机会断开」 in a sheet at the screen\'s foot; a browser keeps 「退出此浏览器」', async ({ page, baseURL }) => {
    test.setTimeout(90_000);
    // The fixture's own origin stands in for the ts.net address the phone opened the page on (settings-remote.spec.ts D7).
    await signIn(page, { remote: { view: { state: 'connected', enabled: true, hostname: 'polyforge-gcp', allowTailnet: false,
      address: new URL(baseURL!).origin, login: 'owner@example.com', keyExpiry: new Date(Date.now() + 170 * 86_400_000).toISOString(),
      installed: '1.104.7', latest: '1.104.7' } } });
    await open(page);
    await go(page, '对外访问');
    const { width, height } = page.viewportSize()!;
    await settings(page).getByRole('switch', { name: '开启对外访问', exact: true }).click();
    const off = page.getByRole('dialog', { name: '关闭对外访问？' });
    await expect(off).toContainText('这台手机会断开。');
    await expect(off).not.toContainText('此页经 Tailscale 打开');
    // A sheet across the foot of the screen, its two keys side by side, each a finger's size.
    const sheet = await box(off);
    expect([sheet.x, sheet.width, Math.round(sheet.y + sheet.height)]).toEqual([0, width, height]);
    const [cancel, confirm] = await Promise.all([box(off.getByRole('button', { name: '取消', exact: true })),
      box(off.getByRole('button', { name: '关闭对外访问', exact: true }))]);
    expect(Math.abs(cancel.y - confirm.y)).toBeLessThanOrEqual(1);
    expect(Math.abs(cancel.width - confirm.width)).toBeLessThanOrEqual(1);
    expect(Math.min(cancel.height, confirm.height)).toBeGreaterThanOrEqual(44);
    await off.getByRole('button', { name: '取消', exact: true }).click();
    await expect(off).toHaveCount(0);

    await settings(page).getByText('高级', { exact: true }).click();
    await settings(page).getByRole('button', { name: '退出 Tailscale', exact: true }).click();
    const logout = page.getByRole('dialog', { name: /退出 Tailscale 账号/ });
    await expect(logout).toContainText('这台手机会断开。');
    await logout.getByRole('button', { name: '取消', exact: true }).click();

    // A phone browser signed in with the host key itself: its 此主机 keeps 「退出此浏览器」 (only the app hides it).
    await head(page).getByRole('button', { name: '返回设置列表', exact: true }).click();
    await go(page, '此主机');
    await expect(settings(page).getByRole('button', { name: '退出此浏览器', exact: true })).toBeVisible();
  });

  test('对外访问 on a phone: Tailscale and the paired phones, each removable; adding a phone is a desktop\'s', async ({ page }) => {
    test.setTimeout(90_000);
    const at = Date.parse('2026-12-02T09:30:00');
    await page.route(url => url.pathname === '/api/devices', route => route.fulfill({ json: { max: 32, canPair: true, devices: [
      { id: '0011223344556677', name: 'Pixel 7', platform: 'android', createdAt: at, lastSeenAt: at, origin: 'https://polyforge.tail1234.ts.net', current: false },
    ] } }));
    await signIn(page, { remote: { view: { state: 'off', enabled: false, hostname: 'polyforge-gcp', installed: '1.104.7', latest: '1.104.7' } } });
    await open(page);
    await go(page, '对外访问');
    await level(page, '对外访问', '设置 › 主机', '返回设置列表');
    await expect(settings(page).getByRole('heading', { level: 3 })).toHaveText(['连接状态', '手机']);
    const phones = settings(page).getByRole('region', { name: '手机', exact: true });
    await expect(phones).toContainText('添加手机请在电脑上操作');
    await expect(phones.getByRole('listitem', { name: 'Pixel 7' }).getByRole('button', { name: '移除', exact: true })).toBeVisible();
    await expect(settings(page).getByRole('button', { name: '添加手机' })).toHaveCount(0);
    await expect(settings(page).getByRole('link', { name: '下载安卓 App' })).toHaveCount(0);
    await fitsWidth(page);
  });

  test('对外访问 off with a kept login offers 退出 Tailscale too, and its hint says every tailnet member may open it once allowed; all within the width', async ({ page }) => {
    await signIn(page, { remote: { view: { state: 'off', enabled: false, hostname: 'polyforge-gcp', allowTailnet: true,
      address: 'https://polyforge-gcp.tail1234.ts.net', login: 'owner@example.com', installed: '1.104.7', latest: '1.104.7' } } });
    await open(page);
    await go(page, '对外访问');
    await expect(settings(page).getByText('已关闭，登录保留；再打开时直接连接。')).toBeVisible();
    await settings(page).getByRole('region', { name: '连接状态', exact: true }).getByText('了解更多', { exact: true }).click();
    await expect(settings(page).getByText('同一 tailnet 所有成员的设备都可访问，仍需主机密钥。', { exact: true })).toBeVisible();
    const logout = settings(page).getByRole('button', { name: '退出 Tailscale', exact: true });
    await expect(logout).toBeHidden();
    await settings(page).getByText('高级', { exact: true }).click();
    await expect(logout).toBeVisible();
    await fitsWidth(page);
  });
});

// 设置 at a place in the phone app (settings-place-fixture.tsx): a fake Android bridge with its back button.
test.describe('opened at a place, the phone app', () => {
  // The viewport of the page's own index.html: a phone lays it out at its width.
  const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">' +
    '<div id="root"></div>' +
    '<script type="module" src="/test/settings-place-fixture.tsx"></script></html>';
  let server: Server;
  let origin: string;
  let closeVite: () => Promise<void>;

  test.beforeAll(async ({}, info) => {
    const fixture = createFixture({});
    const handle = fixture.listeners('request')[0] as (request: IncomingMessage, response: ServerResponse) => void;
    // As settings-place.spec.ts: the page served as is, so JSX through esbuild rather than the React plugin's preamble.
    // A cache per worker slot: the three phone projects run this file at the same time (playwright.config.ts).
    const vite = await createVite({ configFile: false, cacheDir: join(info.project.outputDir, `mobile-settings-vite-${info.parallelIndex}`),
      optimizeDeps: { entries: ['test/settings-place-fixture.tsx'] }, esbuild: { jsx: 'automatic' },
      server: { middlewareMode: true, ws: false, watch: null }, logLevel: 'warn' });
    closeVite = () => vite.close();
    server = createServer((request, response) => {
      const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      if (path === '/') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end(html);
      } else if (path.startsWith('/api/') || path.startsWith('/__fixture/')) handle(request, response);
      else vite.middlewares(request, response);
    });
    await new Promise<void>(listening => server.listen(0, '127.0.0.1', listening));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  test.afterAll(async () => {
    server?.closeAllConnections();
    await new Promise(closed => server?.close(closed));
    await closeVite?.();
  });

  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
        platform: 'android', version: '0.1.0-test',
        onBack(listener: () => boolean) {
          window.__pfBack = listener;
          return () => { if (window.__pfBack === listener) window.__pfBack = undefined; };
        },
      }) });
    });
  });

  /** One press of the app's back button; true when the page handled it. */
  const back = (page: Page) => page.evaluate(() => window.__pfBack!());

  async function openAt(page: Page, place: Record<string, unknown>, reset: Record<string, unknown> = {}) {
    expect((await page.request.post(`${origin}/__fixture/reset`, { data: reset })).ok()).toBe(true);
    expect((await page.request.post(`${origin}/api/web-auth`, { data: { password: 'fixture-secret' } })).ok()).toBe(true);
    await page.goto(`${origin}/?place=${encodeURIComponent(JSON.stringify(place))}`);
    // The first page load transforms the settings modules on demand.
    await expect(settings(page)).toBeVisible({ timeout: 30_000 });
  }

  test('opened at a page it shows that page; the back button goes up to the list, then closes 设置', async ({ page }) => {
    test.setTimeout(90_000);
    await openAt(page, { page: 'terminal' });
    await level(page, '终端', '设置 › 界面', '返回设置列表');
    expect(await back(page)).toBe(true);
    await level(page, '设置', undefined, '关闭设置');
    await expect(nav(page).getByRole('button', { name: '终端', exact: true })).toBeFocused();
    expect(await back(page)).toBe(true);
    await expect(settings(page)).toHaveCount(0);
    await expect(page.getByRole('status')).toHaveText('设置已关闭');
  });

  test('removing this phone says 「这台手机会断开」; 此主机 has no 「退出此浏览器」: the app signs in itself', async ({ page }) => {
    test.setTimeout(90_000);
    const at = Date.parse('2026-12-02T09:30:00');
    await page.route(url => url.pathname === '/api/devices', route => route.fulfill({ json: { max: 32, canPair: false, devices: [
      { id: '0011223344556677', name: 'Galaxy S24', platform: 'android', createdAt: at, lastSeenAt: at, origin: 'https://polyforge.tail1234.ts.net', current: true },
    ] } }));
    await openAt(page, { page: 'remote', section: 'devices' });
    await settings(page).getByRole('listitem', { name: 'Galaxy S24' }).getByRole('button', { name: '移除', exact: true }).click();
    const remove = page.getByRole('dialog', { name: '移除「Galaxy S24」？' });
    await expect(remove).toContainText('这台手机会断开。');
    await expect(remove).not.toContainText('这是此设备');
    await remove.getByRole('button', { name: '取消', exact: true }).click();
    await expect(remove).toHaveCount(0);

    expect(await back(page)).toBe(true);
    await go(page, '此主机');
    await level(page, '此主机', '设置 › 主机', '返回设置列表');
    await expect(settings(page).getByRole('button', { name: '退出此浏览器', exact: true })).toHaveCount(0);
  });

  // The places the app's entries open (App.tsx openSettings, M-NAV batch 3; a workspace's 「⋯」 below, the drawer's 设置
  // above): 「设置 Polyforge」 and the work items' AIHub link, 「前往镜像设置」, 「管理连接」, 「+」 with no Harness. Each
  // shows its page with its place in view, fits the width with 44px targets, and goes back up. A place naming a Harness
  // shows that Harness a level deeper (dev.31 PHONESET): back goes to Harness's list first; with none named, the list.
  for (const [entry, place, title, path, shown] of [
    ['「设置 Polyforge」、工单栏 AIHub', { page: 'cells' }, '连接', '设置 › AIHub', undefined],
    ['「前往镜像设置」', { page: 'workstation', section: 'image' }, '此主机', '设置 › 主机', '[data-settings-section="image"]'],
    ['「管理连接」', { page: 'models', harness: 'claude', section: 'auth' }, 'Claude Code', '设置 › Harness', '[data-settings-section="auth"]'],
    ['无 Harness 时「+」', { page: 'models', section: 'install' }, 'Harness', '设置', '.pf-settings-harness-list'],
  ] as const) {
    test(`${entry} opens its page with its place in view; it fits, and back goes to the list`, async ({ page }) => {
      test.setTimeout(90_000);
      await openAt(page, place);
      const deeper = path === '设置 › Harness';
      await level(page, title, path, deeper ? '返回 Harness' : '返回设置列表');
      if (shown) await expect(settings(page).locator('.pf-settings-content').locator(shown).first()).toBeInViewport();
      const content = settings(page).locator('.pf-settings-content');
      expect(await content.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
      await fitsWidth(page);
      for (const target of await content.locator('button, select, input:not([type="checkbox"], [type="radio"], [type="range"])').all()) {
        if (await target.isVisible()) expect((await box(target)).height, String(target)).toBeGreaterThanOrEqual(44);
      }
      if (deeper) {
        expect(await back(page)).toBe(true);
        await level(page, 'Harness', '设置', '返回设置列表');
      }
      expect(await back(page)).toBe(true);
      await level(page, '设置', undefined, '关闭设置');
      expect(await back(page)).toBe(true);
      await expect(settings(page)).toHaveCount(0);
    });
  }

  test('opened at a desktop page it says where to do that, and back returns to the list; opened at no page it shows the list', async ({ page }) => {
    test.setTimeout(90_000);
    // A page a phone does not list (polyforge#318), opened from elsewhere: its name, one line, ← to the list.
    await openAt(page, { page: 'preferences' });
    await level(page, '使用偏好', '设置 › 界面', '返回设置列表');
    await expect(settings(page).getByText('请在电脑或平板上操作。', { exact: true })).toBeVisible();
    await expect(settings(page).getByRole('button', { name: '管理连接', exact: true })).toHaveCount(0);
    // The line alone: no notice of the page a phone lists in its place (连接's, as the engine's sentence).
    await openAt(page, { page: 'projects' }, { settings: { cells: [], canAddCells: true, canWriteCells: true,
      issues: { engine: '主机的 pf 引擎没有运行。' } } });
    await level(page, '项目', '设置 › AIHub', '返回设置列表');
    await expect(settings(page).getByText('请在电脑或平板上操作。', { exact: true })).toBeVisible();
    await expect(settings(page).getByText('主机的 pf 引擎没有运行。')).toHaveCount(0);
    await openAt(page, { page: 'preferences' });
    await level(page, '使用偏好', '设置 › 界面', '返回设置列表');
    expect(await back(page)).toBe(true);
    await level(page, '设置', undefined, '关闭设置');
    await expect(nav(page).getByRole('button', { name: '使用偏好', exact: true })).toHaveCount(0);
    expect(await back(page)).toBe(true);
    await expect(settings(page)).toHaveCount(0);
    await openAt(page, {});
    await level(page, '设置', undefined, '关闭设置');
    // The phone app is a phone at any width, turned sideways too: still two levels.
    await page.setViewportSize({ width: 820, height: 380 });
    await expect(settings(page)).toHaveAttribute('data-phone', 'true');
    await level(page, '设置', undefined, '关闭设置');
    await go(page, '外观');
    await level(page, '外观', '设置 › 界面', '返回设置列表');
    expect(await box(settings(page))).toEqual({ x: 0, y: 0, width: 820, height: 380 });
  });
});
