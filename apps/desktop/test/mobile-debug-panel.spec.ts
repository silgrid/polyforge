// carries: packages/ui/src/host/debug/*, apps/desktop/src/renderer/App.tsx (its wiring), apps/desktop/src/shared/page-debug*, apps/desktop/src/renderer/settings/nav.tsx
// The 调试 panel on a phone: its column geometry runs at each width, the state-only saved-panel case at 390. No icon in the top bar; 设置 › 主机 › 调试 shows the same panel in one
// column, without 主机资源 (a desktop's only), and going there writes no client state (it is not remembered as the page
// to open on); a desktop's saved 调试 side panel is no panel at a phone's width.
import { expect, test } from '@playwright/test';
import type { Page, Request } from '@playwright/test';

test.describe.configure({ timeout: 60_000 });

async function signedIn(page: Page, options: Record<string, unknown> = {}) {
  expect((await page.request.post('/__fixture/reset', { data: options })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
}

test('no icon in the top bar; 设置 › 主机 › 调试 shows the panel in one column and writes no client state', async ({ page }) => {
  await signedIn(page);
  await expect(page.locator('.shell-top-tools').getByRole('button', { name: '调试', exact: true })).toHaveCount(0);
  const writes: string[] = [];
  page.on('request', (request: Request) => {
    if (request.method() !== 'GET' && new URL(request.url()).pathname === '/api/client-state') writes.push(request.postData() ?? '');
  });
  await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: '设置', exact: true }).click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('navigation', { name: '设置分类', exact: true }).getByRole('button', { name: '调试', exact: true }).click();
  const panel = settings.getByRole('region', { name: '调试', exact: true });
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute('data-variant', 'page');
  await expect(panel.getByRole('status')).toHaveText(/^(正常|等待主机…)$/);
  const sections = ['本页面', '事件流', '主机'].map(name => panel.getByRole('region', { name, exact: true }));
  const boxes = await Promise.all(sections.map(section => section.boundingBox()));
  for (let i = 1; i < boxes.length; i++) expect(boxes[i]!.y, 'one column').toBeGreaterThan(boxes[i - 1]!.y);
  await expect(panel.getByRole('region', { name: '主机资源', exact: true })).toHaveCount(0);
  if (process.env.DEBUG_PANEL_SHOTS) await page.screenshot({ path: `${process.env.DEBUG_PANEL_SHOTS}/${test.info().project.name}.png`, fullPage: true });
  await page.waitForTimeout(500);
  expect(writes.filter(body => body.includes('settingsPage')), 'the 调试 page is not remembered').toEqual([]);
});

test("a desktop's saved 调试 side panel is no panel here, and reads no resources @phone-390-only", async ({ page }) => {
  const reads: string[] = [];
  page.on('request', (request: Request) => { if (new URL(request.url()).pathname === '/api/workstation/resources') reads.push(request.url()); });
  await signedIn(page, { clientState: { conversationPanel: 'debug' } });
  await page.waitForTimeout(1_000);
  await expect(page.getByRole('complementary', { name: '调试', exact: true })).toHaveCount(0);
  expect(reads).toEqual([]);
});
