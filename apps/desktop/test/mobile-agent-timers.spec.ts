// carries: packages/ui/src/session/agents/page/AgentTimers.tsx, packages/ui/src/session/agents/page/AgentTimerDialog.tsx, packages/ui/src/session/agents/page/agents-page.css, packages/ui/src/kit/ui/Dialog.tsx
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { button, detail, opens, prepare, row, spaces, world } from './agents-fixture.ts';
import { openPhoneApp } from './phone-fixture.ts';

const fits = async (page: Page) => expect(await page.evaluate(() =>
  [...document.querySelectorAll('html, .agents-page, .agents-content, dialog, .desktop-dialog-body, .timer-form')]
    .filter(element => element.scrollWidth > element.clientWidth).map(element => element.className || element.tagName))).toEqual([]);

async function sendBack(page: Page, id: string) {
  await page.evaluate(backId => {
    const port = (window as unknown as { polyforgeAndroid?: { onmessage?: (event: { data: string }) => void } }).polyforgeAndroid;
    port?.onmessage?.({ data: JSON.stringify({ t: 'back', id: backId }) });
  }, id);
}

async function exerciseTimersOnPhone(page: Page) {
  await prepare(page);
  await openPhoneApp(page, { ...world, agents: [opens], workspaces: spaces });
  await page.reload();
  await expect(row(page, '代审')).toBeVisible({ timeout: 30_000 });

  await row(page, '代审').tap();
  await detail(page).getByRole('switch', { name: /^定时启动/ }).click();
  await fits(page);

  await button(page, '＋ 加一个').tap();
  const dialog = page.getByRole('dialog', { name: '新增定时器 · 代审' });
  await expect(dialog).toBeVisible();
  await fits(page);

  await sendBack(page, 'back-add');
  await expect(dialog).toHaveCount(0);
  await expect(detail(page)).toBeVisible();

  await button(page, '＋ 加一个').tap();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '每周几', exact: true }).tap();
  await fits(page);
  await dialog.getByRole('textbox', { name: '那时说的一句话' }).fill('手机加的定时器');
  await dialog.getByRole('button', { name: '保存', exact: true }).tap();
  await expect(dialog).toHaveCount(0);
  await expect(detail(page).locator('.agents-timers > li').first()).toContainText('手机加的定时器');
  await fits(page);

  await detail(page).locator('.agents-timers > li').first().getByRole('button', { name: '编辑', exact: true }).tap();
  const editDialog = page.getByRole('dialog', { name: '编辑定时器 · 代审' });
  await expect(editDialog).toBeVisible();
  await fits(page);
  await editDialog.getByRole('textbox', { name: '那时说的一句话' }).fill('手机改后的定时器');
  await editDialog.getByRole('button', { name: '保存', exact: true }).tap();
  await expect(editDialog).toHaveCount(0);
  await expect(detail(page).locator('.agents-timers > li').first()).toContainText('手机改后的定时器');
  await fits(page);

  await detail(page).locator('.agents-timers > li').first().getByRole('button', { name: '删除', exact: true }).tap();
  const delDialog = page.getByRole('dialog', { name: '删除这条定时器？' });
  await expect(delDialog).toBeVisible();
  await fits(page);
  await sendBack(page, 'back-del');
  await expect(delDialog).toHaveCount(0);
  await expect(detail(page).locator('.agents-timers > li')).toHaveCount(1);

  await detail(page).locator('.agents-timers > li').first().getByRole('button', { name: '删除', exact: true }).tap();
  await delDialog.getByRole('button', { name: '删除', exact: true }).tap();
  await expect(detail(page).locator('.agents-timers > li')).toHaveCount(0);
  await fits(page);
}

test('on a phone timers can be added, edited, deleted, closed by back, and fit without horizontal scroll', async ({ page }) => exerciseTimersOnPhone(page));

test('the same at the usual phone width @phone-390-only', async ({ page }) => exerciseTimersOnPhone(page));
