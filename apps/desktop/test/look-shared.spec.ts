// carries: packages/ui/src/kit/desktop-surfaces.css, packages/ui/src/kit/list-filters.css, packages/ui/src/kit/settings/inline.css, apps/desktop/src/renderer/style.css
import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { fakeLauncher } from './fake-bridges.ts';
import { lookThemes, openDashboard, openHarness, openLookApp, openPage, openProject, openSettings, openTeam, openWorkItems } from './look-fixture.ts';
import { settingsPage } from './settings-nav.ts';
import { launcherHarness } from './vite-harness.ts';

test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
test.setTimeout(120_000);

type Kind = 'tag' | 'tag colour' | 'select' | 'segments' | 'segment' | 'switch' | 'radio' | 'disclosure' | 'disabled button';
type Found = { kind: Kind; key: string; look: string; name: string };

const collect = (page: Page) => page.evaluate(() => {
  const found: { kind: string; key: string; look: string; name: string }[] = [];
  const root = document.querySelector('dialog[open]') ?? document.body;
  const clear = 'rgba(0, 0, 0, 0)';
  const shown = [...root.querySelectorAll<HTMLElement>('*')].filter(node => node.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    && node.getBoundingClientRect().height > 1 && !node.closest('.team-messages > header'));
  const px = (value: number) => Math.round(value * 10) / 10;
  const add = (kind: string, node: Element, key: string, ...look: (string | number)[]) =>
    found.push({ kind, key, look: look.join(' | '), name: (node.getAttribute('aria-label') ?? node.textContent ?? '').trim().slice(0, 24) });
  for (const node of shown) {
    const style = getComputedStyle(node), { height, width } = node.getBoundingClientRect();
    const frame = [style.borderRadius, style.borderWidth, ...style.borderWidth === '0px' ? [] : [style.borderColor]];
    const filled = style.backgroundColor !== clear;
    const text = node.childElementCount ? '' : node.textContent!.trim();
    if (text && filled && parseFloat(style.fontSize) <= 12 && !/^[\d+✓]+$/.test(text)
      && !node.matches('button, a, label, select, option, summary, textarea, code, kbd, th, td, p, [role="tab"]') && !node.closest('code, pre, .lane-graph, svg')) {
      add('tag', node, '', height, style.borderRadius, style.borderWidth, style.padding, style.fontSize, style.lineHeight, style.fontWeight);
      add('tag colour', node, style.color, style.backgroundColor);
    }
    if (node.matches('select:not([multiple]), .list-filter-select')) {
      const arrow = /width='(\d+)' height='(\d+)'/.exec(style.backgroundImage);
      add('select', node, '', px(height), ...frame, style.backgroundColor, arrow ? `${arrow[1]}x${arrow[2]}` : 'no arrow');
    }
    const cells = [...node.children].filter(child => child.matches('button[aria-pressed], button[role="tab"], [role="radio"], label:has(> input[type="radio"])'));
    if (filled && cells.length > 1 && cells.length === node.childElementCount && !cells.some(cell => cell.matches('.pf-list-row'))) {
      add('segments', node, '', px(height), ...frame, style.backgroundColor, style.padding);
      for (const cell of cells) {
        const own = getComputedStyle(cell), on = cell.matches('[aria-pressed="true"], [aria-selected="true"], [aria-checked="true"], [data-checked]');
        add('segment', cell, String(on), px(cell.getBoundingClientRect().height), own.borderRadius, own.borderWidth, own.backgroundColor, own.color, own.fontSize);
      }
    }
    if (node.matches('[role="switch"]')) add('switch', node, String((node as HTMLInputElement).checked), width, height, ...frame, style.backgroundColor);
    if (node.matches('input[type="radio"]')) {
      const { checked, disabled } = node as HTMLInputElement;
      add('radio', node, `${checked} ${disabled}`, style.appearance, width, height, ...frame, style.backgroundColor);
    }
    if (node.matches('summary:not(.shell-button, .shell-station-menu > *, [aria-haspopup], .desktop-button), .pf-disclosure, .pf-disclosure-end')) {
      const marks = [getComputedStyle(node, '::before'), getComputedStyle(node, '::after')].filter(mark => !['none', 'normal'].includes(mark.content) && mark.display !== 'none');
      add('disclosure', node, '', style.listStyleType, ...marks.flatMap(mark => [mark.content, mark.width, mark.height, mark.maskImage.length > 9 ? 'chevron' : 'none']));
    }
    if (node.matches('button:disabled')) add('disabled button', node, '', style.opacity);
  }
  return found;
}) as Promise<Found[]>;

const controlPages: Record<string, (page: Page) => Promise<unknown>> = {
  '工单': async page => { await openWorkItems(page); await page.locator('.work-row').nth(1).click(); },
  '记忆': page => openPage(page, '记忆'),
  '工作流': async page => { await openPage(page, '工作流'); await page.locator('.wf-item').nth(2).click(); await expect(page.getByText('说明文件')).toBeVisible(); },
  '智能体': async page => { await openPage(page, '智能体'); await expect(page.getByRole('region', { name: '智能体详情' })).toBeVisible(); },
  'AIHub › 执行': async page => { await openDashboard(page, '执行'); await expect(page.getByRole('table')).toBeVisible(); },
  'AIHub › Agent': async page => { await openDashboard(page, 'Agent'); await expect(page.getByRole('table')).toBeVisible(); },
  '团队': page => openTeam(page, '团队'),
  '设置 › 外观': page => openSettings(page, '外观'),
  '设置 › 终端': page => openSettings(page, '终端'),
  '设置 › 此主机': page => openSettings(page, '此主机'),
  '设置 › Harness › MCP': async page => { await openHarness(page, 'MCP'); await expect(settingsPage(page).getByText('已连接', { exact: true })).toBeVisible(); },
  '设置 › Harness › 安装与登录': page => openHarness(page, '安装与登录'),
  '设置 › 项目 › 工作流': page => openProject(page, '工作流'),
  '设置 › 项目 › 成员': async page => {
    await openProject(page, '成员');
    await settingsPage(page).getByRole('button', { name: '添加成员' }).click();
    await settingsPage(page).getByRole('textbox', { name: '用户' }).fill('三');
    await expect(settingsPage(page).getByRole('radio').first()).toBeVisible();
  },
};

const rest = async (page: Page) => {
  await page.mouse.move(2, 2);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForFunction(() => document.getAnimations().every(motion => !(motion instanceof CSSTransition) || motion.playState === 'finished'));
};

type Looks = Map<string, Map<string, string[]>>;
async function gather(page: Page, name: string, looks: Looks, pages: Map<Kind, Set<string>>) {
  await rest(page);
  for (const { kind, key, look, name: control } of await collect(page)) {
    const id = key ? `${kind} (${key})` : kind;
    const seen = looks.get(id) ?? looks.set(id, new Map()).get(id)!;
    seen.set(look, [...seen.get(look) ?? [], `${name}「${control}」`]);
    (pages.get(kind) ?? pages.set(kind, new Set()).get(kind)!).add(name);
  }
}
function expectOneLook(looks: Looks) {
  const mixed = [...looks].filter(([, seen]) => seen.size > 1).map(([id, seen]) =>
    `${id}\n${[...seen].map(([look, where]) => `  ${look}  ←  ${where.slice(0, 4).join('、')}`).join('\n')}`);
  expect(mixed.join('\n')).toBe('');
  const only = (kind: string) => [...looks.get(kind)?.keys() ?? []];
  for (const look of only('select')) expect(look).toContain('10x6');
  for (const look of only('disclosure')) expect(look).toBe('none | "" | 12px | 12px | chevron');
  for (const look of only('disabled button')) expect(look).toBe('0.55');
  for (const on of [true, false]) for (const look of only(`switch (${on})`)) expect(look).toMatch(/^36 \| 20 \| 999px \| 0px/);
  for (const [id, seen] of looks) if (id.startsWith('radio')) expect([...seen.keys()][0], id).toMatch(id.startsWith('radio (true') ? /^none \| 16 \| 16 \| 50% \| 5px/ : /^none \| 16 \| 16 \| 50%/);
}

for (const [theme, label] of lookThemes) test(`one look on every page: tags, selects, segments, switches and radios (${label})`, async ({ page }) => {
  await openLookApp(page, theme, { hub: 'team' });
  const looks: Looks = new Map(), pages = new Map<Kind, Set<string>>();
  for (const [name, open] of Object.entries(controlPages)) await test.step(name, async () => {
    await open(page);
    await gather(page, name, looks, pages);
  });
  expectOneLook(looks);
  for (const [kind, least] of [['tag', 3], ['select', 3], ['segments', 3], ['switch', 2], ['radio', 1], ['disclosure', 2], ['disabled button', 2]] as const) {
    expect(pages.get(kind)?.size ?? 0, `${kind}: ${[...pages.get(kind) ?? []]}`).toBeGreaterThanOrEqual(least);
  }
});

test.describe('the install wizard', () => {
  test.use({ bypassCSP: true });
  const launcher = launcherHarness();
  test('one look on every page: the install wizard on the start page has the controls of the settings', async ({ page }) => {
    const looks: Looks = new Map(), pages = new Map<Kind, Set<string>>();
    await openLookApp(page, 'light', { hub: 'team' });
    await openSettings(page, '外观');
    await gather(page, '设置', looks, pages);
    await controlPages['设置 › 项目 › 成员'](page);
    await gather(page, '设置', looks, pages);
    await fakeLauncher(page, () => ({ nativeSetup: { action: async (_id, input) => input.action === 'check' ? { ok: true, check: { port: 8443, checks: [], versions: [
      { version: '0.3.1-dev.2', source: { type: 'channel', channel: 'dev' }, incompatible: '要先更新这个客户端。' },
      { version: '0.3.1-dev.1', source: { type: 'channel', channel: 'dev' } }] } } : { ok: true } } }));
    await page.goto(`${launcher.origin}/src/launcher/index.html`);
    await page.getByRole('button', { name: '添加远程主机' }).click();
    const wizard = page.getByRole('dialog', { name: '添加远程主机' });
    await expect(wizard.getByLabel('服务器地址')).toBeVisible();
    await gather(page, '安装向导 › 登录', looks, pages);
    await wizard.getByLabel('服务器地址').fill('fixture.example.invalid');
    await wizard.getByRole('button', { name: '登录服务器', exact: true }).click();
    await wizard.getByRole('checkbox', { name: '我已核对，指纹一致' }).check();
    await wizard.getByRole('button', { name: '信任并连接' }).click();
    await expect(wizard.getByRole('radio')).toHaveCount(2);
    await gather(page, '安装向导 › 版本', looks, pages);
    expectOneLook(looks);
    for (const kind of ['radio', 'segments', 'disabled button'] as const) expect(pages.get(kind)?.size ?? 0, kind).toBeGreaterThanOrEqual(2);
  });
});

test('one look on every page: a disclosure turns its arrow, a row under the pointer fades in, and reduced motion stops both', async ({ page }) => {
  await openLookApp(page, 'light');
  await controlPages['工作流'](page);
  const summary = page.locator('.wf-brief summary').first();
  const arrow = (key: 'rotate' | 'transitionDuration') => summary.evaluate((node, name) => {
    const style = getComputedStyle(node, '::before');
    if (name === 'transitionDuration') return style.transitionDuration;
    const { a, b } = new DOMMatrix(style.transform);
    return String(Math.round(Math.atan2(b, a) * 180 / Math.PI));
  }, key);
  expect(await arrow('rotate')).toBe('0');
  await summary.click();
  await expect.poll(() => arrow('rotate')).toBe('90');
  const row = page.locator('.wf-item').first();
  expect(await arrow('transitionDuration')).toBe('0.12s');
  await expect(row).toHaveCSS('transition-duration', '0.1s');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await arrow('transitionDuration')).toBe('0s');
  await expect(row).toHaveCSS('transition-duration', '0s');
  await openSettings(page, '外观');
  const toggle = settingsPage(page).getByRole('switch').first();
  const knob = () => toggle.evaluate(node => getComputedStyle(node, '::before').transitionDuration);
  expect(await knob()).toBe('0s');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  expect(await knob()).toBe('0.12s');
});

test('one look on every page: a page being read turns a small spinner, slower under reduced motion, without a box around it', async ({ page }) => {
  await openLookApp(page, 'light');
  await page.route('**/api/workspaces**', () => {});
  await page.reload();
  await page.getByRole('button', { name: '工单入口', exact: true }).click();
  const empty = page.locator('.desktop-empty', { hasText: '正在读取工作空间…' }).first();
  const spinner = empty.locator('.desktop-empty-spinner');
  await expect(spinner).toHaveCSS('width', '16px');
  await expect(spinner).toHaveCSS('animation-duration', '0.8s');
  await expect(empty).toHaveCSS('border-top-width', '0px');
  await expect(empty).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect(spinner).toHaveCSS('animation-duration', '2.4s');
});

test('one look on every page: a select in a dialog is as high as the input beside it, on a phone too', async ({ page }) => {
  await openLookApp(page, 'light', { hub: 'team' });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await openWorkItems(page);
    await page.locator('.work-create-open').click();
    const dialog = page.getByRole('dialog');
    const heights = (field: string) => dialog.locator(field).evaluateAll(nodes => [...new Set(nodes.map(node => node.getBoundingClientRect().height))]);
    await expect(dialog.locator('select').first()).toBeVisible();
    expect(await heights('select'), String(width)).toEqual(await heights('input:not([type]), input[type="text"]'));
    await dialog.getByRole('button', { name: '关闭' }).click();
  }
});

const lists: Record<string, [open: (page: Page) => Promise<unknown>, rows: string]> = {
  '工单': [page => openWorkItems(page), '.work-list li > button'],
  '任务': [page => openWorkItems(page, '任务'), '.work-list li > button'],
  '记忆': [page => openPage(page, '记忆'), '.memory-list li > button'],
  '工作流': [page => openPage(page, '工作流'), '.wf-item'],
  '智能体': [page => openPage(page, '智能体'), '.agents-list section > button'],
  'AIHub › 项目': [page => openDashboard(page, '项目'), '.dash-project-list li > button'],
  'AIHub › 需要关注': [page => openDashboard(page, '运行态势'), '.dash-rows li > button'],
  '团队': [page => openTeam(page, '团队'), '.team-messages-list[aria-label="单聊"] > .team-messages-row'],
  '团队 › Agent': [page => openTeam(page, 'Agent'), '.agent-group .team-messages-row'],
};
const rowLook = (row: Locator) => row.evaluate(node => {
  const style = getComputedStyle(node), title = getComputedStyle((node.querySelector('strong, .dash-title') ?? node.querySelector('span'))!);
  const line = (box: Element | null) => box ? getComputedStyle(box).borderTopWidth : '0px';
  return { radius: style.borderRadius, inline: `${style.paddingInlineStart} ${style.paddingInlineEnd}`, border: style.borderWidth, background: style.backgroundColor,
    title: title.color, line: node.parentElement!.matches('li, .wf-item-row') ? line(node.parentElement) : '0px' };
});

for (const [theme, label] of lookThemes) test(`list rows look the same on every page, at rest, under the pointer and picked (${label})`, async ({ page }) => {
  await openLookApp(page, theme, { hub: 'team' });
  const looks = { rest: {} as Record<string, unknown>, hover: {} as Record<string, unknown>, picked: {} as Record<string, unknown> };
  for (const [name, [open, selector]] of Object.entries(lists)) {
    await test.step(name, async () => {
      await open(page);
      const rows = page.locator(selector);
      await expect(rows.nth(1)).toBeVisible();
      await rest(page);
      const row = rows.nth(1);
      looks.rest[name] = await rowLook(row);
      const [first, second] = [await rows.nth(0).boundingBox(), await row.boundingBox()];
      expect(Math.round((second!.y - first!.y - first!.height) * 10) / 10, `${name}: space between rows`).toBe(2);
      await row.hover();
      await expect(row, name).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await rest(page);
      await row.hover();
      await page.waitForTimeout(150);
      looks.hover[name] = await rowLook(row);
      if (name === 'AIHub › 需要关注') return;
      await row.click();
      await expect(row).toHaveAttribute(name === '记忆' ? 'aria-current' : 'aria-pressed', 'true');
      await rest(page);
      const picked = await rowLook(row);
      looks.picked[name] = picked;
      for (const tag of await row.locator('.pf-tag').all()) await expect(tag).not.toHaveCSS('background-color', picked.background);
    });
  }
  for (const [state, byPage] of Object.entries(looks)) {
    const all = Object.values(byPage);
    expect(byPage, state).toEqual(Object.fromEntries(Object.keys(byPage).map(name => [name, all[0]])));
  }
  const title = (state: keyof typeof looks) => (looks[state]['工单'] as { title: string }).title;
  expect(title('picked')).toBe(title('rest'));
});

test('list rows look the same: the tables of agents and of running tickets share rows, group rows and lines', async ({ page }) => {
  await openLookApp(page, 'light', { hub: 'team' });
  const measure = async () => {
    const table = page.getByRole('table');
    await expect(table.locator('tbody td').first()).toBeVisible();
    await page.locator('.dash-toolbar').getByRole('combobox', { name: '分组' }).selectOption({ label: await page.locator('.dash-toolbar').getByRole('combobox', { name: '分组' })
      .locator('option', { hasText: '按项目' }).count() ? '按项目分组' : '按主机分组' });
    await rest(page);
    return table.evaluate(node => Object.fromEntries(['thead th', 'tbody tr:not(.dash-group) td', '.dash-group th'].map(selector => {
      const { padding, borderBottomWidth, borderBottomColor, backgroundColor, color, fontSize } = getComputedStyle(node.querySelector(selector)!);
      return [selector, { padding, borderBottomWidth, borderBottomColor, backgroundColor, color, fontSize }];
    })));
  };
  await openDashboard(page, '执行');
  const running = await measure();
  await openDashboard(page, 'Agent');
  expect(await measure()).toEqual(running);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('list rows look the same: every row is at least 44px to the touch', async ({ page }) => {
    await openLookApp(page, 'light', { hub: 'team' });
    for (const [name, [open, selector]] of Object.entries(lists)) {
      if (name === 'AIHub › 项目') continue;
      await open(page);
      const rows = page.locator(selector);
      await expect(rows.nth(1)).toBeVisible();
      const heights = await rows.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height));
      expect(Math.min(...heights), name).toBeGreaterThanOrEqual(44);
    }
  });
});
