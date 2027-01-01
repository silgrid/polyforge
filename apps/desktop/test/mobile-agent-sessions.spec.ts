// carries: packages/ui/src/session/AgentSessions.tsx, packages/ui/src/kit/mobile-shell.ts, apps/desktop/src/renderer/pages/SessionNavigation.tsx, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';
import { fakeAndroidApp, pressBack } from './fake-bridges.ts';
import { signIn } from './page-fixture.ts';

const rail = (page: Page) => page.getByRole('complementary', { name: '会话导航' });
const navButton = (page: Page) => page.getByRole('button', { name: '会话导航', exact: true });

async function seed(page: Page, request: APIRequestContext) {
  await fakeAndroidApp(page);
  const now = Date.now();
  expect((await request.post('/__fixture/reset', {
    data: {
      empty: true,
      backgrounds: [],
      agents: [{ id: 'review', name: '代码审查', builtin: true }],
      workspaces: {
        list: [{ path: '/fixture/work', name: 'work', bindings: [{ profile: 'team', projects: ['polyforge'] }] }],
      },
      sessions: [
        { id: 'r-run', harness: 'claude', name: '正在审代码', cwd: '/fixture/work', agent: { id: 'review', name: '代码审查' }, running: true },
        { id: 'r-done', harness: 'pi', name: '之前的审查', cwd: '/fixture/work', agent: { id: 'review', name: '代码审查' } },
        { id: 'plain', harness: 'pi', name: '普通会话', cwd: '/fixture/work' },
      ],
      lastMessageAt: { 'r-run': now - 60_000, 'r-done': now - 120_000, plain: now - 180_000 },
    },
  })).ok()).toBe(true);
  await signIn(page);
}

async function verifySheetAndBack(page: Page) {
  await navButton(page).click();
  await expect(rail(page)).toBeVisible();

  const agentRow = rail(page).locator('[data-rail-agent="review"]');
  await expect(agentRow).toBeVisible();
  await agentRow.click();

  const sheetLayer = page.getByRole('dialog', { name: '代码审查的会话' });
  await expect(sheetLayer).toBeVisible();
  const sheet = sheetLayer.locator('.rail-agent-sheet');
  const box = (await sheet.boundingBox())!;
  const vp = page.viewportSize()!;
  expect(Math.abs(box.y + box.height - vp.height)).toBeLessThanOrEqual(2);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(vp.width + 1);

  await sheet.locator('summary[aria-label="正在审代码 会话菜单"]').click();
  const menu = sheet.getByRole('menu', { name: '正在审代码 会话菜单' });
  await expect(menu).toBeVisible();

  expect(await pressBack(page)).toBe(true);
  await expect(menu).toBeHidden();
  await expect(sheetLayer).toBeVisible();
  await expect(rail(page)).toBeVisible();

  expect(await pressBack(page)).toBe(true);
  await expect(sheetLayer).toHaveCount(0);
  await expect(rail(page)).toBeVisible();

  expect(await pressBack(page)).toBe(true);
  await expect(rail(page)).toBeHidden();
}

test('the agent sessions sheet slides from the bottom and back closes menu, sheet, then drawer', async ({ page, request }) => {
  await seed(page, request);
  await verifySheetAndBack(page);
});

test('at 390 px width the agent sessions sheet fits the viewport and lives outside the session list @phone-390-only', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seed(page, request);
  await verifySheetAndBack(page);

  await navButton(page).click();
  await rail(page).locator('[data-rail-agent="review"]').click();
  const dialog = page.getByRole('dialog', { name: '代码审查的会话' });
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate(node => node.closest('.shell-session-list'))).toBeNull();
});

test('the agent sessions scrim stays translucent on hover and closes the sheet when clicked @phone-390-only', async ({ page, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seed(page, request);
  await navButton(page).click();
  await rail(page).locator('[data-rail-agent="review"]').click();

  const dialog = page.getByRole('dialog', { name: '代码审查的会话' });
  const scrim = dialog.getByRole('button', { name: '收起会话列表', exact: true });
  await expect(dialog).toBeVisible();
  await expect(scrim).toHaveCSS('background-color', 'rgba(0, 0, 0, 0.22)');

  await scrim.hover({ position: { x: 100, y: 40 } });
  await expect(scrim).toHaveCSS('background-color', 'rgba(0, 0, 0, 0.22)');

  await scrim.click({ position: { x: 100, y: 40 } });
  await expect(dialog).toHaveCount(0);
});
