// carries: packages/ui/src/kit/mobile-shell.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/pages/*, apps/desktop/src/renderer/app-shell.css, packages/ui/src/session/session-view.css, packages/ui/src/memory/memory-view.css, packages/ui/src/memory/MemoryView.tsx, packages/ui/src/workitem/WorkItemsView.tsx, packages/ui/src/workitem/WorkDetails.tsx, packages/ui/src/kit/desktop-surfaces.css, packages/ui/src/execution/jobs-pane.css, apps/desktop/src/renderer/index.html, apps/desktop/src/renderer/main.tsx, apps/desktop/src/shared/client-app-bridge.ts, apps/brand/icon-small.svg, apps/desktop/src/renderer/WorkstationMenu.tsx, apps/desktop/src/renderer/app-hosts.ts, packages/ui/src/files/FileExplorer.tsx, packages/ui/src/files/WorkspaceShell.tsx, packages/ui/src/kit/session-place.ts, packages/ui/src/kit/ThemeMenu.tsx, packages/ui/src/workitem/WorkItemParts.tsx
// The host page in the Android app (plan-android §2.4, §8 S3), once per phone width (playwright.config.ts phone-*):
// a fake window.polyforgeClient stands in for the app's bridge, and `back` presses its back button.
import { expect, test } from '@playwright/test';
import type { Locator, Page, TestInfo } from '@playwright/test';
import { button, expectFinger } from './finger-target.ts';
import { expectBrandMark } from './brand-mark.ts';
import { checkCompactBox, tailnet } from './composer-layout.ts';
import { routeFiles } from './file-explorer-fixture.ts';

declare global {
  interface Window { __pfBack?: () => boolean; __pfBackSubscriptions?: number }
}

// The browser maps a tailnet name to the fixture (composer-layout.ts tailnet); only the host-name test opens the page there.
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

/**
 * The Android app's bridge as the page sees it: platform, version and the back button (plan-android §2.3). Configurable,
 * so a test's own init script may put a later app's bridge in its place.
 */
async function fakeBridge(page: Page) {
  await page.addInitScript(() => {
    window.__pfBackSubscriptions = 0;
    Object.defineProperty(window, 'polyforgeClient', { configurable: true, value: Object.freeze({
      platform: 'android', version: '0.1.0-test',
      onBack(listener: () => boolean) {
        window.__pfBackSubscriptions!++;
        window.__pfBack = listener;
        return () => { if (window.__pfBack === listener) window.__pfBack = undefined; };
      },
    }) });
  });
}

/** One press of the app's back button; true when the page handled it. */
const back = (page: Page) => page.evaluate(() => window.__pfBack!());

/** The host's data for the walkthrough: one Cell·project, its waiting work item and three memories. */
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

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

async function shot(page: Page, info: TestInfo, name: string) {
  const width = page.viewportSize()!.width;
  await page.screenshot({ path: info.outputPath(`${name}-${width}.png`), animations: 'disabled' });
}

/** Nothing reaches past the window's right edge. */
async function fitsWidth(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width);
}

test.beforeEach(async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack', workspaces: {
    list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'public', projects: ['polyforge'] }] }],
    cells: [{ profile: 'public', state: 'serving', configHash: 'sha-1' }],
  } } })).ok()).toBe(true);
  await fakeBridge(page);
  await routeData(page);
});

test('the Android shell walks through sessions: list, conversation, approve, answer, attach, and back', async ({ page, request }, info) => {
  await signIn(page);
  await expect(page.locator('html')).toHaveAttribute('data-shell', 'android');
  expect(await page.evaluate(() => window.__pfBackSubscriptions)).toBe(1);
  // The phone apps offer the files panel and the terminal too (dev.30 M-NAV): the top bar's four tools.
  await expect(tool(page, '文件')).toBeVisible();
  await expect(tool(page, '终端')).toBeVisible();
  await expect(tool(page, '运行态')).toBeVisible();
  // An app before dev.30 (no listHosts) has no host switcher in the page: its own host list switches hosts (AND2).
  await expect(page.getByRole('banner').locator('.shell-station-menu')).toHaveCount(0);
  // The top bar's buttons follow its 15% shorter height (owner 2026-12-03): 37 px, a 32 px target at least
  // (mobile-chrome-height.spec.ts); approve and answer below are 32 px pressed over 44, the composer's 停止 36.
  expect((await navButton(page).boundingBox())!.height).toBeGreaterThanOrEqual(32);
  await shot(page, info, '01-home');
  // Nothing to close and no history: the app goes on (its host list or the background).
  expect(await back(page)).toBe(false);

  await navButton(page).click();
  await expect(rail(page)).toBeVisible();
  // The drawer: 工单, 记忆, 工作流 and AIHub at its top, 设置 at its foot (M-NAV); no 数据迁移. AIHub is
  // a rail page on a phone too (design v1 §14-3); the old 「aihub」 link is gone (dev.30 DASH-UI).
  for (const name of ['工单入口', '记忆', '工作流', 'AIHub']) await expect(rail(page).getByRole('button', { name, exact: true })).toBeVisible();
  await expect(rail(page).getByRole('link', { name: 'aihub' })).toHaveCount(0);
  await expect(rail(page).getByRole('button', { name: '设置', exact: true })).toBeVisible();
  await expect(rail(page).getByRole('button', { name: /数据迁移/ })).toHaveCount(0);
  await shot(page, info, '02-session-list');
  expect(await back(page)).toBe(true);
  await expect(rail(page)).toBeHidden();

  await navButton(page).click();
  await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
  await expect(rail(page)).toBeHidden();
  await expect(page.getByText('Pi 历史回答')).toBeVisible();
  await fitsWidth(page);
  await shot(page, info, '03-session');

  // Reply, then the host asks for a permission: the approval buttons are finger-sized.
  await composer(page).fill('请执行需要权限的命令');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('[data-streaming]')).toBeVisible();
  const confirm = { id: 'seed-pi', dialog: { id: 'pi-confirm', method: 'confirm', title: '允许运行 git push？', message: '测试主机的确认' } };
  expect((await request.post('/__fixture/dialog', { data: confirm })).ok()).toBe(true);
  const allow = page.getByRole('button', { name: '确认', exact: true });
  await expect(allow).toBeVisible();
  await expectFinger(allow, button);
  await expectFinger(page.getByRole('button', { name: '拒绝', exact: true }), button);
  await expect(allow).toBeInViewport();
  await shot(page, info, '04-approve');
  await allow.click();
  await expect(page.getByText('允许运行 git push？')).toHaveCount(0);

  // A question with choices: each choice is a finger-sized button.
  const select = { id: 'seed-pi', dialog: { id: 'pi-select', method: 'select', title: '选择发布渠道', options: ['dev', 'dev2', 'stable'] } };
  expect((await request.post('/__fixture/dialog', { data: select })).ok()).toBe(true);
  const choice = page.getByRole('button', { name: 'dev2', exact: true });
  await expectFinger(choice, button);
  await shot(page, info, '05-answer');
  await choice.click();
  await expect(page.getByText('选择发布渠道')).toHaveCount(0);
  // The composer's own buttons as tall as the textarea's row, the box at its height: 停止
  // 36 px (composer-layout.ts; mobile-composer-compact.spec.ts checks the whole composer area).
  await checkCompactBox(page, 'touch', ['停止']);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);

  // An image from the phone (the app's file chooser fills the same <input type=file>).
  await page.locator('.session-attachments input[type=file]').setInputFiles({ name: 'screenshot.png', mimeType: 'image/png', buffer: png });
  const pending = page.getByRole('list', { name: '待发送附件' });
  await expect(pending).toContainText('screenshot.png');
  await composer(page).fill('请看截图');
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeInViewport();
  await fitsWidth(page);
  await shot(page, info, '06-attach');
  // Its answer, not just the request: the fixture starts the turn when it handles the prompt, and /__fixture/release
  // refuses a turn that has not started (409) — the request leaving the page is no sign of that.
  const prompt = page.waitForResponse(item => item.request().method() === 'POST' && item.url().endsWith('/api/agent/seed-pi')
    && item.request().postDataJSON()?.type === 'prompt');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  expect((await prompt).request().postDataJSON().images).toHaveLength(1);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);

  // Back from the conversation shows the session list; the next press leaves the app.
  expect(await back(page)).toBe(true);
  await expect(rail(page)).toBeVisible();
  expect(await back(page)).toBe(false);
  await expect(rail(page)).toBeVisible();
});

test('the drawer\'s brand shows the app icon beside the name, centred on it @phone-390-only', async ({ page }, info) => {
  await signIn(page);
  await navButton(page).click();
  await expect(rail(page)).toBeVisible();
  await rail(page).evaluate(element => Promise.all(element.getAnimations({ subtree: true }).map(animation => animation.finished)));
  await expectBrandMark(rail(page).locator('.shell-brand'), { height: 42, size: 26 });
  await fitsWidth(page);
  await shot(page, info, 'brand');
});

// A computer's choice: a phone has no title to unfold the pages with, and does not write the choice back.
test('the page links show on a phone though folded on a computer, where they stay folded @phone-390-only', async ({ page, request, browser }) => {
  expect((await request.post('/__fixture/reset', { data: { clientState: { polyforgeFolded: true } } })).ok()).toBe(true);
  await signIn(page);
  await navButton(page).click();
  for (const name of ['工单入口', '记忆', '工作流', 'AIHub']) await expect(rail(page).getByRole('button', { name, exact: true })).toBeVisible();
  await rail(page).getByRole('button', { name: '记忆', exact: true }).click();
  await expect(rail(page)).toBeHidden();

  const computer = await browser.newContext({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false, userAgent: undefined });
  try {
    const desk = await computer.newPage();
    await signIn(desk);
    await expect(rail(desk).getByRole('button', { name: 'polyforge', exact: true })).toHaveAttribute('aria-expanded', 'false');
    await expect(rail(desk).getByRole('button', { name: '记忆', exact: true })).toHaveCount(0);
  } finally {
    await computer.close();
  }
});

// Turned sideways the app is wider than the phone layout and its sidebar stands beside the page, in a computer's sizes.
test('紧凑列表 chosen on a computer leaves the phone app\'s sidebar as it is, turned sideways too @phone-390-only', async ({ page, request }) => {
  await page.setViewportSize({ width: 844, height: 390 });
  expect((await request.post('/__fixture/reset', { data: { clientState: { compact: true } } })).ok()).toBe(true);
  await signIn(page);
  const height = async (locator: Locator) => Math.round((await locator.boundingBox())!.height);
  await expect(rail(page)).toBeVisible();
  expect(await height(rail(page).getByRole('button', { name: '工作空间', exact: true }))).toBe(28);
  expect(await height(rail(page).locator('.shell-workspace .shell-directory-toggle').first())).toBe(36);
  expect(await height(rail(page).locator('.shell-session-row').first())).toBe(44);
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
  // Turned sideways the list stands beside the detail, under the page's own title row.
  const upright = page.viewportSize()!;
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(list).toBeVisible();
  await expect(page.getByRole('button', { name: '建工单', exact: true })).toBeVisible();
  await page.setViewportSize(upright);
  await expect(list).toBeHidden();
  // Back: the detail's 返回列表, then the conversations.
  expect(await back(page)).toBe(true);
  await expect(list).toBeVisible();
  await expect(detail).toBeHidden();
  expect(await back(page)).toBe(true);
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
  // Before a pick the list shows alone, the filters above it.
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
  expect(await back(page)).toBe(true);
  await expect(list).toBeVisible();
  await expect(detail).toBeHidden();
  // The first row, shown before any pick, opens too.
  await list.getByRole('button', { name: /首期平台评审/ }).click();
  await expect(detail.getByRole('heading', { name: '首期平台评审' })).toBeVisible();
  expect(await back(page)).toBe(true);
  expect(await back(page)).toBe(true);
  await expect(page.getByRole('main', { name: '记忆' })).toHaveCount(0);
});

/** The page's toasts from now on, in order. */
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
/** The settings level shown on a phone (M-SETTINGS): its title in the head. */
const settingsTitle = (page: Page) => settingsDialog(page).locator('.pf-settings-head').getByRole('heading', { level: 2 });

// The phone apps have 设置 since dev.30 (M-SETTINGS' two levels, M-NAV batch 3): 「+」 with no Harness that can run says
// so as the desktop does and opens 设置 at Harness.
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
  await tool(page, '运行态').click();
  const panels = page.locator('#workstation-panels');
  await expect(panels).toBeVisible();
  await navButton(page).click();
  await rail(page).getByRole('button', { name: '新建对话', exact: true }).click();
  await expect(rail(page)).toBeHidden();
  await expect(panels).toBeHidden();
  await expect(composer(page)).toBeVisible();
});

// Every way into 设置 opens it in the app (M-NAV batch 3): the drawer's 设置 on its list, an entry that names a place
// straight at its page — the data pages' 「设置 Polyforge」 — and back goes up a level. The drawer manages no workspace
// on a phone: no 「⋯」 on a workspace.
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
  expect(await back(page)).toBe(true);
  await expect(settingsDialog(page)).toHaveCount(0);

  // A workspace without AIHub · 项目: 记忆 offers 设置 Polyforge, which opens AIHub › 连接.
  await navButton(page).click();
  await expect(rail(page).locator('summary[aria-label="work 工作空间菜单"]')).toHaveCount(0);
  await rail(page).getByRole('button', { name: '记忆', exact: true }).click();
  await page.getByRole('button', { name: '设置 Polyforge', exact: true }).click();
  await expect(settingsTitle(page)).toHaveText('连接');
  expect(await toasts()).toEqual([]);
});

// The top bar in the app: 工单, 团队消息, 文件, the terminal and the theme menu, each 36 px
// wide and touching, all inside the window at 360 px too; files and the terminal open over the whole width, and back
// closes them.
test('the Android shell\'s top bar holds five 36 px tools, the theme menu last; files and the terminal open full width and back closes them',
  async ({ page }, info) => {
    await routeFiles(page);
    await signIn(page);
    await navButton(page).click();
    await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
    const tools = page.getByRole('group', { name: '工作区工具' }).getByRole('button');
    await expect(tools).toHaveCount(5);
    expect(await tools.evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label'))))
      .toEqual(['运行态', '团队消息', '文件', '终端', '主题：跟随系统']);
    const width = page.viewportSize()!.width;
    const boxes = [];
    for (const button of await tools.all()) {
      await expect(button).toBeVisible();
      const box = (await button.boundingBox())!;
      expect(box.width, String(button)).toBe(36);
      expect(box.x + box.width, String(button)).toBeLessThanOrEqual(width);
      boxes.push(box);
    }
    // Touching, never overlapping: one target ends where the next begins.
    for (let at = 1; at < boxes.length; at++) expect(Math.abs(boxes[at].x - (boxes[at - 1].x + boxes[at - 1].width)), `${at}`).toBeLessThanOrEqual(0.5);
    await fitsWidth(page);

    await tool(page, '文件').click();
    const files = page.getByRole('complementary', { name: '文件', exact: true });
    await expect(files.getByRole('navigation', { name: '项目文件树' })).toBeVisible();
    expect((await files.boundingBox())!.width).toBe(width);
    await fitsWidth(page);
    await shot(page, info, '12-files');
    expect(await back(page)).toBe(true);
    await expect(files).toBeHidden();
    await expect(tool(page, '文件')).toBeFocused();

    await tool(page, '终端').click();
    const shell = page.getByRole('complementary', { name: '终端', exact: true });
    await expect(shell.getByRole('status')).toHaveText('已连接');
    expect((await shell.boundingBox())!.width).toBe(width);
    await fitsWidth(page);
    await shot(page, info, '13-terminal');
    expect(await back(page)).toBe(true);
    await expect(shell).toBeHidden();
    await expect(page.getByText('Pi 历史回答')).toBeVisible();
  });

// The app's saved hosts in the top bar: the desktop's host menu at the left, its rows the app's
// listHosts; a row switches through switchHost, a failure leaves the page and says the app's reason; 「添加主机…」 goes
// back to the app's own host list, where hosts are added.
test('the Android app switches hosts from the top bar: its saved hosts, a failure stays and says why, 添加主机… opens its list',
  async ({ page }, info) => {
    await page.addInitScript(() => {
      const calls: string[] = [];
      (window as unknown as { __hostCalls: string[] }).__hostCalls = calls;
      const hosts = [
        { id: 'h1', name: '开发机', origin: location.origin, current: true, status: 'online' },
        { id: 'h2', name: '办公室', origin: 'https://office.example.ts.net', current: false, status: 'offline', detail: '主机没有响应' },
        { id: 'h3', name: '旧主机', origin: 'https://old.example.ts.net', current: false, status: 'revoked' },
      ];
      Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
        platform: 'android', version: '0.3.0-test',
        onBack(listener: () => boolean) {
          window.__pfBack = listener;
          return () => { if (window.__pfBack === listener) window.__pfBack = undefined; };
        },
        async listHosts() { calls.push('list'); return hosts; },
        async switchHost(id: string) {
          calls.push(`switch ${id}`);
          return id === 'h1' ? { ok: true } : { ok: false, code: 'unreachable', message: '连不上「办公室」：主机没有响应。' };
        },
        openHostList() { calls.push('open list'); },
      }) });
    }, undefined);
    const calls = () => page.evaluate(() => (window as unknown as { __hostCalls: string[] }).__hostCalls);
    await signIn(page);
    const menu = page.getByRole('banner').locator('.shell-station-menu');
    const summary = menu.locator('summary');
    await expect(summary).toBeVisible();
    // At the top bar's left, beside the drawer button; the four tools still fit.
    expect((await summary.boundingBox())!.x).toBeLessThan((await tool(page, '运行态').boundingBox())!.x);
    await expect(page.getByRole('group', { name: '工作区工具' }).getByRole('button')).toHaveCount(5);
    await fitsWidth(page);
    await expect(summary).toHaveAccessibleName('切换主机，当前为 开发机');

    await summary.click();
    const hosts = menu.getByRole('group', { name: '主机' });
    await expect(hosts.getByRole('button', { name: /开发机/ })).toHaveAttribute('aria-current', 'true');
    await expect(summary).toHaveAccessibleName('切换主机，当前为 开发机');
    const office = hosts.getByRole('button', { name: /办公室/ });
    await expect(office).toContainText('离线');
    await expect(office).toContainText('主机没有响应');
    // A host that removed this phone: pair again in the app's list.
    const removed = hosts.getByRole('button', { name: /旧主机/ });
    await expect(removed).toContainText('已移除');
    await expect(removed).toContainText('在「添加主机…」里重新配对');
    for (const row of await hosts.getByRole('button').all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await fitsWidth(page);
    await shot(page, info, '14-hosts');
    // Read when the page opened, then as the menu did.
    expect(await calls()).toEqual(['list', 'list']);
    // Back closes an open host menu first.
    expect(await back(page)).toBe(true);
    await expect(hosts).toBeHidden();

    // A failed switch: the page stays, the menu closes, the app's reason shows.
    await summary.click();
    await office.click();
    await expect(page.locator('.desktop-toast-host')).toContainText('连不上「办公室」：主机没有响应。');
    await expect(hosts).toBeHidden();
    await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
    // The shown host: nothing to switch, the menu closes.
    await summary.click();
    await hosts.getByRole('button', { name: /开发机/ }).click();
    await expect(hosts).toBeHidden();
    // 「添加主机…」: the app's own host list.
    await summary.click();
    await hosts.getByRole('button', { name: '添加主机…', exact: true }).click();
    await expect(hosts).toBeHidden();
    expect(await calls()).toEqual(['list', 'list', 'list', 'switch h2', 'list', 'list', 'open list']);
  });

// The app's own name for the host, without the menu being opened: read when the page opens, and again when
// the app's host list, where it is renamed, gives the page back. The app only hides the page meanwhile, so that return is
// no visibilitychange or focus, but a resize: the list and the page make room for the navigation bar differently.
test('改过的主机名字：打开页面就在左上角和输入框下面，在主机列表里改名后退回来两处都跟着变，终端标签还在', async ({ page }) => {
  await page.addInitScript(() => {
    (window as unknown as { __hostName: string }).__hostName = '工作站';
    // A running terminal the page kept before a reload (WorkspaceShell.tsx keepTabs).
    sessionStorage.setItem(`polyforge.workspace-shell.${location.origin}`, JSON.stringify([{ n: 3, host: '00000000-0000-4000-8000-000000000000' }]));
    Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
      platform: 'android', version: '0.3.0-test',
      onBack(listener: () => boolean) { window.__pfBack = listener; return () => undefined; },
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
  await tool(page, '终端').click();
  const tab = page.getByRole('complementary', { name: '终端', exact: true }).getByRole('tab', { name: '终端 3' });
  await expect(tab).toBeVisible();
  expect(await back(page)).toBe(true);

  const { width, height } = page.viewportSize()!;
  await page.setViewportSize({ width, height: height - 48 });
  await page.evaluate(() => { (window as unknown as { __hostName: string }).__hostName = '办公室'; });
  await page.setViewportSize({ width, height });
  await expect(button).toHaveText('办公室');
  await expect(place).toHaveText(/ · 办公室$/);
  // Under another name after a reload, the tab is still the one kept for this address.
  await page.addInitScript(() => { (window as unknown as { __hostName: string }).__hostName = '机房'; });
  await page.reload();
  await expect(button).toHaveText('机房');
  await tool(page, '终端').click();
  await expect(tab).toBeVisible();
});

// Outside the bridge's contract a switch may throw (a broken app): the page still says so, in one general sentence, and
// the menu takes the next choice.
test('a host switch that throws says 切换主机失败 with its reason, and the menu works again @phone-390-only', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
      platform: 'android', version: '0.3.0-test',
      onBack(listener: () => boolean) { window.__pfBack = listener; return () => undefined; },
      async listHosts() {
        return [{ id: 'h1', name: '开发机', origin: location.origin, current: true, status: 'online' },
          { id: 'h2', name: '办公室', origin: 'https://office.example.ts.net', current: false, status: 'online' }];
      },
      async switchHost() { throw new Error('桥断开'); },
      openHostList() {},
    }) });
  });
  await signIn(page);
  const toasts = await watchToasts(page);
  const menu = page.getByRole('banner').locator('.shell-station-menu');
  const hosts = menu.getByRole('group', { name: '主机' });
  await menu.locator('summary').click();
  await hosts.getByRole('button', { name: /办公室/ }).click();
  await expect.poll(toasts).toEqual(['切换主机失败：桥断开']);
  await expect(hosts).toBeHidden();
  await expect(menu.getByRole('status')).toHaveCount(0);
  // Not left waiting: the next choice runs (and fails the same way).
  await menu.locator('summary').click();
  await expect(hosts).not.toHaveAttribute('aria-busy');
  await hosts.getByRole('button', { name: /办公室/ }).click();
  await expect.poll(toasts).toEqual(['切换主机失败：桥断开', '切换主机失败：桥断开']);
});

// Until the app's list is read the button has the page's own address: a tailnet name is its first label, as the session's
// place line does (session-place.ts), the full address in its title; then the app's name for the host, cut to its first
// label too when it is a tailnet name, as is every row's name and address in the list. The button shows its
// icon, its state's dot and the name; the name gives way with an ellipsis, then below 370 px the icon, never
// the tools.
test('at a tailnet address the top bar\'s host button shows the short name, from the page\'s address and then the app\'s list, never a tailnet suffix',
  async ({ page }) => {
    await page.addInitScript(() => {
      const hosts = [{ id: 'h1', name: 'polyforge-gcp-dev.tail0000.ts.net', origin: location.origin, current: true, status: 'online' },
        { id: 'h2', name: 'gmi-build-server-long-name.tail0000.ts.net', origin: 'https://gmi-build-server-long-name.tail0000.ts.net:8443',
          current: false, status: 'online' }];
      Object.defineProperty(window, 'polyforgeClient', { value: Object.freeze({
        platform: 'android', version: '0.3.0-test',
        onBack() { return () => {}; },
        async listHosts() { return hosts; },
        async switchHost() { return { ok: true }; },
        openHostList() {},
      }) });
    });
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
    // Nothing runs past the width: the button, and the top bar's four tools whole.
    await expect(summary).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('group', { name: '工作区工具' }).getByRole('button')).toHaveCount(5);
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
    // The name is shown whole when it fits, else cut with an ellipsis; the tools stay whole.
    await expect(name).toBeVisible();
    const cut = await name.evaluate(node => node.scrollWidth > node.clientWidth);
    expect(await name.evaluate(node => getComputedStyle(node).textOverflow)).toBe('ellipsis');
    if (width >= 412) expect(cut).toBe(false);
    for (const button of await page.getByRole('group', { name: '工作区工具' }).getByRole('button').all()) {
      await expect(button).toBeInViewport({ ratio: 1 });
    }
    await fitsWidth(page);
  });

// The desktop's theme menu in the phone's top bar: it opens below its button, a tap picks a choice, applied and saved at
// once with 设置 › 外观's.
test('the top bar\'s theme menu opens on a phone, a tap switches the theme and the choice is saved', async ({ page }) => {
  await signIn(page);
  const button = page.getByRole('banner').getByRole('button', { name: '主题：跟随系统', exact: true });
  await button.tap();
  const menu = page.getByRole('menu', { name: '主题' });
  await expect(menu).toBeInViewport({ ratio: 1 });
  for (const choice of await menu.getByRole('menuitemradio').all()) expect((await choice.boundingBox())!.height).toBeGreaterThanOrEqual(40);
  await menu.getByRole('menuitemradio', { name: '深色' }).tap();
  await expect(menu).toBeHidden();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByRole('banner').getByRole('button', { name: '主题：深色', exact: true })).toBeVisible();
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state.theme).toBe('dark');
});

test('back closes the overlays top first: dialog, menu, drawer, panel, then history @phone-390-only', async ({ page }) => {
  await signIn(page);
  await navButton(page).click();
  await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
  // A row's 「⋯」 menu inside the drawer, then the confirmation it opens.
  await navButton(page).click();
  const more = rail(page).locator('summary[aria-label="Pi 历史 会话菜单"]');
  const menu = rail(page).getByRole('menu', { name: 'Pi 历史 会话菜单' });
  await more.click();
  await expect(menu).toBeVisible();
  expect(await back(page)).toBe(true);
  await expect(menu).toBeHidden();
  await expect(rail(page)).toBeVisible();
  await more.click();
  await menu.getByRole('menuitem', { name: '删除', exact: true }).click();
  const confirm = page.getByRole('dialog', { name: '删除会话' });
  await expect(confirm).toBeVisible();
  expect(await back(page)).toBe(true);
  await expect(confirm).toHaveCount(0);
  await expect(rail(page)).toBeVisible();
  expect(await back(page)).toBe(true);
  await expect(rail(page)).toBeHidden();

  // The side panel lies over the conversation: back closes it, then the conversation shows the session list.
  await tool(page, '运行态').click();
  const jobs = page.getByRole('complementary', { name: '运行态', exact: true });
  await expect(jobs).toBeVisible();
  expect(await back(page)).toBe(true);
  await expect(jobs).toBeHidden();
  expect(await back(page)).toBe(true);
  await expect(rail(page)).toBeVisible();
  // A drawer the back button opened: the next press leaves it to the page's history, then to the app.
  await page.mouse.click(page.viewportSize()!.width - 10, 400);
  await expect(rail(page)).toBeHidden();
  await page.evaluate(() => history.pushState({ step: 1 }, '', location.href));
  expect(await back(page)).toBe(true);
  await expect(rail(page)).toBeVisible();
  expect(await back(page)).toBe(true);
  await expect.poll(() => page.evaluate(() => history.state?.step)).toBeUndefined();
  await expect(rail(page)).toBeVisible();
  expect(await back(page)).toBe(false);
});

test('the soft keyboard keeps the composer in view, whether the page shrinks or is covered @phone-390-only', async ({ page }, info) => {
  await signIn(page);
  await navButton(page).click();
  await rail(page).getByRole('button', { name: 'Pi 历史' }).click();
  const viewport = page.viewportSize()!;
  // A browser that resizes the page for the keyboard: it gets shorter.
  await composer(page).focus();
  await page.setViewportSize({ width: viewport.width, height: 420 });
  await expect(composer(page)).toBeInViewport();
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeInViewport();
  await shot(page, info, '11-keyboard');
  await page.setViewportSize(viewport);
  // One that lets the keyboard cover the page: the visual viewport shrinks, the page lifts its content above it.
  await page.evaluate(() => {
    const visual = window.visualViewport!;
    Object.defineProperty(visual, 'height', { configurable: true, get: () => window.innerHeight - 340 });
    visual.dispatchEvent(new Event('resize'));
  });
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--pf-keyboard-inset'))).toBe('340px');
  const box = await page.locator('.session-composer').boundingBox();
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height - 340 + 1);
});
