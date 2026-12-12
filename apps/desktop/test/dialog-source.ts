// carries: apps/desktop/src/renderer/SessionDialog.tsx, apps/desktop/src/renderer/session-view.css, packages/contract/src/wire/client/wire.ts
// Who asks, over an approval (session-dialog-source.spec.ts on a desktop, mobile-dialog-source.spec.ts on a phone): the
// session's name, and the sub-agent's when one of its sub-agents asks.
import { expect } from '@playwright/test';
import type { APIRequestContext, Page, TestInfo } from '@playwright/test';

export async function approvalNamesItsSource(page: Page, request: APIRequestContext, info: TestInfo) {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const session = page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Claude 历史/ });
  if (!(await session.isVisible())) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await session.click();
  await expect(page.getByText('Claude 历史回答', { exact: true })).toBeVisible();
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('跑一下检查');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state')).toHaveText('运行中');

  const card = page.locator('fieldset.session-dialog');
  const ask = async (dialog: object) => expect((await request.post('/__fixture/dialog', { data: { id: 'seed-claude', dialog } })).ok()).toBe(true);
  await ask({ id: 'from-agent', method: 'select', title: 'claude 请求使用 Bash\nnpm run lint', agent: '检查代码风格',
    options: ['允许一次', '拒绝'] });
  await expect(card.locator('.session-dialog-source')).toHaveText('会话「Claude 历史」 · 子 Agent「检查代码风格」');
  await expect(card.locator('.session-dialog-source')).toBeInViewport();
  const box = (await card.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  if (process.env.DIALOG_SHOTS) await card.screenshot({ path: `${process.env.DIALOG_SHOTS}/${info.project.name}-agent.png` });

  await ask({ id: 'from-session', method: 'select', title: 'claude 请求使用 Bash\nnpm test', options: ['允许一次', '拒绝'] });
  await expect(card.locator('.session-dialog-source')).toHaveText('会话「Claude 历史」');
  if (process.env.DIALOG_SHOTS) await card.screenshot({ path: `${process.env.DIALOG_SHOTS}/${info.project.name}-session.png` });
  await card.getByRole('button', { name: '拒绝', exact: true }).click();
  expect((await request.post('/__fixture/release', { data: { id: 'seed-claude' } })).ok()).toBe(true);
}
