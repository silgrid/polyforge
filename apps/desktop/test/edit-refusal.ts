// carries: packages/ui/src/session/SessionView.tsx, packages/ui/src/session/useSessionPane.tsx, packages/ui/src/session/Composer.tsx, packages/ui/src/session/SessionList.tsx, packages/ui/src/session/SessionMessage.tsx, packages/ui/src/kit/requests/page-transport.ts, packages/contract/src/wire/client/page-client.ts
// 「从此处编辑」 where it cannot run (session-edit-refusal.spec.ts on a desktop, mobile-edit-refusal.spec.ts on a phone):
// background work still running locks it, saying why; a refusal of the host's reads as its own words, not an HTTP status.
import { expect } from '@playwright/test';
import type { APIRequestContext, Page } from '@playwright/test';

const thread = (page: Page) => page.getByRole('region', { name: '会话历史' });
const editButton = (page: Page) => thread(page).getByRole('article').filter({ hasText: '历史提问' }).getByRole('button', { name: '从此处编辑' });

async function open(page: Page, request: APIRequestContext) {
  expect((await request.post('/__fixture/reset')).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密钥').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
  await expect(page.getByRole('heading', { name: '选择会话' })).toBeVisible();
  const session = page.getByRole('complementary', { name: '会话导航' }).getByRole('button', { name: /^Pi 历史/ });
  if (!(await session.isVisible())) await page.getByRole('button', { name: '会话导航', exact: true }).click();
  await session.click();
  await expect(thread(page).getByText('Pi 历史回答', { exact: true })).toBeVisible();
}

export async function backgroundWorkLocksEdit(page: Page, request: APIRequestContext) {
  await open(page, request);
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('起一个后台任务');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await expect(page.locator('.session-state [role=status]')).toHaveText('运行中');
  const task = { taskId: 'bg-1', kind: 'bash', label: 'npm run build', status: 'running', startedAt: Date.now() };
  expect((await request.post('/__fixture/background', { data: { id: 'seed-pi', task } })).ok()).toBe(true);
  expect((await request.post('/__fixture/release', { data: { id: 'seed-pi' } })).ok()).toBe(true);
  await expect(page.locator('.session-state [role=status]')).toHaveText('空闲');
  await expect(editButton(page)).toBeDisabled();
  await expect(editButton(page)).toHaveAttribute('title', '后台任务还在运行，从此处编辑会结束它们；等它们结束后再编辑。');
  const done = { ...task, status: 'completed' };
  expect((await request.post('/__fixture/background', { data: { id: 'seed-pi', task: done } })).ok()).toBe(true);
  await expect(editButton(page)).toBeEnabled();
  await expect(editButton(page)).toHaveAttribute('title', '从此处编辑，此会话内创建分支');
}

export async function refusedEditSaysWhy(page: Page, request: APIRequestContext) {
  const why = '后台任务还在运行，从此处编辑会结束它们：等它们结束或先停止，再编辑。';
  await page.route(/\/api\/agent\/seed-pi$/, route => route.request().postDataJSON()?.editOf === undefined ? route.fallback()
    : route.fulfill({ status: 409, json: { error: why, accepted: false, reason: 'background-work' } }));
  await open(page, request);
  // A phone shows a message's actions once the message is tapped.
  await thread(page).getByRole('article').filter({ hasText: '历史提问' }).getByText('历史提问', { exact: true }).click();
  await editButton(page).click();
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('改过的提问');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  const sent = thread(page).locator('article[data-pending]').filter({ hasText: '改过的提问' });
  await expect(sent.getByRole('alert')).toContainText(`未送达：${why}`);
  await expect(sent.getByRole('alert')).not.toContainText('HTTP');
}
