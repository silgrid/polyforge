// carries: packages/ui/src/kit/mobile-shell.ts, packages/ui/src/kit/ui/toast.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/useHostConnection.ts, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css, packages/ui/src/session/session-view.css, packages/ui/src/memory/memory-view.css, packages/ui/src/memory/MemoryView.tsx, packages/ui/src/workitem/WorkItemsView.tsx, packages/ui/src/workitem/WorkDetails.tsx, packages/ui/src/kit/desktop-surfaces.css, packages/ui/src/execution/jobs-pane.css, apps/desktop/src/renderer/index.html, apps/desktop/src/renderer/main.tsx, apps/desktop/src/shared/client-app-bridge.ts, apps/brand/icon-small.svg, apps/desktop/src/renderer/WorkstationMenu.tsx, apps/desktop/src/renderer/app-hosts.ts, packages/ui/src/files/FileExplorer.tsx, packages/ui/src/files/WorkspaceShell.tsx, packages/ui/src/files/terminal-connection.ts, packages/ui/src/session/session-place.ts, apps/desktop/src/renderer/ThemeMenu.tsx, packages/ui/src/models/model-controls.tsx, packages/ui/src/workitem/WorkItemParts.tsx
import { expect, test } from '@playwright/test';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { rangePreferences } from '@polyforge/ui/kit/state';
import { presetAgents } from './agents-fixture.ts';
import { fakeAndroidApp, pressBack } from './fake-bridges.ts';
import { button, expectFinger } from './finger-target.ts';
import { checkCompactBox, tailnet } from './composer-layout.ts';
import { routeFiles } from './file-explorer-fixture.ts';
import { plainSession } from './new-session.ts';
import { signIn } from './page-fixture.ts';

test.use({ launchOptions: { args: tailnet.args } });

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jTaUAAAAASUVORK5CYII=', 'base64');
const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const navButton = (page: Page) => page.getByRole('button', { name: '会话导航', exact: true });
const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
const composer = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true });
const memories = [
  { id: 'mem_review', title: '首期平台评审', project: 'polyforge', type: 'doc.design', updatedAt: '2026-11-29T12:00:00Z', text: '本轮评审记录：手机端先做会话、批准与回答。' },
  { id: 'mem_names', title: '连接名称和标识分开', project: 'polyforge', type: 'rule.ui', updatedAt: '2026-11-28T12:00:00Z', text: '连接的显示名称可以修改，原有模型引用仍用稳定标识。' },
  { id: 'mem_check', title: '干净环境验收清单', project: 'polyforge', type: 'experience.wrap', updatedAt: '2026-11-27T12:00:00Z', text: '检查首次启动的状态。' },
];
const workItem = { id: 'wi_fixture1', slug: 'polyforge#999', project: 'polyforge', profile: 'public', status: 'running',
  goal: '验证手机上的工单详情', createdAt: '2026-11-29T11:00:00Z' };

const fakeBridge = (page: Page) => fakeAndroidApp(page, () => {
  const win = window as { __pfBack?: () => boolean; __pfBackSubscriptions?: number };
  win.__pfBackSubscriptions = 0;
  return { onBack(listener: () => boolean) {
    win.__pfBackSubscriptions!++;
    win.__pfBack = listener;
    return () => { if (win.__pfBack === listener) win.__pfBack = undefined; };
  } };
});

async function routeData(page: Page) {
  await page.route(/\/api\/polyforge\/work-items(\/[^?]+)?\?/, route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/work-items')) return route.fulfill({ json: { pairs: [], items: [workItem] } });
    return route.fulfill({ json: { item: { ...workItem, content: '在 360–412 px 宽度下回答这张工单的待答问题。' } } });
  });
  await page.route(/\/api\/memory(\/[^?]+)?\?/, route => {
    const url = new URL(route.request().url());
    const id = decodeURIComponent(url.pathname.split('/').at(-1)!);
    if (url.pathname === '/api/memory') return route.fulfill({ json: { items: memories.map(({ text, ...row }) => row) } });
    const memory = memories.find(row => row.id === id);
    return memory ? route.fulfill({ json: { memory } }) : route.fulfill({ status: 404, json: {} });
  });
}

async function shot(page: Page, info: TestInfo, name: string) {
  const width = page.viewportSize()!.width;
  await page.screenshot({ path: info.outputPath(`${name}-${width}.png`), animations: 'disabled' });
}

async function fitsWidth(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
}

test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack', automations: { rows: [] }, workspaces: {
    list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'public', projects: ['polyforge'] }] }],
    cells: [{ profile: 'public', state: 'serving', configHash: 'sha-1' }],
  } } })).ok()).toBe(true);
  await fakeBridge(page);
  await routeData(page);
});

test('the Android shell walks through sessions: list, conversation, approve, answer, attach, and back', async ({ page, request }, info) => {
  await signIn(page);
  await expect(page.locator('html')).toHaveAttribute('data-shell', 'android');
  expect(await page.evaluate(() => (window as { __pfBackSubscriptions?: number }).__pfBackSubscriptions)).toBe(1);
  await expect(tool(page, '文件')).toBeVisible();
  await expect(tool(page, '运行中的工作流')).toBeVisible();
  expect((await navButton(page).boundingBox())!.height).toBeGreaterThanOrEqual(32);
  await shot(page, info, '01-home');
  expect(await pressBack(page)).toBe(false);

  await navButton(page).click();
  await expect(rail(page)).toBeVisible();
  for (const name of ['大盘', '工单入口', '记忆', '技能', '智能体', '工作流', '自动化']) await expect(rail(page).getByRole('button', { name, exact: true })).toBeVisible();
  await expect(rail(page).getByRole('link', { name: 'aihub' })).toHaveCount(0);
  await expect(rail(page).getByRole('button', { name: '设置', exact: true })).toBeVisible();
  await expect(rail(page).getByRole('button', { name: '终端', exact: true })).toBeVisible();
  await expect(rail(page).getByRole('button', { name: /数据迁移/ })).toHaveCount(0);
  await shot(page, info, '02-session-list');
  expect(await pressBack(page)).toBe(true);
  await expect(rail(page)).toBeHidden();

  await navButton(page).click();
  await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
  await expect(rail(page)).toBeHidden();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await fitsWidth(page);
  await shot(page, info, '03-session');

  await composer(page).fill('请执行需要权限的命令');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toBeVisible();
  const confirm = { id: 'seed-pi', dialog: { id: 'pi-confirm', method: 'confirm', title: '允许运行 git push？', message: '测试主机的确认' } };
  expect((await request.post('/__fixture/dialog', { data: confirm })).ok()).toBe(true);
  const allow = page.getByRole('button', { name: '允许一次', exact: true });
  await expect(allow).toBeVisible();
  await expectFinger(allow, button);
  await expectFinger(page.getByRole('button', { name: '拒绝', exact: true }), button);
  await expect(allow).toBeInViewport();
  await shot(page, info, '04-approve');
  await allow.click();
  await expect(page.getByText('允许运行 git push？')).toHaveCount(0);

  const select = { id: 'seed-pi', dialog: { id: 'pi-select', method: 'select', title: '选择发布渠道', options: ['dev', 'dev2', 'stable'] } };
  expect((await request.post('/__fixture/dialog', { data: select })).ok()).toBe(true);
  const choice = page.getByRole('button', { name: 'dev2', exact: true });
  await expectFinger(choice, { box: 38 });
  await shot(page, info, '05-answer');
  await choice.click();
  await expect(page.getByText('选择发布渠道')).toHaveCount(0);
  await checkCompactBox(page, 'touch', ['停止']);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);

  await page.locator('.session-attachments input[type=file]').setInputFiles({ name: 'screenshot.png', mimeType: 'image/png', buffer: png });
  const pending = page.getByRole('list', { name: '待发送附件' });
  await expect(pending).toContainText('screenshot.png');
  await composer(page).fill('请看截图');
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeInViewport();
  await fitsWidth(page);
  await shot(page, info, '06-attach');
  const prompt = page.waitForResponse(item => item.request().method() === 'POST' && item.url().endsWith('/api/agent/seed-pi')
    && item.request().postDataJSON()?.type === 'prompt');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  expect((await prompt).request().postDataJSON().images).toHaveLength(1);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);

  expect(await pressBack(page)).toBe(true);
  await expect(rail(page)).toBeVisible();
  expect(await pressBack(page)).toBe(false);
  await expect(rail(page)).toBeVisible();
});

test('one tap opens the model menu again after back closed it @phone-390-only', async ({ page }) => {
  await signIn(page);
  await navButton(page).click();
  await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
  const model = page.getByRole('button', { name: '选择模型', exact: true });
  const menu = page.locator('.session-option-menu');
  await model.tap();
  await expect(menu).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect(menu).toBeHidden();
  await model.tap();
  await expect(menu).toBeVisible();
});

test('an agent on duty keeps its tag @phone-390-only', async ({ page, request }) => {
  const name = '每天早上看一遍所有没合的改动并把结论写信寄给提交的人';
  expect((await request.post('/__fixture/reset', { data: { empty: true, agents: [{ id: 'watch', name, onDuty: true }],
    sessions: [{ id: 'duty', name: '审登录页', cwd: '/fixture/work', agent: { id: 'watch', name } }] } })).ok()).toBe(true);
  await signIn(page);
  await navButton(page).click();
  const row = rail(page).locator('[data-rail-agent="watch"]'), title = row.locator('.rail-agent-name'), tag = row.locator('.pf-tag');
  await expect(tag).toHaveText('值守');
  const cut = (element: HTMLElement) => element.scrollWidth > element.clientWidth;
  expect([await title.evaluate(cut), await tag.evaluate(cut)]).toEqual([true, false]);
  const [outer, inner, words] = await Promise.all([row, tag, title].map(async item => (await item.boundingBox())!));
  expect(inner!.x).toBeGreaterThanOrEqual(words!.x + words!.width);
  expect(inner!.x + inner!.width).toBeLessThanOrEqual(outer!.x + outer!.width);
  await fitsWidth(page);
});

test('智能体 folds away with one tap, and the workspaces do not move it @phone-390-only', async ({ page, request }) => {
  const agent = { id: 'watch', name: '代审' };
  expect((await request.post('/__fixture/reset', { data: { empty: true, agents: [{ ...agent, onDuty: true }],
    workspaces: { list: [{ path: '/fixture/work', name: 'work', bindings: [] }, { path: '/fixture/site', name: 'site', bindings: [] }] },
    sessions: [{ id: 'duty', name: '审登录页', cwd: '/fixture/work', agent }, { id: 'plain', name: '普通闲聊', cwd: '/fixture/work' }] } })).ok()).toBe(true);
  await signIn(page);
  await navButton(page).click();
  const agents = rail(page).locator('.shell-workspace-groups').getByRole('button', { name: /^智能体/ }), watchRow = rail(page).locator('[data-rail-agent="watch"]');
  const duty = rail(page).getByRole('button', { name: /^审登录页/ });
  const site = rail(page).locator('.shell-directory-toggle[title="/fixture/site"]'), work = rail(page).locator('.shell-directory-toggle[title="/fixture/work"]');
  await expect(watchRow).toBeVisible();
  await site.tap();
  await expect(watchRow).toBeVisible();
  await agents.tap();
  await expect(watchRow).toHaveCount(0);
  await expect(site).toHaveAttribute('aria-expanded', 'true');
  await work.tap();
  await expect(agents).toHaveAttribute('aria-expanded', 'false');
  await fitsWidth(page);
  await page.reload();
  await navButton(page).click();
  await expect(agents).toHaveAttribute('aria-expanded', 'false');
  await expect(watchRow).toHaveCount(0);

  await site.tap();
  await rail(page).getByRole('button', { name: '筛选会话', exact: true }).tap();
  const filter = rail(page).getByRole('textbox', { name: '筛选会话' });
  await filter.fill('审登录页');
  await expect(duty).toBeVisible();
  await filter.fill('');
  await expect(watchRow).toHaveCount(0);
  await expect(site).toHaveAttribute('aria-expanded', 'true');
  await agents.tap();
  await watchRow.tap();
  await page.getByRole('dialog', { name: '代审的会话' }).getByRole('button', { name: /^审登录页/ }).tap();
  await expect(rail(page)).toBeHidden();
  await navButton(page).click();
  await expect(watchRow).toBeVisible();
  await expect(site).toHaveAttribute('aria-expanded', 'true');
});

test('the page links show on a phone though 能力 is folded on a computer, where it stays folded @phone-390-only', async ({ page, request, browser }) => {
  expect((await request.post('/__fixture/reset', { data: { automations: { rows: [] }, clientState: { abilitiesFolded: true } } })).ok()).toBe(true);
  await signIn(page);
  await navButton(page).click();
  for (const name of ['大盘', '工单入口', '记忆', '技能', '智能体', '工作流', '自动化']) await expect(rail(page).getByRole('button', { name, exact: true })).toBeVisible();
  await rail(page).getByRole('button', { name: '记忆', exact: true }).click();
  await expect(rail(page)).toBeHidden();

  const computer = await browser.newContext({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false, userAgent: undefined });
  try {
    const desk = await computer.newPage();
    await signIn(desk);
    await expect(rail(desk).getByRole('button', { name: 'polyforge', exact: true })).toHaveCount(0);
    await expect(rail(desk).getByRole('button', { name: '能力', exact: true })).toHaveAttribute('aria-expanded', 'false');
    await expect(rail(desk).getByRole('button', { name: '记忆', exact: true })).toBeVisible();
    await expect(rail(desk).getByRole('button', { name: '技能', exact: true })).toHaveCount(0);
  } finally {
    await computer.close();
  }
});

test('紧凑列表 chosen on a computer leaves the phone app\'s sidebar as it is, turned sideways too @phone-390-only', async ({ page, request }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  const largest = String(rangePreferences.uiFontSizeHighDpi.max) as `${number}`;
  const height = async (locator: Locator) => Math.round((await locator.boundingBox())!.height);
  for (const uiFontSizeHighDpi of [undefined, largest]) {
    const clientState = { compact: true, ...(uiFontSizeHighDpi ? { uiFontSizeHighDpi } : {}) };
    expect((await request.post('/__fixture/reset', { data: { clientState } })).ok()).toBe(true);
    await signIn(page);
    await expect(rail(page)).toBeVisible();
    if (!uiFontSizeHighDpi) {
      expect(await height(rail(page).getByRole('button', { name: '工作空间', exact: true }))).toBe(28);
      expect(await height(rail(page).locator('.shell-workspace .shell-directory-toggle').first())).toBe(36);
      expect(await height(rail(page).locator('.shell-session-row').first())).toBe(44);
    }
    const buttons = rail(page).locator('.shell-rail-links .shell-button');
    await expect(buttons).toHaveCount(7);
    const railRect = (await rail(page).boundingBox())!;
    const cells = await buttons.evaluateAll(elements => elements.map(element => {
      const box = element.getBoundingClientRect();
      const icon = element.querySelector('svg')!.getBoundingClientRect();
      const label = element.querySelector('.shell-rail-label')!;
      const range = document.createRange();
      range.selectNodeContents(label);
      const ink = range.getBoundingClientRect();
      return {
        name: label.textContent ?? '',
        left: box.left, right: box.right, top: box.top, bottom: box.bottom,
        iconLeft: icon.left, iconRight: icon.right, iconWidth: icon.width, iconHeight: icon.height,
        inkLeft: ink.left, inkRight: ink.right, inkWidth: ink.width, inkHeight: ink.height,
        lines: range.getClientRects().length,
      };
    }));
    const tag = uiFontSizeHighDpi ?? 'default';
    for (const cell of cells) {
      expect(cell.iconWidth, `${tag} ${cell.name} icon`).toBeGreaterThan(0);
      expect(cell.iconHeight, `${tag} ${cell.name} icon`).toBeGreaterThan(0);
      expect(cell.inkWidth, `${tag} ${cell.name} label`).toBeGreaterThan(0);
      expect(cell.inkHeight, `${tag} ${cell.name} label`).toBeGreaterThan(0);
      expect(cell.lines, `${tag} ${cell.name} lines`).toBe(1);
      expect(cell.iconLeft, `${tag} ${cell.name}`).toBeGreaterThanOrEqual(cell.left - 1);
      expect(cell.iconRight, `${tag} ${cell.name}`).toBeLessThanOrEqual(cell.right + 1);
      expect(cell.inkLeft, `${tag} ${cell.name}`).toBeGreaterThanOrEqual(cell.left - 1);
      expect(cell.inkRight, `${tag} ${cell.name}`).toBeLessThanOrEqual(cell.right + 1);
      expect(cell.iconRight, `${tag} ${cell.name}`).toBeLessThanOrEqual(cell.inkLeft + 1);
      expect(cell.right, `${tag} ${cell.name} inside rail`).toBeLessThanOrEqual(railRect.x + railRect.width + 0.5);
    }
    for (let i = 0; i < cells.length; i++) {
      for (let j = i + 1; j < cells.length; j++) {
        const a = cells[i]!, b = cells[j]!;
        const overlapX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        expect(overlapX > 0.5 && overlapY > 0.5, `${tag} overlap ${a.name}/${b.name}`).toBe(false);
      }
    }
  }
});

test('the Android shell walks through work items: list, detail, and back', async ({ page }, info) => {
  await signIn(page);
  await navButton(page).click();
  await rail(page).getByRole('button', { name: '工单入口' }).click();
  const list = page.getByRole('region', { name: '工单列表', exact: true });
  const detail = page.getByRole('region', { name: '工单详情', exact: true });
  await expect(list.getByRole('button', { name: /验证手机上的工单详情/ })).toBeVisible();
  await expect(detail).toBeHidden();
  await fitsWidth(page);
  await shot(page, info, '07-work-items');
  await list.getByRole('button', { name: /验证手机上的工单详情/ }).click();
  await expect(list).toBeHidden();
  await expect(detail.getByRole('heading', { name: /验证手机上的工单详情/ })).toBeVisible();
  await fitsWidth(page);
  await shot(page, info, '08-work-item-detail');
  const upright = page.viewportSize()!;
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(list).toBeVisible();
  await expect(page.getByRole('button', { name: '建工单', exact: true })).toBeVisible();
  await page.setViewportSize(upright);
  await expect(list).toBeHidden();
  expect(await pressBack(page)).toBe(true);
  await expect(list).toBeVisible();
  await expect(detail).toBeHidden();
  expect(await pressBack(page)).toBe(true);
  await expect(page.getByRole('main', { name: '工作' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
});

test('the Android shell walks through memory: list, detail, and back', async ({ page }, info) => {
  await signIn(page);
  await navButton(page).click();
  await rail(page).getByRole('button', { name: '记忆', exact: true }).click();
  const list = page.getByRole('region', { name: '记忆列表', exact: true });
  const detail = page.getByRole('region', { name: '记忆详情', exact: true });
  await expect(list.getByRole('button')).toHaveCount(3);
  await expect(detail).toBeHidden();
  await expect(page.locator('.memory-filters')).toBeVisible();
  await fitsWidth(page);
  await shot(page, info, '09-memory');
  await list.getByRole('button', { name: /连接名称和标识分开/ }).click();
  await expect(list).toBeHidden();
  await expect(detail.getByRole('heading', { name: '连接名称和标识分开' })).toBeVisible();
  await expect(detail.getByText('连接的显示名称可以修改，原有模型引用仍用稳定标识。')).toBeVisible();
  await fitsWidth(page);
  await shot(page, info, '10-memory-detail');
  expect(await pressBack(page)).toBe(true);
  await expect(list).toBeVisible();
  await expect(detail).toBeHidden();
  await list.getByRole('button', { name: /首期平台评审/ }).click();
  await expect(detail.getByRole('heading', { name: '首期平台评审' })).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  expect(await pressBack(page)).toBe(true);
  await expect(page.getByRole('main', { name: '记忆' })).toHaveCount(0);
});

async function watchToasts(page: Page) {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __pfToasts: string[] }).__pfToasts = seen;
    new MutationObserver(records => records.forEach(record => record.addedNodes.forEach(node => {
      if (node instanceof HTMLElement && node.textContent) seen.push(node.textContent);
    }))).observe(document.querySelector('.desktop-toast-host')!, { childList: true });
  });
  return () => page.evaluate(() => (window as unknown as { __pfToasts: string[] }).__pfToasts);
}

const settingsDialog = (page: Page) => page.getByRole('dialog', { name: '设置', exact: true });
const settingsTitle = (page: Page) => settingsDialog(page).locator('.pf-settings-head').getByRole('heading', { level: 2 });

test('a new session with no Harness in the Android shell says so and opens 设置 at Harness @phone-390-only', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { empty: true, claude: false, harnesses: {} } })).ok()).toBe(true);
  await signIn(page);
  const toasts = await watchToasts(page);
  await page.getByRole('button', { name: '新建会话', exact: true }).click();
  await expect.poll(toasts).not.toEqual([]);
  await page.waitForTimeout(300);
  expect(await toasts()).toEqual(['没有可用的 Harness，请先在设置中安装']);
  await expect(settingsTitle(page)).toHaveText('Harness');
});

test('a new session closes the panel over it', async ({ page }) => {
  await signIn(page);
  await tool(page, '运行中的工作流').click();
  const panels = page.locator('#workstation-panels');
  await expect(panels).toBeVisible();
  await navButton(page).click();
  await plainSession(rail(page).getByRole('button', { name: '新建对话', exact: true }));
  await expect(rail(page)).toBeHidden();
  await expect(panels).toBeHidden();
  await expect(composer(page)).toBeVisible();
});

test('the new-session menu closes on back, Esc and its own button with the drawer left open; an agent picked closes the drawer @phone-390-only', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { agents: presetAgents } })).ok()).toBe(true);
  await signIn(page);
  await navButton(page).click();
  const plus = rail(page).getByRole('button', { name: '在 work 新建会话', exact: true });
  const menu = page.getByRole('menu', { name: '新建会话', exact: true });
  for (const [how, close] of [['back', () => pressBack(page)], ['Esc', () => page.keyboard.press('Escape')], ['its button', () => plus.tap()]] as const) {
    await plus.tap();
    await expect(menu, how).toBeVisible();
    for (const item of await menu.getByRole('menuitem').all()) expect((await item.boundingBox())!.height, how).toBeGreaterThanOrEqual(44);
    await close();
    await expect(menu, how).toBeHidden();
    await expect(rail(page), how).toBeVisible();
  }
  await plus.tap();
  await menu.getByRole('menuitem', { name: /^代码审查/ }).tap();
  await expect(menu).toBeHidden();
  await expect(rail(page)).toBeHidden();
  await expect(composer(page)).toBeVisible();
});

test('each preset agent opens from the menu @phone-390-only', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { agents: presetAgents } })).ok()).toBe(true);
  await signIn(page);
  const menu = page.getByRole('menu', { name: '新建会话', exact: true });
  for (const [name, agent] of [['写代码', 'coder'], ['代码审查', 'review'], ['审方案', 'plan-review'], ['排查问题', 'debug'], ['写文档', 'docs']] as const) {
    await navButton(page).click();
    await rail(page).getByRole('button', { name: '在 work 新建会话', exact: true }).tap();
    const answered = page.waitForResponse(response => new URL(response.url()).pathname === '/api/agent/new' && response.request().method() === 'POST');
    await menu.getByRole('menuitem', { name: new RegExp(`^${name}`) }).tap();
    const made = await (await answered).json();
    expect(made).toMatchObject({ success: true, agent: { id: agent, name } });
    await expect(menu).toBeHidden();
    await expect(page.locator('.conversation-pane[data-selected="true"]')).toHaveAttribute('data-session', made.sessionId);
    await expect(composer(page)).toBeVisible();
  }
});

test('in the Android shell 设置 opens: the drawer\'s on its list, 设置 Polyforge at its page @phone-390-only', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack', workspaces: {
    list: [{ path: '/fixture/work', name: 'work', bindings: [] }], cells: [{ profile: 'public', state: 'serving', configHash: 'sha-1' }],
  } } })).ok()).toBe(true);
  await signIn(page);
  const toasts = await watchToasts(page);
  await navButton(page).click();
  await rail(page).getByRole('button', { name: '设置', exact: true }).click();
  await expect(settingsTitle(page)).toHaveText('设置');
  await expect(settingsDialog(page).getByRole('navigation', { name: '设置分类', exact: true })).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect(settingsDialog(page)).toHaveCount(0);

  await navButton(page).click();
  await expect(rail(page).locator('summary[aria-label="work 工作空间菜单"]')).toHaveCount(0);
  await rail(page).getByRole('button', { name: '记忆', exact: true }).click();
  await page.getByRole('button', { name: '设置 Polyforge', exact: true }).click();
  await expect(settingsTitle(page)).toHaveText('连接');
  expect(await toasts()).toEqual([]);
});

test('the Android shell\'s top bar holds six 36 px tools, both run panels first; files and the terminal open full width and back closes them',
  async ({ page }, info) => {
    await routeFiles(page);
    await signIn(page);
    await navButton(page).click();
    await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
    const tools = page.getByRole('group', { name: '工作区工具' }).getByRole('button');
    await expect(tools).toHaveCount(6);
    expect(await tools.evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label'))))
      .toEqual(['运行中的工作流', '工单队列', '团队消息', '文件', '系统通知', '主题：跟随系统']);
    const width = page.viewportSize()!.width;
    const boxes = [];
    for (const button of await tools.all()) {
      await expect(button).toBeVisible();
      const box = (await button.boundingBox())!;
      expect(box.width, String(button)).toBe(36);
      expect(box.x + box.width, String(button)).toBeLessThanOrEqual(width);
      boxes.push(box);
    }
    for (let at = 1; at < boxes.length; at++) expect(Math.abs(boxes[at].x - (boxes[at - 1].x + boxes[at - 1].width)), `${at}`).toBeLessThanOrEqual(0.5);
    await fitsWidth(page);

    await tool(page, '文件').click();
    const files = page.getByRole('complementary', { name: '文件', exact: true });
    await expect(files.getByRole('navigation', { name: '项目文件树' })).toBeVisible();
    expect((await files.boundingBox())!.width).toBe(width);
    await fitsWidth(page);
    await shot(page, info, '12-files');
    expect(await pressBack(page)).toBe(true);
    await expect(files).toBeHidden();
    await expect(tool(page, '文件')).toBeFocused();

    await navButton(page).click();
    await rail(page).getByRole('button', { name: '终端', exact: true }).click();
    const shell = page.getByRole('complementary', { name: '终端', exact: true });
    await expect(shell.getByRole('status')).toHaveText('已连接');
    expect((await shell.boundingBox())!.width).toBe(width);
    await fitsWidth(page);
    await shot(page, info, '13-terminal');
    expect(await pressBack(page)).toBe(true);
    await expect(shell).toBeHidden();
    await expect(page.getByText('Pi 历史回答')).toBeVisible();
  });

test('the Android app switches hosts from the top bar: its saved hosts, a failure stays and says why, 添加主机… opens its list',
  async ({ page }, info) => {
    await fakeAndroidApp(page, () => {
      const calls: string[] = [];
      Object.assign(window, { __hostCalls: calls });
      const hosts = [
        { id: 'h1', name: '开发机', origin: location.origin, current: true, status: 'online' },
        { id: 'h2', name: '办公室', origin: 'https://office.example.ts.net', current: false, status: 'offline', detail: '主机没有响应' },
        { id: 'h3', name: '旧主机', origin: 'https://old.example.ts.net', current: false, status: 'revoked' },
      ];
      return {
        async listHosts() { calls.push('list'); return hosts; },
        async switchHost(id: string) {
          calls.push(`switch ${id}`);
          return id === 'h1' ? { ok: true } : { ok: false, code: 'unreachable', message: '连不上「办公室」：主机没有响应。' };
        },
        openHostList() { calls.push('open list'); },
      };
    });
    const calls = () => page.evaluate(() => (window as unknown as { __hostCalls: string[] }).__hostCalls);
    await signIn(page);
    const menu = page.getByRole('banner').locator('.shell-station-menu');
    const summary = menu.locator('summary');
    await expect(summary).toBeVisible();
    expect((await summary.boundingBox())!.x).toBeLessThan((await tool(page, '运行中的工作流').boundingBox())!.x);
    await expect(page.getByRole('group', { name: '工作区工具' }).getByRole('button')).toHaveCount(6);
    await fitsWidth(page);
    await expect(summary).toHaveAccessibleName('切换主机，当前为 开发机');

    await summary.click();
    const hosts = menu.getByRole('group', { name: '主机' });
    await expect(hosts.getByRole('button', { name: /开发机/ })).toHaveAttribute('aria-current', 'true');
    await expect(summary).toHaveAccessibleName('切换主机，当前为 开发机');
    const office = hosts.getByRole('button', { name: /办公室/ });
    await expect(office).toContainText('离线');
    await expect(office).toContainText('主机没有响应');
    const removed = hosts.getByRole('button', { name: /旧主机/ });
    await expect(removed).toContainText('已移除');
    await expect(removed).toContainText('在「添加主机…」里重新配对');
    for (const row of await hosts.getByRole('button').all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await fitsWidth(page);
    await shot(page, info, '14-hosts');
    expect(await calls()).toEqual(['list', 'list']);
    expect(await pressBack(page)).toBe(true);
    await expect(hosts).toBeHidden();

    await summary.click();
    await office.click();
    await expect(page.locator('.desktop-toast-host')).toContainText('连不上「办公室」：主机没有响应。');
    await expect(hosts).toBeHidden();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
    await summary.click();
    await hosts.getByRole('button', { name: /开发机/ }).click();
    await expect(hosts).toBeHidden();
    await summary.click();
    await hosts.getByRole('button', { name: '添加主机…', exact: true }).click();
    await expect(hosts).toBeHidden();
    expect(await calls()).toEqual(['list', 'list', 'list', 'switch h2', 'list', 'list', 'open list']);
  });

test('改过的主机名字：打开页面就在左上角和输入框下面，在主机列表里改名后退回来两处都跟着变，终端标签还在', async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __hostName: string }).__hostName = '工作站';
    sessionStorage.setItem(`polyforge.workspace-shell.${location.origin}`, JSON.stringify([{ n: 3, host: '00000000-0000-4000-8000-000000000000' }]));
    Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
      platform: 'android', version: '0.3.0-test',
      onBack(listener: () => boolean) { (window as { __pfBack?: () => boolean }).__pfBack = listener; return () => undefined; },
      async listHosts() {
        return [{ id: 'h1', name: (window as unknown as { __hostName: string }).__hostName, origin: location.origin, current: true, status: 'online' }];
      },
      async switchHost() { return { ok: true }; },
      openHostList() {},
    }) });
  });
  await signIn(page);
  await navButton(page).click();
  await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
  const button = page.getByRole('banner').locator('.shell-station-menu summary');
  const place = page.locator('.session-location > span[title]');
  await expect(button).toHaveText('工作站');
  await expect(place).toHaveText(/ · 工作站$/);
  await navButton(page).click();
  await rail(page).getByRole('button', { name: '终端', exact: true }).click();
  const tab = page.getByRole('complementary', { name: '终端', exact: true }).getByRole('tab', { name: '终端 3' });
  await expect(tab).toBeVisible();
  expect(await pressBack(page)).toBe(true);

  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width, height: height - 48 });
  await page.evaluate(() => { (window as unknown as { __hostName: string }).__hostName = '办公室'; });
  await page.setViewportSize({ width, height });
  await expect(button).toHaveText('办公室');
  await expect(place).toHaveText(/ · 办公室$/);
  await page.addInitScript(() => { (window as unknown as { __hostName: string }).__hostName = '机房'; });
  await page.reload();
  await expect(button).toHaveText('机房');
  await navButton(page).click();
  await rail(page).getByRole('button', { name: '终端', exact: true }).click();
  await expect(tab).toBeVisible();
});

test('a host switch that throws says 切换主机失败 with its reason, and the menu works again @phone-390-only', async ({ page }) => {
  await fakeAndroidApp(page, () => ({
    async listHosts() {
      return [{ id: 'h1', name: '开发机', origin: location.origin, current: true, status: 'online' },
        { id: 'h2', name: '办公室', origin: 'https://office.example.ts.net', current: false, status: 'online' }];
    },
    async switchHost() { throw new Error('桥断开'); },
    openHostList() {},
  }));
  await signIn(page);
  const toasts = await watchToasts(page);
  const menu = page.getByRole('banner').locator('.shell-station-menu');
  const hosts = menu.getByRole('group', { name: '主机' });
  await menu.locator('summary').click();
  await hosts.getByRole('button', { name: /办公室/ }).click();
  await expect.poll(toasts).toEqual(['切换主机失败：桥断开']);
  await expect(hosts).toBeHidden();
  await expect(menu.getByRole('status')).toHaveCount(0);
  await menu.locator('summary').click();
  await expect(hosts).not.toHaveAttribute('aria-busy');
  await hosts.getByRole('button', { name: /办公室/ }).click();
  await expect.poll(toasts).toEqual(['切换主机失败：桥断开', '切换主机失败：桥断开']);
});

test('at a tailnet address the top bar\'s host button shows the short name, from the page\'s address and then the app\'s list, never a tailnet suffix',
  async ({ page }) => {
    await fakeAndroidApp(page, () => ({
      async listHosts() {
        return [{ id: 'h1', name: 'polyforge-gcp-dev.tail0000.ts.net', origin: location.origin, current: true, status: 'online' },
          { id: 'h2', name: 'gmi-build-server-long-name.tail0000.ts.net', origin: 'https://gmi-build-server-long-name.tail0000.ts.net:8443',
            current: false, status: 'online' }];
      },
      async switchHost() { return { ok: true }; },
      openHostList() {},
    }));
    await page.goto(`${tailnet.origin}/`);
    await page.getByRole('button', { name: '设置主机', exact: true }).click();
    await page.getByLabel('主机密钥').fill('fixture-secret');
    await page.getByRole('button', { name: '连接', exact: true }).click();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
    const summary = page.getByRole('banner').locator('.shell-station-menu summary');
    await expect(summary).toHaveAccessibleName(`切换主机，当前为 ${tailnet.short}`);
    await expect(summary.getByText(tailnet.short, { exact: true })).toBeVisible();
    await expect(summary.locator('.shell-station-dot')).toBeVisible();
    await expect(summary).toHaveAttribute('title', tailnet.origin);
    await expect(summary).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('group', { name: '工作区工具' }).getByRole('button')).toHaveCount(6);
    for (const button of await page.getByRole('group', { name: '工作区工具' }).getByRole('button').all()) {
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    await fitsWidth(page);
    const name = summary.getByText('polyforge-gcp-dev', { exact: true });
    const width = page.viewportSize()!.width;
    await expect(summary.locator('svg').first()).toBeVisible({ visible: width > 370 });
    await summary.click();
    await expect(summary).toHaveAccessibleName('切换主机，当前为 polyforge-gcp-dev');
    await expect(summary).toHaveAttribute('title', tailnet.origin);
    const list = page.getByRole('banner').getByRole('group', { name: '主机' });
    await expect(list.getByRole('button', { name: /gmi-build-server-long-name/ })).toContainText('https://gmi-build-server-long-name:8443');
    await expect(page.getByText(/\.ts\.net/)).toHaveCount(0);
    await summary.click();
    await expect(list).toBeHidden();
    await expect(name).toBeVisible();
    expect(await name.evaluate(node => getComputedStyle(node).textOverflow)).toBe('ellipsis');
    for (const button of await page.getByRole('group', { name: '工作区工具' }).getByRole('button').all()) {
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    await fitsWidth(page);
  });

test('the theme menu is last in the top bar on a phone, right of the bell: a tap switches the theme and the choice is saved', async ({ page }) => {
  await signIn(page);
  const tools = page.getByRole('group', { name: '工作区工具' }).getByRole('button');
  await expect(tools.nth(-2)).toHaveAccessibleName(/^系统通知/);
  await expect(tools.last()).toHaveAccessibleName('主题：跟随系统');
  await fitsWidth(page);
  await tools.last().tap();
  const menu = page.getByRole('menu', { name: '主题' });
  await expect(menu).toBeInViewport({ ratio: 1 });
  for (const choice of await menu.getByRole('menuitemradio').all()) expect((await choice.boundingBox())!.height).toBeGreaterThanOrEqual(40);
  await menu.getByRole('menuitemradio', { name: '深色' }).tap();
  await expect(menu).toBeHidden();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(tools.last()).toHaveAccessibleName('主题：深色');
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.theme).toBe('dark');
  await page.reload();
  await expect(tools.last()).toHaveAccessibleName('主题：深色');
  await navButton(page).tap();
  await expect(rail(page).getByRole('button', { name: /^主题/ })).toHaveCount(0);
});

test('back closes the overlays top first: dialog, menu, drawer, panel, then history @phone-390-only', async ({ page }) => {
  await signIn(page);
  await navButton(page).click();
  await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
  await navButton(page).click();
  const more = rail(page).locator('summary[aria-label="Pi 历史 会话菜单"]');
  const menu = rail(page).getByRole('menu', { name: 'Pi 历史 会话菜单' });
  await more.click();
  await expect(menu).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect(menu).toBeHidden();
  await expect(rail(page)).toBeVisible();
  await more.click();
  await menu.getByRole('menuitem', { name: '删除', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '删除会话' });
  await expect(confirm).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect(confirm).toHaveCount(0);
  await expect(rail(page)).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect(rail(page)).toBeHidden();

  await tool(page, '运行中的工作流').click();
  const jobs = page.getByRole('complementary', { name: '运行中的工作流', exact: true });
  await expect(jobs).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect(jobs).toBeHidden();
  expect(await pressBack(page)).toBe(true);
  await expect(rail(page)).toBeVisible();
  await page.mouse.click(page.viewportSize()!.width - 10, 400);
  await expect(rail(page)).toBeHidden();
  await page.evaluate(() => history.pushState({ step: 1 }, '', location.href));
  expect(await pressBack(page)).toBe(true);
  await expect(rail(page)).toBeVisible();
  expect(await pressBack(page)).toBe(true);
  await expect.poll(() => page.evaluate(() => history.state?.step)).toBeUndefined();
  await expect(rail(page)).toBeVisible();
  expect(await pressBack(page)).toBe(false);
});

test('the soft keyboard keeps the composer in view, whether the page shrinks or is covered @phone-390-only', async ({ page }, info) => {
  await signIn(page);
  await navButton(page).click();
  await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
  const viewport = page.viewportSize()!;
  await composer(page).focus();
  await page.setViewportSize({ width: viewport.width, height: 420 });
  await expect(composer(page)).toBeInViewport();
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeInViewport();
  await shot(page, info, '11-keyboard');
  await page.setViewportSize(viewport);
  await page.evaluate(() => {
    const visual = window.visualViewport!;
    Object.defineProperty(visual, 'height', { configurable: true, get: () => window.innerHeight - 340 });
    visual.dispatchEvent(new Event('resize'));
  });
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--pf-keyboard-inset'))).toBe('340px');
  const box = await page.locator('.session-composer').boundingBox();
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height - 340 + 1);
});

test('the session menu in the drawer reloads plugins and MCP; the toast stands above the input, and the line fits the width @phone-390-only', async ({ page }, info) => {
  await signIn(page);
  await navButton(page).tap();
  await rail(page).getByRole('button', { name: 'Claude 历史' }).tap();
  await navButton(page).tap();
  await rail(page).locator('summary[aria-label="Claude 历史 会话菜单"]').tap();
  const reload = rail(page).getByRole('menuitem', { name: '重新加载插件和 MCP', exact: true });
  await expect(reload).toBeInViewport({ ratio: 1 });
  await shot(page, info, '12-reload-menu');
  await reload.tap();
  await expect(page.locator('.desktop-toast')).toHaveText('正在重新加载…');
  const [said, dock] = [(await page.locator('.desktop-toast').boundingBox())!, (await page.locator('.session-dock').boundingBox())!];
  expect(said.y + said.height).toBeLessThanOrEqual(dock.y);
  await expect(page.locator('.session-account-note')).toContainText('已重新加载插件和 MCP：docs 3 个工具');
  await fitsWidth(page);
});

test('on a landscape phone the right panel stays 460 px, keeps the center inert with no extra scroll, and closes on back @phone-390-only', async ({ page }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  await signIn(page);
  await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();

  await tool(page, '运行中的工作流').click();
  const slot = page.locator('#workstation-panels');
  const center = page.locator('.shell-center');
  await expect(slot).toBeVisible();
  expect(Math.round((await slot.boundingBox())!.width)).toBe(460);
  await expect(center).toHaveAttribute('inert', '');
  const viewport = page.locator('.pane-viewport');
  expect(await viewport.evaluate(node => node.scrollWidth === node.clientWidth)).toBe(true);

  expect(await pressBack(page)).toBe(true);
  await expect(slot).toBeHidden();
  await expect(center).not.toHaveAttribute('inert', '');
});
