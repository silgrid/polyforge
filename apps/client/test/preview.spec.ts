// carries: apps/client/src/renderer/PreviewDialog.tsx, apps/client/src/renderer/preview-dialog.css, apps/client/src/renderer/preview-link.ts, apps/client/src/renderer/SafeSessionMarkdown.tsx, apps/client/src/renderer/App.tsx
// 预览 (polyforge#286 dev.31 PREVIEW): the rail's 「端口」 (beta.1 polyforge#313: was 「预览」 among the page links, now
// at the rail's foot beside 「设置」) lists the ports a dev server listens on inside the host and opens one in a new tab
// through the host's /preview/<port>/; a reply's /preview/<port>/ — in its text, its inline code, a link, and the dev
// server's own local address under it — is such a link. On a desktop and on a 390 px phone, where 「端口」 is at the
// drawer's foot. The fixture stands in for the host: GET /api/preview/ports and a page under /preview/<port>/.
// Screenshots go to PF_PREVIEW_SHOTS when it is set.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';

const ports = [
  { port: 5173, process: 'node vite --base /preview/5173/', cwd: 'work/app' },
  { port: 8080, process: null, cwd: null },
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

async function reset(request: APIRequestContext, previewPorts: unknown[]) {
  expect((await request.post('/__fixture/reset', { data: { previewPorts } })).ok()).toBe(true);
}

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

/** 「端口」 from the rail's foot, beside 「设置」 (the drawer on a phone): the dialog it opens. */
async function openPreview(page: Page, phone = false) {
  if (phone) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  const foot = rail(page).locator('.shell-rail-footer');
  await expect(foot.getByRole('button')).toHaveText(['设置', '端口']);
  await expect(rail(page).locator('.shell-rail-links').getByRole('button', { name: /预览|端口/ })).toHaveCount(0);
  await foot.getByRole('button', { name: '端口', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '端口' });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function opensPreview(page: Page, click: () => Promise<void>, path: string) {
  const [popup] = await Promise.all([page.waitForEvent('popup'), click()]);
  await expect(popup).toHaveURL(new RegExp(`${path.replace(/[/?]/g, '\\$&')}$`));
  await expect(popup.getByRole('heading')).toHaveText(`fixture preview ${path.split('?')[0]}`);
  await popup.close();
}

test('「端口」 lists the ports with their command and folder, and opens one in a new tab', async ({ page, request }) => {
  await reset(request, ports);
  await signIn(page);
  const dialog = await openPreview(page);
  const list = dialog.getByRole('list', { name: '可预览的端口' });
  await expect(list.getByRole('listitem')).toHaveCount(2);
  const vite = list.getByRole('link', { name: '打开端口 5173 的预览' });
  await expect(vite).toHaveAttribute('href', '/preview/5173/');
  await expect(vite).toHaveAttribute('target', '_blank');
  await expect(vite).toContainText('node vite --base /preview/5173/');
  await expect(vite).toContainText('work/app');
  await expect(list.getByRole('link', { name: '打开端口 8080 的预览' })).toContainText('未知进程');
  await expect(dialog).toContainText('/preview/端口/');
  await shoot(page, 'preview-desktop');
  await opensPreview(page, () => vite.click(), '/preview/5173/');
  await dialog.getByRole('button', { name: '关闭' }).click();
  await expect(dialog).toBeHidden();
});

test('「端口」 says when nothing listens, and reads again on 刷新', async ({ page, request }) => {
  await reset(request, []);
  await signIn(page);
  const dialog = await openPreview(page);
  await expect(dialog.getByRole('status')).toHaveText('主机里现在没有可预览的端口。');
  await reset(request, ports.slice(0, 1));
  await dialog.getByRole('button', { name: '刷新' }).click();
  await expect(dialog.getByRole('link', { name: '打开端口 5173 的预览' })).toBeVisible();
});

test('a reply\'s preview paths are links through the host: text, inline code, a link and the dev server\'s local address', async ({ page, request }) => {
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
  await opensPreview(page, () => links.nth(2).click(), '/preview/8080/about');
});

test.describe('on a 390 px phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('「端口」 is at the drawer\'s foot, its rows fit the screen, and a tap opens the preview', async ({ page, request }) => {
    await reset(request, ports);
    await signIn(page);
    const dialog = await openPreview(page, true);
    const vite = dialog.getByRole('link', { name: '打开端口 5173 的预览' });
    await expect(vite).toBeVisible();
    const box = (await vite.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(390);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await expect(rail(page)).toBeHidden();
    await shoot(page, 'preview-390');
    await opensPreview(page, () => vite.tap(), '/preview/5173/');
  });
});
