// carries: apps/client/src/renderer/RunNotes.tsx, apps/client/src/renderer/JobsPane.tsx, apps/client/src/renderer/jobs-pane.css, apps/client/src/renderer/App.tsx, apps/client/src/renderer/app-shell.css
// The 「待确认」 tab on a phone, once per phone width (playwright.config.ts phone-*): the top bar's 工单 button carries the
// amber mark, the panel lists the notes and its answer buttons are 44 px touch targets inside the screen; 同意 works.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fixtureNotes } from './run-notes-fixture.ts';

const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
const pane = (page: Page) => page.getByRole('complementary', { name: '工单', exact: true });

test('a phone lists the notes and answers them with touch-size buttons', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack', notes: fixtureNotes.slice(0, 2) } })).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(tool(page, '工单').locator('.shell-tool-attention')).toBeVisible();
  await tool(page, '工单').click();
  await pane(page).getByRole('tab', { name: /待确认/ }).click();
  const first = pane(page).getByRole('article', { name: /保留旧缓存/ });
  await expect(first).toBeVisible();
  const width = page.viewportSize()!.width;
  for (const name of ['同意', '不同意', '延后']) {
    const box = (await first.getByRole('button', { name, exact: true }).boundingBox())!;
    expect(box.height, name).toBeGreaterThanOrEqual(44);
    expect(box.x + box.width, name).toBeLessThanOrEqual(width);
  }
  await first.getByRole('button', { name: '同意', exact: true }).click();
  await expect(first.getByRole('status')).toHaveText('已同意');
});
