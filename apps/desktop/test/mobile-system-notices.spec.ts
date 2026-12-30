// carries: packages/ui/src/messaging/SystemNotices.tsx, packages/ui/src/messaging/system-notices.css, packages/ui/src/kit/mobile-shell.ts, packages/ui/src/kit/menu.ts, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/useDesktop.tsx, apps/desktop/src/renderer/app-shell.css
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fakeAndroidApp, pressBack } from './fake-bridges.ts';
import { signIn } from './page-fixture.ts';
import { backToList, bell, popover, routeNotices, row, unreceived, waiting } from './system-notices-fixture.ts';

const { text: _words, ...bare } = unreceived('seed-pi').letter!;

async function phoneNotices(page: Page) {
  await fakeAndroidApp(page, () => ({ listHosts: async () => [{ id: 'h1', name: 'polyforge-gcp-dev-longer-name', origin: location.origin, current: true, status: 'online' }] }));
  await routeNotices(page, [waiting({ place: undefined }), unreceived('seed-pi', { letter: bare })]);
  await signIn(page);
  const width = page.viewportSize()!.width;

  await expect(bell(page)).toHaveAccessibleName('系统通知，2 条没读');
  const tools = page.getByRole('group', { name: '工作区工具' }).getByRole('button');
  expect(await tools.evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label'))))
    .toEqual(['运行态', '团队消息', '文件', '终端', '系统通知，2 条没读', '主题：跟随系统']);
  const summary = page.getByRole('banner').locator('.shell-station-menu summary');
  const boxes = [(await summary.boundingBox())!];
  for (const button of await tools.all()) {
    await expect(button).toBeInViewport({ ratio: 1 });
    boxes.push((await button.boundingBox())!);
  }
  expect(boxes.slice(1).map(box => box.width)).toEqual(Array(6).fill(36));
  for (let n = 1; n < boxes.length; n++) expect(boxes[n]!.x).toBeGreaterThanOrEqual(boxes[n - 1]!.x + boxes[n - 1]!.width - 0.5);
  const name = summary.getByText('polyforge-gcp-dev-longer-name', { exact: true });
  await expect(name).toBeVisible();
  expect(await name.evaluate(node => [node.scrollWidth > node.clientWidth, getComputedStyle(node).textOverflow])).toEqual([true, 'ellipsis']);

  const inside = async () => {
    const box = (await popover(page).boundingBox())!, screen = page.viewportSize()!;
    expect([box.x, box.x + box.width]).toEqual([8, width - 8]);
    expect(box.y + box.height).toBeLessThanOrEqual(screen.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  };
  await bell(page).tap();
  await inside();
  await row(page, '别处的来信没送进「旧部署」').tap();
  await expect(popover(page).getByText('正文在电脑上看', { exact: true })).toBeVisible();
  await inside();
  expect((await backToList(page).boundingBox())!.height).toBeGreaterThanOrEqual(36);
  expect(await pressBack(page)).toBe(true);
  await expect(popover(page).getByRole('listitem')).toHaveCount(2);
  expect(await pressBack(page)).toBe(true);
  await expect(popover(page)).toHaveCount(0);
  expect(await pressBack(page)).toBe(false);

  await page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name: '团队消息', exact: true }).tap();
  const panel = page.getByRole('complementary', { name: '团队消息', exact: true });
  await expect(panel).toBeVisible();
  await bell(page).tap();
  await row(page, '别处的来信没送进「旧部署」').tap();
  await popover(page).getByRole('button', { name: '打开收信的会话', exact: true }).tap();
  await expect(panel).toBeHidden();
  await expect(page.locator('.conversation-pane[data-selected="true"]')).toHaveAttribute('data-session', 'seed-pi');
}

test('the bell is the sixth tool of the top bar, its list fits the screen, and back goes to the list, then closes it', async ({ page }) => phoneNotices(page));
test('the bell, its list and back on the third width @phone-390-only', async ({ page }) => phoneNotices(page));
