// carries: packages/ui/src/messaging/Liaison.tsx, packages/ui/src/messaging/liaison.css, packages/ui/src/messaging/TeamMessages.tsx, packages/ui/src/messaging/parts.tsx, packages/ui/src/messaging/team-messages.css, packages/ui/src/session/SessionPickPopover.tsx, packages/ui/src/kit/mobile-shell.ts, packages/ui/src/kit/ui/toast.tsx, apps/desktop/src/renderer/App.tsx, apps/desktop/src/renderer/session-chooser.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { chooser, contact, contacts, letterRow, liaisonWorld, panel, pending, routeLetters, routeTeam, talk, unhandled } from './liaison-fixture.ts';
import { openPhoneApp, realHeight, tool } from './phone-fixture.ts';
import { shot } from './run-world.ts';

const fromApp = (page: Page, message: object) => page.evaluate(data =>
  (window as unknown as { polyforgeAndroid: { onmessage(event: { data: string }): void } }).polyforgeAndroid.onmessage({ data }), JSON.stringify(message));
const keyboard = (page: Page, height: number) => fromApp(page, { t: 'keyboard', height });
const back = (page: Page) => fromApp(page, { t: 'back', id: 'back-1' });

async function phoneLiaison(page: Page, name = '') {
  const host = await routeLetters(page, pending);
  await routeTeam(page);
  await openPhoneApp(page, liaisonWorld());
  const { width, height } = page.viewportSize()!;
  const fits = async () => expect(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.team-messages, .team-messages *')]
    .filter(node => node.checkVisibility() && node.getBoundingClientRect().right > innerWidth + .5).map(node => node.className))).toEqual([]);
  await tool(page, '团队消息').tap();
  await expect(panel(page).getByRole('tab')).toHaveCount(0);
  await expect(contacts(page).getByRole('button').first()).toHaveAccessibleName('联络员');
  await expect(contact(page)).toHaveAccessibleDescription('3 封未处理');
  await expect(talk(page)).toHaveCount(0);
  expect((await contacts(page).boundingBox())!.width).toBe(width);
  await fits();
  if (name) await shot(page, `${name}-列表`);

  await contact(page).tap();
  await expect(talk(page)).toBeVisible();
  await expect(contacts(page)).toBeHidden();
  expect((await talk(page).boundingBox())!.width).toBe(width);
  await fits();
  if (name) await shot(page, `${name}-联络员`);
  await unhandled(page).getByRole('button', { name: /^未处理/ }).tap();
  await fits();
  if (name) await shot(page, `${name}-未处理`);
  const li = letterRow(page, '李四的「周报整理」');
  await li.getByRole('button', { name: '办完了' }).tap();
  await expect(li).toHaveCount(0);
  await expect(page.locator('.desktop-toast').getByRole('button', { name: '撤销' })).toBeInViewport({ ratio: 1 });
  expect(host.marked).toEqual([{ id: 'conv_week', profile: 'public', done: true, lastId: 'conv_week-last' }]);
  await letterRow(page, '张三的「接口联调」').getByRole('button', { name: '选会话处理' }).tap();
  await expect(chooser(page).getByRole('button', { name: '新建会话' })).toBeInViewport({ ratio: 1 });
  if (name) await shot(page, `${name}-选会话`);
  await back(page);
  await expect(chooser(page)).toHaveCount(0);

  const box = talk(page).getByRole('textbox', { name: '消息', exact: true });
  await box.tap();
  await keyboard(page, 300);
  await expect.poll(async () => { const { y, height: tall } = (await box.boundingBox())!; return y + tall; }).toBeLessThanOrEqual(height - 300);
  await expect(box).toBeInViewport({ ratio: 1 });
  await keyboard(page, 0);

  await back(page);
  await expect(talk(page)).toHaveCount(0);
  await expect(contact(page)).toBeVisible();
  await contacts(page).getByRole('button', { name: '张三', exact: true }).first().tap();
  const chat = panel(page).getByRole('region', { name: '消息对话', exact: true });
  await expect(chat).toContainText('好，那我等回信。');
  await expect(contacts(page)).toBeHidden();
  expect((await chat.boundingBox())!.width).toBe(width);
  await fits();
  if (name) await shot(page, `${name}-单聊`);
  await back(page);
  await expect(contact(page)).toBeVisible();
  await back(page);
  await expect(panel(page)).toBeHidden();
}

test('the team list comes first, the liaison and a chat each fill the screen, and back returns', async ({ page }, info) => {
  await realHeight(page, info);
  await phoneLiaison(page);
});

test('the same at 390, between the ends @phone-390-only', async ({ page }, info) => {
  await realHeight(page, info);
  await phoneLiaison(page, '手机390');
});
