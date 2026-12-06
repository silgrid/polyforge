// carries: apps/client/src/renderer/PreviewDialog.tsx, apps/client/src/renderer/preview-dialog.css, apps/client/src/renderer/preview-link.ts, apps/client/src/renderer/SafeSessionMarkdown.tsx, apps/client/src/renderer/App.tsx, apps/client/src/renderer/WebTab.tsx, apps/client/src/renderer/web-tab.css, apps/client/src/renderer/web-tab-context.ts, apps/client/src/renderer/SessionPanes.tsx, apps/client/src/renderer/index.html
// 端口 (polyforge#286 dev.31 PREVIEW; PORTS polyforge#308): the rail's 「端口 N」 lists the ports a dev server listens on
// inside the host — command, folder and who started it — in a popover above it; a row opens the port in a 网页 tab of the
// selected pane (an iframe through the host's /preview/<port>/), 新窗口 in a new tab. A reply's /preview/<port>/ — in its
// text, its inline code, a link, and the dev server's own local address under it — opens a 网页 tab too (a new tab with
// ⌘/Ctrl). A port nobody listens on, or the host's error page in the frame, shows the tab's own empty state. On a 390 px
// phone 「端口」 is a dialog in the drawer and a row opens a new tab. The fixture stands in for the host: GET
// /api/preview/ports, a page under /preview/<port>/ and, for a port in previewDown, the host's 502 page.
// Screenshots go to PF_PREVIEW_SHOTS when it is set.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';

const ports = [
  { port: 5173, process: 'node vite --base /preview/5173/', cwd: 'work/app', owner: { kind: 'session', id: 'seed-pi' } },
  { port: 8080, process: null, cwd: null, owner: { kind: 'terminal' } },
];
const reply = [
  '原型起好了：打开 /preview/5173/ 看看。',
  '',
  '也可以用 `/preview/3000/`、[关于页](/preview/8080/about)，开发服务器打印的地址 http://localhost:5173/preview/5173/ 也行',
  '',
  '代码里的 `src/preview/5173/a.ts` 与没有 base 的 http://localhost:4000/ 不是预览。',
].join('\n');

const shots = process.env.PF_PREVIEW_SHOTS;
async function shoot(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.screenshot({ path: join(shots, `${name}.png`) });
}

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const thread = (page: Page) => page.getByRole('region', { name: '会话历史', exact: true });

async function reset(request: APIRequestContext, previewPorts: unknown[], previewDown: number[] = []) {
  expect((await request.post('/__fixture/reset', { data: { previewPorts, previewDown } })).ok()).toBe(true);
}

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

/** 「端口」 at the rail's foot, beside 「设置」: the desktop's popover. */
async function openPorts(page: Page, count?: number) {
  const foot = rail(page).locator('.shell-rail-footer');
  await expect(foot.getByRole('button')).toHaveText(['设置', count ? `端口${count}` : '端口']);
  await expect(rail(page).locator('.shell-rail-links').getByRole('button', { name: /预览|端口/ })).toHaveCount(0);
  await foot.getByRole('button', { name: /^端口/ }).click();
  const popover = page.getByRole('dialog', { name: '端口' });
  await expect(popover).toBeVisible();
  return popover;
}

/** The phone's 「端口」 in the drawer: the dialog it opens. */
async function openPhonePorts(page: Page) {
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  const foot = rail(page).locator('.shell-rail-footer');
  await expect(foot.getByRole('button')).toHaveText(['设置', '端口']);
  await foot.getByRole('button', { name: '端口', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '端口' });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function opensPreview(page: Page, click: () => Promise<void>, path: string) {
  // A new tab, opened in front (a click) or behind (⌘/Ctrl-click): the context's new page either way.
  const [popup] = await Promise.all([page.context().waitForEvent('page'), click()]);
  await expect(popup).toHaveURL(new RegExp(`${path.replace(/[/?]/g, '\\$&')}$`));
  await expect(popup.getByRole('heading')).toHaveText(`fixture preview ${path.split('?')[0]}`);
  await popup.close();
}

const pane = (page: Page) => page.locator('.conversation-pane[data-selected="true"]');
const webTab = (page: Page, port: number) => pane(page).locator(`.web-tab[data-port="${port}"]`);

test('「端口 N」 lists the ports with command, folder and who started them; a row opens a 网页 tab', async ({ page, request }) => {
  await reset(request, ports);
  await signIn(page);
  const popover = await openPorts(page, 2);
  const list = popover.getByRole('list', { name: '可预览的端口' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  const vite = list.getByRole('button', { name: '在网页标签打开端口 5173' });
  await expect(vite).toContainText('node vite --base /preview/5173/');
  await expect(vite).toContainText('work/app · Pi 历史');
  await expect(list.getByRole('button', { name: '在网页标签打开端口 8080' })).toContainText('未知进程');
  await expect(list.getByRole('button', { name: '在网页标签打开端口 8080' })).toContainText('终端');
  await expect(list.getByRole('link', { name: '在新窗口打开端口 5173' })).toHaveAttribute('target', '_blank');
  await popover.getByLabel('端口说明').click();
  await expect(popover).toContainText('/preview/端口/');
  await shoot(page, 'ports-desktop');
  await opensPreview(page, () => list.getByRole('link', { name: '在新窗口打开端口 5173' }).click(), '/preview/5173/');

  await vite.click();
  await expect(popover).toBeHidden();
  const tab = pane(page).getByRole('tab', { name: 'dev server 5173' });
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  await expect(webTab(page, 5173).getByLabel('网页地址')).toHaveValue('/preview/5173/');
  const frame = page.frameLocator('.web-tab[data-port="5173"] iframe');
  await expect(frame.getByRole('heading')).toHaveText('fixture preview /preview/5173/');
  await shoot(page, 'web-tab');

  // The address takes another page on the same port; another port's is refused.
  const address = webTab(page, 5173).getByLabel('网页地址');
  await address.fill('/preview/5173/docs/');
  await address.press('Enter');
  await expect(frame.getByRole('heading')).toHaveText('fixture preview /preview/5173/docs/');
  await expect(address).toHaveValue('/preview/5173/docs/');
  await address.fill('/preview/9999/');
  await address.press('Enter');
  await expect(address).toHaveAttribute('aria-invalid', 'true');

  // A session tab beside it hides the page without unloading it; the 网页 tab comes back after a reload, where it was.
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await expect(webTab(page, 5173)).toBeHidden();
  await tab.click();
  await expect(frame.getByRole('heading')).toHaveText('fixture preview /preview/5173/docs/');
  await page.waitForTimeout(600); // the layout saves 300 ms after a change
  await page.reload();
  await expect(pane(page).getByRole('tab', { name: 'dev server 5173' })).toBeVisible();
  await pane(page).getByRole('tab', { name: 'dev server 5173' }).click();
  await expect(frame.getByRole('heading')).toHaveText('fixture preview /preview/5173/docs/');
  await pane(page).getByRole('button', { name: '关闭 dev server 5173' }).click();
  await expect(webTab(page, 5173)).toHaveCount(0);
});

test('「端口」 says when nothing listens, with its hint, and reads the list again', async ({ page, request }) => {
  await reset(request, []);
  await signIn(page);
  const popover = await openPorts(page);
  await expect(popover.getByRole('status')).toContainText('主机里现在没有可预览的端口。');
  await expect(popover.getByRole('status')).toContainText('vite --base /preview/5173/');
  await reset(request, ports.slice(0, 1));
  await expect(popover.getByRole('button', { name: '在网页标签打开端口 5173' })).toBeVisible({ timeout: 10_000 });
});

test('a 网页 tab whose port nobody listens on, or whose server the host cannot reach, shows its own state and retries', async ({ page, request }) => {
  await reset(request, ports, [8080]);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '原型在哪看？' }, { role: 'assistant', content: reply }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await signIn(page);
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
  // 3000 is not listening: the tab's empty state, in the page's theme.
  await thread(page).locator('a.session-preview-link').nth(1).click();
  const closed = webTab(page, 3000);
  await expect(closed.getByRole('heading', { name: '端口 3000 上没有服务在监听' })).toBeVisible();
  await expect(closed).toContainText('开发服务器没有用 /preview/<端口>/ 作 base');
  await expect(closed.locator('iframe')).toHaveCount(0);
  await shoot(page, 'web-tab-closed');
  // It comes up: the tab checks again every 5 s and loads it.
  await reset(request, [...ports, { port: 3000, process: null, cwd: null, owner: null }], [8080]);
  await expect(page.frameLocator('.web-tab[data-port="3000"] iframe').getByRole('heading')).toHaveText('fixture preview /preview/3000/', { timeout: 15_000 });
  // 8080 listens but its server does not answer: the host's 502 page in the frame becomes the tab's state.
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
  await thread(page).locator('a.session-preview-link').nth(2).click();
  await expect(webTab(page, 8080).getByRole('heading', { name: '连不上端口 8080 上的服务' })).toBeVisible();
  await expect(webTab(page, 8080).getByRole('button', { name: '重试' })).toBeVisible();
});

test('a reply\'s preview paths are links through the host; a click opens a 网页 tab, ⌘/Ctrl-click a new tab', async ({ page, request }) => {
  await reset(request, ports);
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '原型在哪看？' }, { role: 'assistant', content: reply }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await signIn(page);
  await rail(page).getByRole('button', { name: /^Pi 历史/ }).click();
  const links = thread(page).locator('a.session-preview-link');
  await expect(links).toHaveCount(4);
  await shoot(page, 'preview-reply');
  const hrefs = await links.evaluateAll(anchors => anchors.map(anchor => [anchor.textContent, anchor.getAttribute('href'), anchor.getAttribute('target')]));
  expect(hrefs).toEqual([
    ['/preview/5173/', '/preview/5173/', '_blank'],
    ['/preview/3000/', '/preview/3000/', '_blank'],
    ['关于页', '/preview/8080/about', '_blank'],
    ['http://localhost:5173/preview/5173/', '/preview/5173/', '_blank'],
  ]);
  // A path inside another path stays code; the dev server's address without the base stays an ordinary web link.
  await expect(thread(page).getByRole('button', { name: '在文件浏览器中打开 src/preview/5173/a.ts', exact: true })).toBeVisible();
  await expect(thread(page).getByRole('link', { name: 'http://localhost:4000/' })).toHaveAttribute('href', 'http://localhost:4000/');
  await opensPreview(page, () => links.nth(2).click({ modifiers: ['ControlOrMeta'] }), '/preview/8080/about');
  await links.nth(2).click();
  await expect(page.frameLocator('.web-tab[data-port="8080"] iframe').getByRole('heading')).toHaveText('fixture preview /preview/8080/about');
  await expect(pane(page).getByRole('tab', { name: 'dev server 8080' })).toHaveAttribute('aria-selected', 'true');
});

test.describe('on a 390 px phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('「端口」 is at the drawer\'s foot, its rows name who started them and fit the screen, and a tap opens a new tab', async ({ page, request }) => {
    await reset(request, ports);
    await signIn(page);
    const dialog = await openPhonePorts(page);
    const vite = dialog.getByRole('link', { name: '打开端口 5173 的预览' });
    await expect(vite).toBeVisible();
    await expect(vite).toContainText('work/app · Pi 历史');
    const box = (await vite.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await expect(rail(page)).toBeHidden();
    await shoot(page, 'preview-390');
    await opensPreview(page, () => vite.tap(), '/preview/5173/');
  });
});
