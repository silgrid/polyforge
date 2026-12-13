// carries: packages/ui/src/session/SessionMessage.tsx, packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionTools.tsx, packages/ui/src/session/session-turns.ts, packages/contract/src/wire/client/wire.ts, packages/ui/src/session/session-view.css, apps/desktop/src/renderer/settings/SettingsInterface.tsx, packages/ui/src/kit/shell-preferences.ts
import { expect, test } from '@playwright/test';
import { thinkingTurn } from './session-quiet.ts';

// A reply's thinking summary shows above it: one line, folded while the model thinks too, open on a press, kept in
// the history; 显示思考过程 (设置 › 使用偏好) turns it off, leaving 「思考中」 while the model thinks.

test.beforeEach(async ({ request }) => {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
});

for (const id of ['seed-pi', 'seed-claude'] as const) {
  test(`${id}: a thinking summary streams folded above its reply, opens on a press and stays in the history`, async ({ page, request }) => {
    await thinkingTurn(page, request, id);
  });
}

test('with 显示思考过程 off a reply shows no summary, only 「思考中」 while the model thinks', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { clientState: { chatShowThinking: false } } })).ok()).toBe(true);
  await thinkingTurn(page, request, 'seed-pi', false);
});

test('设置 › 使用偏好 has 显示思考过程, on until turned off', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('main').getByRole('button', { name: '设置主机', exact: true }).click();
  const host = page.getByRole('dialog', { name: '主机设置' });
  await host.getByLabel('主机密码').fill('fixture-secret');
  await host.getByRole('button', { name: '连接', exact: true }).click();
  await page.getByRole('button', { name: '设置', exact: true }).first().click();
  const settings = page.getByRole('dialog', { name: '设置', exact: true });
  await settings.getByRole('button', { name: '使用偏好', exact: true }).click();
  const toggle = settings.getByRole('switch', { name: '显示思考过程' });
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await expect.poll(async () => (await (await page.request.get('/api/client-state')).json()).state?.chatShowThinking).toBe(false);
});
