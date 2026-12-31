// carries: packages/ui/src/session/agents/LiaisonRestart.tsx, packages/ui/src/session/agents/page/*, packages/ui/src/session/versions/*, packages/ui/src/messaging/Liaison.tsx, packages/ui/src/messaging/TeamMessages.tsx, apps/desktop/src/renderer/App.tsx
import { expect as quick, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { box, button, content, detail, editor, prepare, row, saveAs, told } from './agents-fixture.ts';
import { contact, finishRestart, handoverOf, liaisonWorld, panel, pending, restart, routeLetters, routeTeam, talk } from './liaison-fixture.ts';
import { openPhoneApp, tool } from './phone-fixture.ts';
import { shot } from './run-world.ts';

const expect = quick.configure({ timeout: 20_000 });
const fits = async (page: Page) => expect(await page.evaluate(() => [document.documentElement, ...document.querySelectorAll('.agents-page *, .team-messages, .team-messages *')]
  .filter(node => node.checkVisibility() && node.getBoundingClientRect().right > innerWidth + .5).map(node => node.className))).toEqual([]);

async function changeAndRestart(page: Page) {
  await routeLetters(page, pending);
  await routeTeam(page);
  await prepare(page);
  await openPhoneApp(page, liaisonWorld());
  await tool(page, '团队消息').tap();
  await contact(page).tap();
  await talk(page).getByRole('button', { name: '编辑', exact: true }).tap();
  await expect(panel(page)).toBeHidden();
  await editor(page).getByRole('tab', { name: '智能体内容' }).tap();
  await expect(content(page).getByRole('region', { name: '主机固定的一段' })).toBeVisible();
  await fits(page);
  await shot(page, '手机-联络员-编辑');
  await box(page, '提示词').fill('提到价格表的信，一律先告诉我。');
  await saveAs(page, '新版本');
  await told(page, '已保存，现在用的是本地 20261231.1。');

  const strip = restart(detail(page));
  await expect(strip.getByRole('button', { name: '重启联络员' })).toBeInViewport({ ratio: 1 });
  await fits(page);
  await shot(page, '手机-联络员-等重启');
  await button(page, '和它聊').tap();
  await expect(restart(talk(page)).getByRole('status')).toHaveText('联络员改过了，重启后生效');
  await fits(page);
  await shot(page, '手机-联络员-对话等重启');
  await restart(talk(page)).getByRole('button', { name: '重启联络员' }).tap();
  await handoverOf(page, 'liaison-1', { step: 'writing', since: Date.now() - 42_000, byUser: true });
  await expect(restart(talk(page)).locator('[aria-current="step"]')).toContainText('写交接说明');
  await fits(page);
  await shot(page, '手机-联络员-正在换');
  await handoverOf(page, 'liaison-1', { failed: 'API Error: 529' });
  await expect(restart(talk(page)).getByRole('alert')).toContainText('没换成：API Error: 529。');
  await fits(page);
  await shot(page, '手机-联络员-没换成');
  await restart(talk(page)).getByRole('button', { name: '自己写说明' }).tap();
  const dialog = page.getByRole('dialog', { name: '交接给新会话' });
  await expect(dialog.getByRole('button', { name: '交接', exact: true })).toBeInViewport({ ratio: 1 });
  await shot(page, '手机-联络员-自己写说明');
  await dialog.getByRole('button', { name: '取消' }).tap();
  await restart(talk(page)).getByRole('button', { name: '再试一次' }).tap();
  await finishRestart(page, 'liaison-1');
  await expect(restart(talk(page))).toHaveCount(0);
  await expect(talk(page).getByRole('textbox', { name: '消息', exact: true })).toBeVisible();
}

test('the liaison is changed, saved and restarted on a phone', async ({ page }) => changeAndRestart(page));

test('the liaison is changed, saved and restarted at 390 @phone-390-only', async ({ page }) => changeAndRestart(page));
