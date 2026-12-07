// carries: apps/client/src/renderer/RunNotes.tsx, apps/client/src/renderer/JobsPane.tsx, apps/client/src/renderer/jobs-pane.css, apps/client/src/renderer/App.tsx, apps/client/src/renderer/app-shell.css, apps/client/src/shared/notes-wire.ts, apps/client/src/shared/pi-web.ts, apps/client/src/shared/workstation.ts
// The jobs panel's 「待确认」 tab: the run notes waiting for the owner, grouped by work item, with an amber mark on the tab
// and on the top bar's 工单 button while any wait (none once they are concluded); 同意 records at once; 不同意 needs a
// sentence; 延后 needs a milestone or a work item; a refusal is said on the card and nothing changes.
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { fixtureNotes } from './run-notes-fixture.ts';

const tool = (page: Page, name: string) => page.getByRole('group', { name: '工作区工具' }).getByRole('button', { name, exact: true });
const pane = (page: Page) => page.getByRole('complementary', { name: '工单', exact: true });
const notesTab = (page: Page) => pane(page).getByRole('tab', { name: /待确认/ });
const card = (page: Page, title: string) => pane(page).getByRole('article', { name: new RegExp(title) });

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByRole('button', { name: '设置主机', exact: true }).click();
  await page.getByLabel('主机密码').fill('fixture-secret');
  await page.getByRole('button', { name: '连接', exact: true }).click();
}

async function openNotes(page: Page) {
  if (await tool(page, '工单').getAttribute('aria-expanded') !== 'true') await tool(page, '工单').click();
  await notesTab(page).click();
}

test.use({ viewport: { width: 1440, height: 980 } });

test('the tab lists the notes by work item, marked amber; agree records it and the marks go once none waits', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack', notes: fixtureNotes.slice(0, 2) } })).ok()).toBe(true);
  await signIn(page);
  await expect(tool(page, '工单').locator('.shell-tool-attention')).toBeVisible();
  await openNotes(page);
  await expect(notesTab(page).locator('.notes-attention')).toBeVisible();
  await expect(notesTab(page)).toContainText('2');
  await expect(pane(page).getByRole('region', { name: '#999 缓存改造' })).toBeVisible();
  const first = card(page, '保留旧缓存');
  await expect(first.getByText('自行决定', { exact: true })).toBeVisible();
  await expect(first.getByText('新缓存内存翻倍。')).toBeVisible();
  await expect(first.getByLabel('证据')).toHaveText('go test ./cache → 0');
  await expect(first.getByText(/步骤 build · 第 2 轮/)).toBeVisible();

  const sent = page.waitForRequest(r => r.url().endsWith('/api/polyforge/notes/resolve'));
  await first.getByRole('button', { name: '同意', exact: true }).click();
  expect((await sent).postDataJSON()).toEqual({ profile: 'public', note: 'win_a1', decision: 'agree' });
  await expect(first.getByRole('status')).toHaveText('已同意');
  await expect(notesTab(page)).toContainText('1');

  const second = card(page, '迁移脚本未覆盖回退');
  await second.getByRole('button', { name: '同意', exact: true }).click();
  await expect(second.getByRole('status')).toHaveText('已同意');
  await expect(notesTab(page).locator('.notes-attention')).toHaveCount(0);
  await expect(tool(page, '工单').locator('.shell-tool-attention')).toHaveCount(0);
});

test('disagree needs a sentence; defer needs a milestone or a work item; an unmarked note of a stopped work item says so', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack', notes: fixtureNotes } })).ok()).toBe(true);
  await signIn(page);
  await openNotes(page);
  const stopped = card(page, '默认端口取哪个');
  await expect(stopped.getByText('未整理')).toBeVisible();

  const first = card(page, '保留旧缓存');
  await first.getByRole('button', { name: '不同意', exact: true }).click();
  const submit = first.getByRole('button', { name: '提交', exact: true });
  await expect(submit).toBeDisabled();
  await first.getByLabel(/理由/).fill('新缓存的内存可以接受');
  const disagree = page.waitForRequest(r => r.url().endsWith('/api/polyforge/notes/resolve'));
  await submit.click();
  expect((await disagree).postDataJSON()).toEqual({ profile: 'public', note: 'win_a1', decision: 'disagree', reason: '新缓存的内存可以接受' });
  await expect(first.getByRole('status')).toHaveText('已不同意，后续票已建');

  await stopped.getByRole('button', { name: '延后', exact: true }).click();
  await expect(stopped.getByRole('button', { name: '提交', exact: true })).toBeDisabled();
  await stopped.getByLabel('工单').check();
  await stopped.getByLabel('工单编号').fill('polyforge#1001');
  const defer = page.waitForRequest(r => r.url().endsWith('/api/polyforge/notes/resolve'));
  await stopped.getByRole('button', { name: '提交', exact: true }).click();
  expect((await defer).postDataJSON()).toEqual({ profile: 'public', note: 'win_b1', decision: 'defer', deferWi: 'polyforge#1001' });
  await expect(stopped.getByRole('status')).toHaveText('已延后');
});

test('a refused conclusion is said on the card and the note stays', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack', notes: fixtureNotes.slice(0, 1), notesMode: 'refuse' } })).ok()).toBe(true);
  await signIn(page);
  await openNotes(page);
  const first = card(page, '保留旧缓存');
  await first.getByRole('button', { name: '同意', exact: true }).click();
  await expect(first.getByRole('alert')).toContainText('already agreed');
  await expect(first.getByRole('button', { name: '同意', exact: true })).toBeVisible();
  await expect(notesTab(page)).toContainText('1');
});

test('nothing waits: no mark, an empty list', async ({ page, request }) => {
  expect((await request.post('/__fixture/reset', { data: { jobMode: 'ack' } })).ok()).toBe(true);
  await signIn(page);
  await openNotes(page);
  await expect(pane(page).getByText('没有待确认的条目')).toBeVisible();
  await expect(tool(page, '工单').locator('.shell-tool-attention')).toHaveCount(0);
});
